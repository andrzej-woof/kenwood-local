// Control API and web UI, plain HTTP.
import { readFileSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { config } from './config.js';
import { hub, HubError, type LogEntry } from './hub.js';

const page = readFileSync(new URL('../public/index.html', import.meta.url));

function json(res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 65536) throw new HubError('body too large', 413);
  }
  if (!raw.trim()) return {};
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch { /* fall through */ }
  throw new HubError('body must be a JSON object', 400);
}

function authorised(req: IncomingMessage, url: URL) {
  if (!config.apiToken) return true;
  return req.headers.authorization === `Bearer ${config.apiToken}` || url.searchParams.get('token') === config.apiToken;
}

/** Settings from a query string: /set?temp=30&time=600&speed=6 */
function settingsFromQuery(q: URLSearchParams): Record<string, number> {
  const number = (...names: string[]) => {
    const name = names.find((n) => q.has(n));
    if (!name) return undefined;
    const value = Number(q.get(name));
    if (q.get(name)!.trim() === '' || !Number.isFinite(value) || value < 0) {
      throw new HubError(`${name} must be a number, 0 or more`, 400);
    }
    return value;
  };
  // time is plain seconds, or hours, minutes and seconds in that order: 1h, 10m30s, 2h04m3s
  const duration = () => {
    const text = q.get('time')?.trim() ?? '';
    if (!/[hms]/i.test(text)) return number('time');
    const parts = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(text);
    if (!parts) throw new HubError('time must be seconds, or like 10m30s, 1h or 2h04m3s', 400);
    return Number(parts[1] ?? 0) * 3600 + Number(parts[2] ?? 0) * 60 + Number(parts[3] ?? 0);
  };
  const minutes = number('minutes');
  const time = duration() ?? (minutes === undefined ? undefined : Math.round(minutes * 60));
  if (time === undefined) throw new HubError('time (seconds or like 10m30s) or minutes is required', 400);
  const settings: Record<string, number> = { time, speed: number('speed') ?? 0 };
  const temperature = number('temp', 'temperature');
  if (temperature !== undefined) settings.temperature = temperature;
  return settings;
}

/** Server-sent events: every log line, plus the state whenever it changes. */
function events(req: IncomingMessage, res: ServerResponse) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const write = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const onLog = (entry: LogEntry) => write('log', entry);
  const onState = () => write('state', hub.snapshot());
  onState();
  hub.on('log', onLog);
  hub.on('state', onState);
  const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 25000);
  req.on('close', () => {
    clearInterval(keepAlive);
    hub.off('log', onLog);
    hub.off('state', onState);
  });
}

async function route(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://api');
  const key = `${req.method} ${url.pathname}`;

  if (key === 'GET /') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(page);
  }
  if (!authorised(req, url)) return json(res, { error: 'missing or wrong token' }, 401);

  switch (key) {
    case 'GET /api/status': return json(res, hub.snapshot());
    case 'GET /api/log': return json(res, hub.log);
    case 'GET /api/events': return events(req, res);
    case 'POST /api/programme':
      return json(res, { reply: await hub.send({ command: 'setProgramme', settings: await readJson(req) }) });
    case 'GET /set':
    case 'POST /set':
      return json(res, { reply: await hub.send({ command: 'setProgramme', settings: settingsFromQuery(url.searchParams) }) });
    case 'GET /cancel':
    case 'POST /api/cancel':
      return json(res, { reply: await hub.send({ command: 'cancelProgramme' }) });
    case 'POST /api/command':
      return json(res, { reply: await hub.send(await readJson(req)) });
    default: return json(res, { error: 'not found' }, 404);
  }
}

export function startApiServer() {
  http.createServer((req, res) => {
    route(req, res).catch((e) => {
      const status = e instanceof HubError ? e.status : 500;
      if (!res.headersSent) json(res, { error: (e as Error).message }, status);
    });
  }).listen(config.apiPort, config.apiHost, () =>
    hub.add('info', `control API and UI on http://${config.apiHost}:${config.apiPort}`));
}
