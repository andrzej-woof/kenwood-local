// Everything the mixer talks to: the two HTTPS endpoints and its WebSocket.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { config } from './config.js';
import { hub } from './hub.js';
import { cloudGet, lookup } from './upstream.js';

const LOCAL_PATH = '/ws/device/local';
const PING_MS = 15000;

/** The mixer's socket; a reconnect replaces it. */
let current: WebSocket | null = null;

/** WebSocket path handed out by the real cloud -> full upstream URL to relay it to. */
const upstreamUrls = new Map<string, string>();

/** A guess: no update command has been observed, so match on the command's name. */
function looksLikeUpdate(text: string) {
  try {
    const command = JSON.parse(text).command;
    return typeof command === 'string' && /firmware|update|upgrade|ota/i.test(command);
  } catch {
    return false;
  }
}

function json(res: ServerResponse, body: unknown, status = 200) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
  res.end(text);
}

/** Ask the real cloud; null when it cannot be reached. */
async function askCloud(pathAndQuery: string): Promise<{ status: number; text: string } | null> {
  try {
    return await cloudGet(config.upstreamApi + pathAndQuery);
  } catch (e) {
    hub.add('info', `cloud unreachable for ${pathAndQuery.split('?')[0]}: ${(e as Error).message}`);
    return null;
  }
}

async function onRequest(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'https://device');
  const path = url.pathname;

  if (path === '/devices/hello') {
    hub.nativeId = url.searchParams.get('native_id');
    hub.add('info', `hello from ${hub.nativeId}, firmware ${url.searchParams.get('version')}`);
    if (config.passthrough) {
      const cloud = await askCloud(req.url!);
      if (cloud) {
        let action: unknown;
        let text = cloud.text;
        try {
          const answer = JSON.parse(cloud.text);
          action = answer.action;
          const target = new URL(answer.data.url);
          upstreamUrls.clear();
          upstreamUrls.set(target.pathname, target.href); // the relay still goes to the shard the cloud chose
          // The mixer always gets the same host name, so a DNS setup needs one entry for every shard.
          answer.data.url = `wss://${config.wsHost}${target.pathname}${target.search}`;
          text = JSON.stringify(answer);
        } catch { /* not a "connect" answer */ }
        // Anything but "connect" is an instruction we have never seen; it could be an update.
        if (action === 'connect' || !config.blockFirmware) return json(res, text, cloud.status);
        hub.add('info', `cloud answered hello with ${cloud.status} ${cloud.text.slice(0, 200)}; not passed on`);
      }
      hub.add('info', 'answering hello locally instead');
    }
    return json(res, { action: 'connect', data: { url: `wss://${config.wsHost}${LOCAL_PATH}` } });
  }

  if (path === '/devices/firmware' && config.blockFirmware) {
    return json(res, { action: 'none' });
  }

  // Firmware checks (when not blocked) and anything we have not seen yet.
  if (config.passthrough) {
    const cloud = await askCloud(req.url!);
    if (cloud) {
      hub.add('info', `relayed ${req.method} ${path} -> ${cloud.status} ${cloud.text.slice(0, 200)}`);
      return json(res, cloud.text, cloud.status);
    }
  }
  hub.add('info', `answered ${req.method} ${path} with "none"`);
  json(res, { action: 'none' });
}

function onDevice(device: WebSocket, req: IncomingMessage) {
  const path = new URL(req.url ?? '/', 'https://device').pathname;
  const upstreamUrl = config.passthrough ? upstreamUrls.get(path) : undefined;
  let upstream: WebSocket | null = null;
  const queued: string[] = [];

  hub.attach((text) => device.send(text));
  hub.add('info', `mixer connected (${upstreamUrl ? 'relaying to cloud' : 'standalone'})`);

  if (upstreamUrl) {
    upstream = new WebSocket(upstreamUrl, { lookup });
    upstream.on('open', () => {
      hub.upstreamConnected = true;
      hub.emit('state');
      for (const text of queued.splice(0)) upstream!.send(text);
    });
    upstream.on('message', (data, isBinary) => {
      if (!isBinary) {
        const text = data.toString();
        hub.add('cloud', text);
        if (config.blockFirmware && looksLikeUpdate(text)) {
          return hub.add('info', 'that cloud message looks like a firmware update; not passed on');
        }
      }
      if (device.readyState === WebSocket.OPEN) device.send(data, { binary: isBinary });
    });
    upstream.on('error', (e) => hub.add('info', `cloud socket error: ${e.message}`));
    upstream.on('close', () => {
      // Make the mixer start over, exactly as it would when the cloud drops it.
      if (hub.upstreamConnected && device.readyState === WebSocket.OPEN) device.close();
      hub.upstreamConnected = false;
      hub.emit('state');
    });
  }

  device.on('message', (data, isBinary) => {
    const text = data.toString();
    let forward = true;
    if (!isBinary) {
      hub.add('device', text);
      try {
        const msg = JSON.parse(text);
        if (msg.type === 'status' && msg.data) hub.mergeStatus(msg.data);
        // Acks for commands sent from here are ours; the cloud never asked for them.
        if (typeof msg.acknowledged === 'string' && hub.resolveAck(msg)) forward = false;
      } catch { /* not JSON; just relay it */ }
    }
    if (!forward || !upstream) return;
    if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
    else if (upstream.readyState === WebSocket.CONNECTING) queued.push(text);
  });

  // Drop a mixer that has silently gone away (power cut, Wi-Fi loss).
  let alive = true;
  device.on('pong', () => { alive = true; });
  const ping = setInterval(() => {
    if (!alive) return device.terminate();
    alive = false;
    device.ping();
  }, PING_MS);

  device.on('error', (e) => hub.add('info', `mixer socket error: ${e.message}`));
  device.on('close', () => {
    clearInterval(ping);
    upstream?.close();
    if (current === device) {
      current = null;
      hub.detach();
      hub.add('info', 'mixer disconnected');
    }
  });
}

function ensureCertificate() {
  if (existsSync(config.cert) && existsSync(config.key)) return;
  console.log(`creating self-signed certificate ${config.cert} / ${config.key}`);
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650',
    '-subj', '/CN=api.getdrop.io', '-keyout', config.key, '-out', config.cert], { stdio: 'ignore' });
}

export function startDeviceServer() {
  ensureCertificate();
  const server = https.createServer({ cert: readFileSync(config.cert), key: readFileSync(config.key) }, (req, res) => {
    onRequest(req, res).catch((e) => {
      hub.add('info', `request failed: ${(e as Error).message}`);
      if (!res.headersSent) json(res, { action: 'none' });
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (!req.url?.startsWith('/ws/')) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      current?.terminate(); // one mixer at a time; a reconnect replaces the old socket
      current = ws;
      onDevice(ws, req);
    });
  });

  server.listen(config.devicePort, () =>
    hub.add('info', `waiting for the mixer on :${config.devicePort} (${config.passthrough ? 'passthrough' : 'standalone'})`));
}
