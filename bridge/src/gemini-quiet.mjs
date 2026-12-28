import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { dirname } from 'node:path';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { buildSshBaseArgs } from './ssh.mjs';

const exec = promisify(execFile);
const windows = new Map([['gemini-weekly', 'weekly'], ['gemini-5h', '5h']]);

// Only a successful usage snapshot can change the latch. Proto JSON may
// omit a zero scalar, but a missing bucket is not a zero reading.
export function geminiRemaining(snapshot) {
  const groups = snapshot?.command?.data?.groups;
  if (snapshot?.status !== 'SUCCESS' || !Array.isArray(groups)) return null;
  const values = new Map();
  for (const group of groups) {
    if (!Array.isArray(group?.buckets)) continue;
    for (const bucket of group.buckets) {
      if (!windows.has(bucket?.id) || windows.get(bucket.id) !== bucket.window) continue;
      const value = Object.hasOwn(bucket, 'remaining_fraction') ? bucket.remaining_fraction : 0;
      if (!Number.isFinite(value) || value < 0 || value > 1) continue;
      if (value === 0) return 0;
      values.set(bucket.id, value);
    }
  }
  return values.size === windows.size ? Math.min(...values.values()) : null;
}

export async function readUsage(ssh, run = exec) {
  const { host, user, port = 22 } = ssh;
  if (!/^[A-Za-z0-9_.:\[\]-]+$/.test(host || '') || host.startsWith('-') ||
      !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(user || '') ||
      !/^\d+$/.test(port) || port < 1 || port > 65535) throw new Error('Invalid SSH destination');
  const args = buildSshBaseArgs({ ...ssh, multiplex: true, connectTimeout: 5 });
  args.push((ssh.agyBin || 'agy') + ' usage --json');
  const { stdout } = await run('ssh', args, {
    timeout: 25000, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, encoding: 'utf8', windowsHide: true,
  });
  return JSON.parse(stdout);
}

function notificationTime(item) {
  // Jobs use Unix seconds. Reminder delivery IDs can carry Unix microseconds.
  const value = item.delivery_id
    ? item.due_at ?? item.scheduled_at ?? item.delivery_id.split(':')[1]
    : item.finished_at ?? item.completed_at;
  const t = Number(value);
  if (!Number.isFinite(t)) return Date.parse(value);
  return t >= 1e15 ? t / 1000 : t >= 1e12 ? t : t * 1000;
}

export class GeminiQuiet {
  epoch = new AbortController();
  intervals = [];
  dropped = new Set();
  due = 0;
  checkedFailures = new WeakSet();
  lastNearCheck = -Infinity;

