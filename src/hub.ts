import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { config } from './config.js';

/** Who a log line came from. */
export type Source = 'device' | 'cloud' | 'local' | 'info';
export interface LogEntry { id: number; time: string; source: Source; text: string }
export interface Ack { acknowledged: string; result: boolean }
export class HubError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export const MAX_SPEED = 12;
export const MIN_HEAT = 20;
export const MAX_HEAT = 180;

/** Reject a setProgramme whose speed or temperature the mixer must not be given. */
function checkProgramme(settings: unknown) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new HubError('setProgramme needs a "settings" object', 400);
  }
  const { speed, temperature } = settings as Record<string, unknown>;
  if (speed !== undefined && !(typeof speed === 'number' && Number.isInteger(speed) && speed >= 0 && speed <= MAX_SPEED)) {
    throw new HubError(`speed must be a whole number from 0 to ${MAX_SPEED}`, 400);
  }
  if (temperature !== undefined
    && !(typeof temperature === 'number' && Number.isInteger(temperature)
      && (temperature === 0 || (temperature >= MIN_HEAT && temperature <= MAX_HEAT)))) {
    throw new HubError(`temperature must be a whole number, 0 or from ${MIN_HEAT} to ${MAX_HEAT}`, 400);
  }
}

/** Tag or branch, and commit, this was built from; written next to this file by the build. */
function readVersion(): { ref: string; commit: string } {
  try {
    const { ref, commit } = JSON.parse(readFileSync(new URL('./version.json', import.meta.url), 'utf8'));
    return { ref: String(ref ?? ''), commit: String(commit ?? '') };
  } catch {
    return { ref: '', commit: '' };
  }
}
const version = readVersion();

const LOG_SIZE = 500;
const ACK_TIMEOUT_MS = 5000;

/** Shared state: the log, the mixer's last known status, and the way to send it a command. */
class Hub extends EventEmitter {
  readonly log: LogEntry[] = [];
  status: Record<string, unknown> = {};
  nativeId: string | null = null;
  lastSeen: number | null = null;
  upstreamConnected = false;

  private nextId = 1;
  private sender: ((text: string) => void) | null = null;
  private waiting = new Map<string, (ack: Ack) => void>();

  get connected() { return this.sender !== null; }

  add(source: Source, text: string) {
    const entry: LogEntry = { id: this.nextId++, time: new Date().toISOString(), source, text };
    this.log.push(entry);
    if (this.log.length > LOG_SIZE) this.log.shift();
    this.emit('log', entry);
    if (source === 'info') console.log(entry.time.slice(11, 19), text);
  }

  attach(sender: (text: string) => void) {
    this.sender = sender;
    this.status = {};
    this.emit('state');
  }

  detach() {
    this.sender = null;
    this.upstreamConnected = false;
    this.emit('state');
  }

  mergeStatus(data: Record<string, unknown>) {
    Object.assign(this.status, data);
    this.lastSeen = Date.now();
    this.emit('state');
  }

  /** Returns true when the ack answers a command sent from here (so it must not reach the cloud). */
  resolveAck(ack: Ack): boolean {
    const done = this.waiting.get(ack.acknowledged);
    if (!done) return false;
    done(ack);
    return true;
  }

  /**
   * Send a command to the mixer and wait for its acknowledgement.
   * `unchecked` skips the speed and temperature limits, for the raw /api/command route.
   */
  send(command: Record<string, unknown>, { unchecked = false } = {}): Promise<Ack> {
    const name = command.command;
    if (typeof name !== 'string' || !name) throw new HubError('body needs a "command" string', 400);
    if (name === 'setProgramme' && !unchecked) checkProgramme(command.settings);
    if (!this.sender) throw new HubError('mixer is not connected', 503);
    if (this.waiting.has(name)) throw new HubError(`still waiting for the previous ${name}`, 409);

    const text = JSON.stringify(command);
    this.add('local', text);
    this.sender(text);

    return new Promise<Ack>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(name);
        reject(new HubError('mixer did not acknowledge within 5 s', 504));
      }, ACK_TIMEOUT_MS);
      this.waiting.set(name, (ack) => {
        clearTimeout(timer);
        this.waiting.delete(name);
        resolve(ack);
      });
    });
  }

  snapshot() {
    return {
      connected: this.connected,
      mode: config.passthrough ? 'passthrough' : 'standalone',
      upstreamConnected: this.upstreamConnected,
      nativeId: this.nativeId,
      lastSeen: this.lastSeen ? new Date(this.lastSeen).toISOString() : null,
      status: this.status,
      version,
    };
  }
}

export const hub = new Hub();
