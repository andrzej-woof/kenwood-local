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

/** What each "speed" value makes the mixer do; the index is the value sent. */
const SPEEDS = ['off', 'stir 2', 'stir 3', 'stir 4', 'stir 1', 'mix min',
  'mix 1', 'mix 2', 'mix 3', 'mix 4', 'mix 5', 'mix 6', 'mix max'];

/** The speed value from speed=N, stir=1..4 or mix=1..6|min|max; 0 when none is given. */
function speedFromQuery(q: URLSearchParams): number {
  const given = ['speed', 'stir', 'mix'].filter((n) => q.has(n));
  if (given.length > 1) throw new HubError(`give only one of ${given.join(', ')}`, 400);
  const [name] = given;
  if (!name) return 0;
  const value = q.get(name)!.trim().toLowerCase();
  if (name === 'speed') {
    if (!/^\d+$/.test(value)) throw new HubError('speed must be a whole number, 0 or more', 400);
    return Number(value);
  }
  const speed = SPEEDS.indexOf(`${name} ${value}`);
  if (speed < 0) throw new HubError(name === 'stir' ? 'stir must be 1 to 4' : 'mix must be 1 to 6, min or max', 400);
  return speed;
}

/** Settings from a query string: /set?temp=30&time=600&mix=1 */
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
  const settings: Record<string, number> = { time, speed: speedFromQuery(q) };
  const temperature = number('temp', 'temperature');
  if (temperature !== undefined) settings.temperature = temperature;
  return settings;
}

const LEAVE_AFTER_MS = config.setPageInstant ? 0 : 2000;
const back = config.setPageAction === 'back';

/** /set opened in a browser: a page that confirms and then closes itself or goes back, or shows what went wrong. */
async function setPage(req: IncomingMessage, res: ServerResponse, url: URL) {
  let status = 200;
  let detail = '';
  try {
    if (!authorised(req, url)) throw new HubError('missing or wrong token', 401);
    const settings = settingsFromQuery(url.searchParams);
    const reply = await hub.send({ command: 'setProgramme', settings });
    if (!reply.result) throw new HubError('the mixer refused the programme', 502);
    const { time, speed, temperature } = settings;
    detail = `${Math.floor(time / 60)}:${String(time % 60).padStart(2, '0')}, ${speed === 0 ? 'no stirring' : SPEEDS[speed] ?? `speed ${speed}`}`
      + (temperature ? `, ${temperature} °C` : ', no heat');
  } catch (e) {
    status = e instanceof HubError ? e.status : 500;
    detail = (e as Error).message;
  }
  const ok = status === 200;
  const escaped = detail.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${ok ? 'Sent to the mixer' : 'Not sent'}</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-content: center; gap: 6px; padding: 24px; text-align: center; font: 17px/1.45 system-ui, "Segoe UI", Roboto, sans-serif; }
  h1 { font-size: 1.5rem; margin: 0; color: ${ok ? '#1f8a4c' : '#c8102e'}; }
  p { margin: 0; }
  small { opacity: 0.65; }
  button { justify-self: center; margin-top: 14px; padding: 9px 22px; font: inherit; font-weight: 600; cursor: pointer; border-radius: 6px; border: 1px solid; background: transparent; color: inherit; }
</style>
</head>
<body>
<h1>${ok ? 'Sent to the mixer' : 'Not sent'}</h1>
<p>${escaped}</p>
${ok ? `<small id="hint">${back ? 'Going back to the page you came from.' : 'This page closes by itself.'}</small>
<script>
setTimeout(() => {
  ${back ? 'history.back()' : 'window.close()'};
  // A tab with no earlier page cannot go back, and browsers only let a page close a tab
  // that a link or script opened; say so if this one is still here.
  setTimeout(() => { document.getElementById('hint').textContent = 'You can close this page.'; }, 300);
}, ${LEAVE_AFTER_MS});
</script>` : '<button type="button" onclick="location.reload()">Retry</button>'}
</body>
</html>
`);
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
  // A browser asks for HTML and gets a page; curl and scripts keep getting JSON.
  if ((key === 'GET /set' || key === 'POST /set') && req.headers.accept?.includes('text/html')) {
    return setPage(req, res, url);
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
      return json(res, { reply: await hub.send(await readJson(req), { unchecked: true }) });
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