  constructor(options = {}) {
    const { env = process.env } = options;
    this.enabled = env.WECHAT_GEMINI_QUIET_ENABLED === '1';
    // Explicit quiet takes precedence. Relay alone gates AGY, never inbound or delivery.
    this.relayEnabled = !this.enabled && env.WECHAT_GEMINI_RELAY_ENABLED === '1';
    this.monitoring = this.enabled || this.relayEnabled;
    if (!this.monitoring) return;

    const { ssh, statePath, query = () => readUsage(ssh), now = Date.now } = options;
    if (this.enabled) this.context = new AsyncLocalStorage();
    else this.live = new AbortController().signal;
    this.query = query;
    this.now = now;
    this.statePath = statePath;
    if (!statePath) return;
    try {
      const state = JSON.parse(readFileSync(statePath, 'utf8'));
      this.intervals = state.intervals;
      this.dropped = new Set(state.dropped);
      const open = this.intervals.at(-1)?.[1] === null;
      if (open || state.exhausted === true) this.epoch.abort();
      // Preserve old quiet intervals, but never count relay time as quiet.
      if (open && !this.enabled) {
        this.intervals.at(-1)[1] = this.now();
        this.dirty = true;
      } else if (!open && this.enabled && this.exhausted) {
        this.intervals.push([this.now(), null]);
        this.dirty = true;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error('Cannot load Gemini quiet state');
    }
  }

  persist() {
    if (!this.statePath) return;
    try {
      const dir = dirname(this.statePath);
      if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 });
      const tmp = this.statePath + '.tmp';
      writeFileSync(tmp, JSON.stringify({ exhausted: this.exhausted, intervals: this.intervals, dropped: [...this.dropped] }), { mode: 0o600 });
      renameSync(tmp, this.statePath);
      this.dirty = false;
    } catch {
      this.dirty = true;
      console.warn('Cannot save Gemini quiet state. Will retry.');
    }
  }

  // A new controller is created only on confirmed recovery. Old work keeps
  // its aborted signal even when a timer or queue wakes after recovery.
  get exhausted() { return this.epoch.signal.aborted; }
  get signal() { return this.context?.getStore() ?? this.live ?? this.epoch.signal; }
  get agySignal() { return this.enabled ? this.signal : this.epoch.signal; }
  get allowed() { return !this.enabled || (!this.signal.aborted && !this.exhausted); }
  scope(fn, ticket = this.epoch.signal) { return this.enabled ? this.context.run(ticket, fn) : fn(); }
  bind(fn) {
    if (!this.enabled) return fn;
    return (...args) => this.scope(() => fn(...args));
  }

  start() {
    if (!this.monitoring) return;
    this.running = true;
    return this.refresh();
  }

  stop() {
    if (!this.monitoring) return;
    this.running = false;
    clearTimeout(this.timer);
    if (this.dirty) this.persist();
  }

  refresh() {
    if (!this.monitoring) return;
    if (this.flight) return this.flight;
    clearTimeout(this.timer);
    this.flight = Promise.resolve().then(() => this.query()).then(geminiRemaining).catch(() => null).then(left => {
      if (left === 0 && !this.epoch.signal.aborted) {
        if (this.enabled) this.intervals.push([this.now(), null]);
        this.epoch.abort();
        this.dirty = true;
        if (this.enabled) this.onQuiet?.();
      } else if (left > 0 && this.epoch.signal.aborted) {
        if (this.enabled) this.intervals.at(-1)[1] = this.now();
        this.epoch = new AbortController();
        this.dirty = true;
      }
      if (this.dirty) this.persist();
      this.checkedAt = this.now();
      this.near = left > 0 && left <= 0.03;
      const delay = left === null ? 60000 : left === 0 ? 90000 :
        this.near ? 15000 : left <= 0.12 ? 45000 : 180000;
      this.due = this.checkedAt + delay;
      if (this.running) {
        this.timer = setTimeout(() => this.refresh(), delay);
        this.timer.unref();
      }
    }).finally(() => { this.flight = null; });
    return this.flight;
  }

  // The pool checks before retry. The chat boundary covers failures outside
  // the worker too, without a second SSH request for the same exception.
  async afterTurn(failed, error) {
    if (!this.monitoring || this.exhausted || !this.allowed) return;
    if (failed && error instanceof Error) this.checkedFailures.add(error);
    if (failed || (this.near && this.now() - this.lastNearCheck >= 15000)) {
      await this.refresh();
      this.lastNearCheck = this.now();
    }
  }

  async useRelay(error) {
    if (!this.relayEnabled) return false;
    if (error && !this.exhausted) {
      if (error.name === 'AbortError' || error.code === 'ABORT_ERR') return false;
      if (!this.checkedFailures.has(error)) await this.afterTurn(true);
      else if (this.flight) await this.flight;
    } else if (this.flight || this.now() >= this.due) {
      await this.refresh();
    }
    return this.exhausted;
  }

  async guardAgy() {
    const ticket = this.agySignal;
    ticket.throwIfAborted();
    if (this.flight || this.now() >= this.due) await this.refresh();
    ticket.throwIfAborted();
  }

  async guard() {
    if (this.enabled) await this.guardAgy();
  }

  wasQuiet(at) {
    return this.enabled && this.intervals.some(([begin, end]) => at >= begin && (end === null ? at <= this.now() : at < end));
  }

  // These are discards, never delivery receipts. Remember opaque IDs when
  // there is no usable timestamp or work was interrupted mid-delivery.
  suppress(item, ticket) {
    if (!this.enabled) return false;
    const id = item.delivery_id ? 'r:' + item.delivery_id : 'j:' + (item.job_id ?? item.id);
    if (this.dropped.has(id)) return true;
    if (this.wasQuiet(notificationTime(item))) return true;
    if (!ticket.aborted && !this.epoch.signal.aborted) return false;
    this.dropped.add(id);
    this.persist();
    return true;
  }
}
