import { groupRecallScript } from './group-memory.mjs';
import { spawn } from 'node:child_process';
import { buildSshBaseArgs } from './ssh.mjs';

const encode = value => Buffer.from(String(value ?? ''), 'utf8').toString('base64');
const MAX_STDOUT_LINE_BYTES = 16 * 1024 * 1024;

function terminateChild(child) {
  if (child.exitCode != null || child.signalCode != null) return;
  const timer = setTimeout(() => {
    if (child.exitCode == null && child.signalCode == null) {
      try { child.kill('SIGKILL'); } catch {}
    }
  }, 1500);
  timer.unref?.();
  const cancel = () => clearTimeout(timer);
  child.once('exit', cancel);
  child.once('close', cancel);
  try { child.kill('SIGTERM'); } catch {}
}

export function fetchRemoteMemoryContext(config, sessionKey, promptText, { groupRecall } = {}) {
  if (!sessionKey) return Promise.resolve('');
  return new Promise(resolve => {
    const b64Key = encode(sessionKey);
    const cmd = groupRecall
      ? `timeout -k 1s 3s python3 -u -c "import base64; exec(base64.b64decode('${encode(groupRecallScript.replace('__SERVICE_DIR__', config.serviceDir))}').decode())" 2>/dev/null`
      :
      `KEY="$(printf '%s' '${b64Key}' | base64 --decode)"; ` +
      `if [ -f ${config.serviceDir}/memory_engine.py ]; then ` +
      `timeout -k 1.5s 8s python3 ${config.serviceDir}/memory_engine.py recall "$KEY" 2>/dev/null || true; fi`;

    const child = spawn('ssh', [...buildSshBaseArgs({ ...config, multiplex: true, connectTimeout: 10 }), cmd], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const chunks = [];
    const timer = setTimeout(() => {
      terminateChild(child);
      resolve('');
    }, groupRecall ? 3_500 : 9_000);
    child.stdout.on('data', d => chunks.push(d));
    child.on('error', () => { clearTimeout(timer); resolve(''); });
    child.on('close', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8').trim());
    });
    child.stdin.on('error', () => {});
    child.stdin.end(groupRecall ? JSON.stringify({ ...groupRecall, sessionKey }) : String(promptText || ''));
  });
}

export function pushRemoteMemoryFacts(config, sessionKey, facts) {
  if (!sessionKey || !Array.isArray(facts) || facts.length === 0) return Promise.resolve();
  return new Promise(resolve => {
    const payload = JSON.stringify({ user_id: sessionKey, facts: facts.slice(0, 6) });
    const py = [
      'import json, sys',
      `sys.path.insert(0, "${config.serviceDir}")`,
      'from memory_engine import MemoryStore, load_env_file',
      'load_env_file()',
      'data = json.loads(sys.stdin.read())',
      's = MemoryStore()',
      'try:',
      '  for f in data.get("facts", []):',
      '    if isinstance(f, str) and len(f.strip()) >= 4:',
      '      s.add(data["user_id"], f.strip(), category="auto")',
      'finally:',
      '  s.close()',
    ].join('\n');

    const b64Py = encode(py);
    const remoteCmd = `timeout -k 1.5s 15s python3 -u -c "import base64; exec(base64.b64decode('${b64Py}').decode())"`;

    const child = spawn('ssh', [...buildSshBaseArgs({ ...config, multiplex: true, connectTimeout: 10 }), remoteCmd], {
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      terminateChild(child);
      resolve();
    }, 15_000);
    child.on('error', () => { clearTimeout(timer); resolve(); });
    child.on('close', () => { clearTimeout(timer); resolve(); });
    child.stdin.on('error', () => {});
    child.stdin.end(payload);
  });
}

const affinityPending = [];
let affinityActive = 0;
const AFFINITY_MAX_CONCURRENT = 2;
const AFFINITY_MAX_QUEUED = 20;

function runAffinityJob(config, payload) {
  return new Promise(resolve => {
    try {
      const py = [
        'import json, sys',
        `sys.path.insert(0, "${config.serviceDir}")`,
        'from affinity import record_event',
        'd = json.loads(sys.stdin.read())',
        'record_event(d["session_key"], d["user_id"], d.get("display_name", ""), d["event_type"], d.get("event_id", ""))',
      ].join('\n');
      const b64Py = encode(py);
      const remoteCmd = `timeout -k 1s 4s python3 -u -c "import base64; exec(base64.b64decode('${b64Py}').decode())" 2>/dev/null`;
      const child = spawn('ssh', [...buildSshBaseArgs({ ...config, multiplex: true, connectTimeout: 8 }), remoteCmd], {
        stdio: ['pipe', 'ignore', 'ignore'],
        windowsHide: true,
      });
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => { terminateChild(child); done(); }, 13_000);
      timer.unref?.();
      child.on('error', done);
      child.on('close', done);
      child.stdin.on('error', () => {});
      child.stdin.end(payload);
    } catch {
      resolve();
    }
  });
}

function pumpAffinityQueue() {
  while (affinityActive < AFFINITY_MAX_CONCURRENT && affinityPending.length > 0) {
    const item = affinityPending.shift();
    affinityActive += 1;
    runAffinityJob(item.config, item.payload).finally(() => {
      affinityActive -= 1;
      item.resolve();
      pumpAffinityQueue();
    });
  }
}

export function recordRemoteAffinityEvent(config, { sessionKey, userId, displayName = '', eventType, eventId = '' } = {}) {
  try {
    if (!config?.host || !sessionKey || !userId || !eventType) return Promise.resolve();
    const payload = JSON.stringify({
      session_key: String(sessionKey),
      user_id: String(userId),
      display_name: String(displayName || ''),
      event_type: String(eventType),
      event_id: String(eventId || ''),
    });
    if (affinityPending.length >= AFFINITY_MAX_QUEUED) return Promise.resolve();
    return new Promise(resolve => {
      affinityPending.push({ config, payload, resolve });
      pumpAffinityQueue();
    });
  } catch {
    return Promise.resolve();
  }
}

const ingestPending = [];
const ingestActiveSessions = new Set();
let ingestActive = 0;
let ingestAccepting = true;
const INGEST_MAX_CONCURRENT = 2;
const INGEST_MAX_QUEUED = 64;

function runIngestJob(config, payload, attempt = 0) {
  return new Promise(resolve => {
    try {
      const py = [
        'import json, sys',
        `sys.path.insert(0, "${config.serviceDir}")`,
        'from memory_engine import load_env_file',
        'from mem0_client import ingest_messages',
        'load_env_file()',
        'd = json.loads(sys.stdin.read())',
        'ingest_messages(d["session_key"], d["messages"], extract_memories=bool(d.get("extract_memories", True)))',
      ].join('\n');
      const b64Py = encode(py);
      const remoteCmd = `timeout -k 1s 10s python3 -u -c "import base64; exec(base64.b64decode('${b64Py}').decode())"`;
      const child = spawn('ssh', [...buildSshBaseArgs({ ...config, multiplex: true, connectTimeout: 8 }), remoteCmd], {
        stdio: ['pipe', 'ignore', 'pipe'],
        windowsHide: true,
      });
      let stderr = '';
      child.stderr?.on('data', chunk => { if (stderr.length < 400) stderr += chunk.toString('utf8'); });
      let settled = false;
      const done = (ok = true) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!ok && attempt < 1 && ingestAccepting) {
          const retry = setTimeout(() => { void runIngestJob(config, payload, attempt + 1).then(resolve); }, 2_000);
          retry.unref?.();
          return;
        }
        if (!ok && stderr.trim()) {
          console.error('[wechat-ingest] remote ingest failed:', stderr.trim().slice(0, 240));
        }
        resolve();
      };
      const timer = setTimeout(() => { terminateChild(child); done(false); }, 18_000);
      timer.unref?.();
      child.on('error', () => done(false));
      child.on('close', code => done(code === 0));
      child.stdin.on('error', () => {});
      child.stdin.end(payload);
    } catch {
      resolve();
    }
  });
}

function pumpIngestQueue() {
  while (ingestActive < INGEST_MAX_CONCURRENT) {
    const idx = ingestPending.findIndex(item => !ingestActiveSessions.has(item.sessionKey));
    if (idx < 0) break;
    const [item] = ingestPending.splice(idx, 1);
    ingestActive += 1;
    ingestActiveSessions.add(item.sessionKey);
    runIngestJob(item.config, item.payload).finally(() => {
      ingestActive -= 1;
      ingestActiveSessions.delete(item.sessionKey);
      item.resolve();
      pumpIngestQueue();
    });
  }
}

export function ingestRemoteChatTurn(config, { sessionKey, messages, extractMemories = true } = {}) {
  try {
    if (!ingestAccepting || !config?.host || !sessionKey || !Array.isArray(messages) || !messages.length) {
      return Promise.resolve();
    }
    const cleanMessages = messages
      .filter(m => m && typeof m === 'object' && (m.role === 'user' || m.role === 'assistant'))
      .map(m => ({
        role: m.role,
        user_id: String(m.userId ?? m.user_id ?? (m.role === 'assistant' ? 'wechat' : '')).trim(),
        name: String(m.name ?? m.nickname ?? m.senderName ?? '').trim().slice(0, 100),
        message_id: String(m.messageId ?? m.message_id ?? '').trim().slice(0, 200),
        text: String(m.text ?? '').slice(0, 8000),
        quoted_text: String(m.quotedText ?? m.quoted_text ?? '').slice(0, 4000),
        ts: Math.floor((Number(m.ts ?? m.timestamp) || Date.now()) > 1e11
          ? (Number(m.ts ?? m.timestamp) || Date.now()) / 1000
          : (Number(m.ts ?? m.timestamp) || Math.floor(Date.now() / 1000))),
      }))
      .filter(m => m.user_id && m.message_id && (m.text.trim() || m.quoted_text.trim()))
      .slice(0, 50);
    if (!cleanMessages.length) return Promise.resolve();
    if (ingestPending.length >= INGEST_MAX_QUEUED) return Promise.resolve();
    const payload = JSON.stringify({
      session_key: String(sessionKey),
      messages: cleanMessages,
      extract_memories: Boolean(extractMemories),
    });
    return new Promise(resolve => {
      ingestPending.push({ config, sessionKey: String(sessionKey), payload, resolve });
      pumpIngestQueue();
    });
  } catch {
    return Promise.resolve();
  }
}

export async function drainRemoteIngestQueue(timeoutMs = 4000) {
  ingestAccepting = false;
  const deadline = Date.now() + Math.max(0, Math.min(15_000, Number(timeoutMs) || 0));
  while ((ingestPending.length || ingestActive > 0) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  while (ingestPending.length) {
    const item = ingestPending.shift();
    item.resolve();
  }
}

// Shared by persistent and one-shot SSH sessions. The SSH stdin stays open
// for the lifetime of the child, even when agy itself reads from /dev/null.
export const agySupervisor = String.raw`
import json, os, signal, subprocess, sys, threading, time
from pathlib import Path

stop = threading.Event()
write_lock = threading.Lock()
for sig in (signal.SIGHUP, signal.SIGTERM, signal.SIGINT):
    signal.signal(sig, lambda *_: stop.set())

# The worker persists across speakers. Bind affinity reads to this turn's
# transport identity without trusting prompt text or starting another SSH call.
if streaming:
    import tempfile
    actor_dir = tempfile.TemporaryDirectory(prefix="wechat-actor-")
    actor_file = Path(actor_dir.name, "sender")
    env["WECHAT_TURN_ACTOR_FILE"] = str(actor_file)

p = subprocess.Popen(args, cwd=cwd, env=env, start_new_session=True,
                     stdin=subprocess.PIPE if streaming else subprocess.DEVNULL,
                     stdout=subprocess.PIPE, stderr=sys.stderr)

def emit(line):
    with write_lock:
        pending = memoryview(line if line.endswith(b"\n") else line + b"\n")
        while pending:
            pending = pending[sys.stdout.buffer.write(pending):]
        sys.stdout.buffer.flush()

def forward():
    try:
        if streaming:
            for line in p.stdout:
                emit(line)
        else:
            # A one-shot command may emit arbitrary chunks without newlines.
            while chunk := p.stdout.read1(65536):
                emit(json.dumps({"type": "_bridge_data", "data": base64.b64encode(chunk).decode()}).encode())
    except OSError:
        stop.set()

def pump():
    try:
        if streaming:
            with os.fdopen(os.dup(0), "rb") as incoming:
                for line in incoming:
                    event = json.loads(line)
                    actor_file.write_text(event.pop("_bridge_actor", ""), encoding="utf-8")
                    p.stdin.write(json.dumps(event, ensure_ascii=False).encode() + b"\n")
                    p.stdin.flush()
        else:
            while os.read(0, 65536):
                pass
    except OSError:
        pass
    finally:
        stop.set()

def snapshot(previous):
    children, stats = {}, {}
    for name in os.listdir("/proc"):
        if not name.isdecimal():
            continue
        try:
            comm, _, rest = Path("/proc", name, "stat").read_bytes().rpartition(b")")
            fields = rest.split()
            if fields[0] in (b"Z", b"X", b"x"):
                continue
            pid = int(name)
            children.setdefault(int(fields[1]), []).append(pid)
            stats[pid] = (comm.partition(b"(")[2].decode(errors="replace"),
                          int(fields[11]) + int(fields[12]))
        except (OSError, ValueError, IndexError):
            continue
    tree = {p.pid}
    stack = [p.pid]
    while stack:
        for pid in children.get(stack.pop(), ()):
            if pid not in tree:
                tree.add(pid)
                stack.append(pid)
    tools = set()
    for pid in tree - {p.pid}:
        name, ticks = stats[pid]
        if name.startswith("python"):
            try:
                argv = Path("/proc", str(pid), "cmdline").read_bytes().split(b"\0")
                script = next((os.path.basename(arg) for arg in argv[1:3] if arg.endswith(b".py")), b"")
            except OSError:
                script = b""
            if script in (b"mcp_server.py", b"codex_mcp_server.py"):
                # A resident MCP server waiting for its next request is not
                # itself proof of activity. Its child tools are counted below.
                if previous.get(pid) == ticks and not children.get(pid):
                    continue
                name = script.decode()
        tools.add(name)
    current = {i: stats[i][1] for i in tree if i in stats}
    previous.clear()
    previous.update(current)
    return len(tree) - 1, sorted(tools), sum(current.values())

def heartbeat():
    previous = {}
    while not stop.wait(20) and p.poll() is None:
        try:
            count, tools, ticks = snapshot(previous)
        except OSError:
            count, tools, ticks = 0, [], None
        try:
            emit(json.dumps(dict(type="_bridge_heartbeat", alive=True, pid=p.pid,
                                 descendants=count, active_tools=tools,
                                 cpu_ticks=ticks, ts=time.time())).encode())
        except OSError:
            stop.set()

reader = threading.Thread(target=forward, daemon=True)
try:
    reader.start()
    threading.Thread(target=pump, daemon=True).start()
    threading.Thread(target=heartbeat, daemon=True).start()
    while p.poll() is None and not stop.wait(0.2):
        pass
finally:
    stop.set()
    try:
        os.killpg(p.pid, signal.SIGTERM)
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            p.poll()
            os.killpg(p.pid, 0)
            time.sleep(0.05)
        os.killpg(p.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    p.wait()
    reader.join(timeout=2)
sys.exit(p.returncode)
`;

function turnOptions(value) {
  const opts = typeof value === 'number' ? { timeoutMs: value } : value ?? {};
  const positive = (n, fallback) => Number.isFinite(n) && n > 0 ? n : fallback;
  return {
    checkInMs: positive(opts.checkInMs, Math.min(90_000, Math.max(30_000, positive(opts.timeoutMs, 60_000)))),
    deadPipeMs: positive(opts.deadPipeMs, 90_000),
    stallMs: positive(opts.stallMs, 360_000),
    maxTotalMs: positive(opts.maxTotalMs, 30 * 60_000),
    onCheckIn: opts.onCheckIn,
  };
}

// Use local monotonic receive times. Remote timestamps can have clock skew.
export class AgyActivity {
  constructor() {
    this.lastEventAt = this.lastHeartbeatAt = this.lastActivityAt = 0;
    this.lastHeartbeat = this.lastCpuTicks = null;
    this.activeTools = [];
  }

  heartbeat(ev) {
    if (ev.alive !== true) return;
    const now = performance.now();
    this.lastHeartbeatAt = now;
    this.lastHeartbeat = ev;
    this.activeTools = Array.isArray(ev.active_tools) ? ev.active_tools.filter(t => typeof t === 'string' && t) : [];
    const ticks = ev.cpu_ticks;
    if (this.activeTools.length || (Number.isFinite(ticks) && this.lastCpuTicks != null && ticks !== this.lastCpuTicks)) {
      this.lastActivityAt = now;
    }
    if (Number.isFinite(ticks)) this.lastCpuTicks = ticks;
  }

  watch(value, fail) {
    const { checkInMs, deadPipeMs, stallMs, maxTotalMs, onCheckIn } = turnOptions(value);
    const start = performance.now();
    let nextCheck = checkInMs;
    const interval = Math.max(1, Math.min(10_000, checkInMs, deadPipeMs / 3, stallMs / 3, maxTotalMs / 3));
    return setInterval(() => {
      const now = performance.now();
      const elapsedMs = Math.floor(now - start);
      const silentMs = now - Math.max(start, this.lastEventAt, this.lastHeartbeatAt);
      const idleMs = now - Math.max(start, this.lastEventAt, this.lastActivityAt);
      const fresh = this.lastHeartbeatAt >= start && now - this.lastHeartbeatAt < deadPipeMs;
      const activeTools = fresh ? this.activeTools : [];
      if (silentMs >= deadPipeMs) return fail(new Error(`Antigravity SSH dead pipe: no events or heartbeat for ${deadPipeMs}ms`));
      if (elapsedMs >= maxTotalMs) return fail(new Error(`Antigravity exceeded safety limit of ${maxTotalMs}ms`));
      if (!activeTools.length && idleMs >= stallMs) return fail(new Error(`Antigravity stalled for ${stallMs}ms`));
      if (elapsedMs < nextCheck || typeof onCheckIn !== 'function') return;
      nextCheck = elapsedMs + Math.max(checkInMs, 60_000);
      const alive = fresh || this.lastEventAt >= start;
      const status = { elapsedMs, alive, activeTools: [...activeTools], descendants: fresh ? this.lastHeartbeat.descendants ?? 0 : 0 };
      Promise.resolve().then(() => onCheckIn(status)).catch(() => {});
    }, interval);
  }
}

export class PersistentAgyWorker extends AgyActivity {
  constructor({ host, user, port, identityFile, knownHostsFile, remoteCwd, agyBin, settings, adminSettings, adminQqId, model, sandbox, conversationId, sessionKey = '', allowAdminOps = false, log = null }) {
    super();
    this.model = model;
    this.sandbox = Boolean(sandbox);
    this.log = log;
    this.conversationId = conversationId || null;
    this.sessionKey = String(sessionKey || '');
    this.allowAdminOps = allowAdminOps === true;
    if (this.sandbox === this.allowAdminOps) throw new Error('Invalid worker sandbox policy');
    this.initializing = true;
    this.manuallyClosed = false;
    this.turnsSent = 0;
    this.startedAt = Date.now();
    this.lastUsedAt = Date.now();
    this.closed = false;
    this.pendingTurn = null;
    this.stdoutBuf = '';
    this.stdoutBytes = 0;
    this.stderrTail = '';

    const b64Cwd = encode(remoteCwd);
    const b64Bin = encode(agyBin);
    const b64Model = encode(model);
    const b64Conv = encode(conversationId || '');
    const b64SessionKey = encode(this.sessionKey);

    // Wrap agy so that when SSH closes stdin (EOF / disconnect), the remote agy
    // process group is terminated immediately instead of becoming an orphan that
    // keeps hammering 429 retries in the background.
    const pyWrapper = [
      'import base64, os',
      'from pathlib import Path',
      `cwd = base64.b64decode('${b64Cwd}').decode()`,
      `agy = base64.b64decode('${b64Bin}').decode()`,
      `model = base64.b64decode('${b64Model}').decode()`,
      `conv = base64.b64decode('${b64Conv}').decode()`,
      `skey = base64.b64decode('${b64SessionKey}').decode()`,
      'env = os.environ.copy()',
      'env["WECHAT_SESSION_KEY"] = skey',
      `env["WECHAT_ALLOW_ADMIN_OPS"] = "${this.allowAdminOps ? '1' : '0'}"`,
      `env["WECHAT_ADMIN_QQ"] = "${this.allowAdminOps && adminQqId ? adminQqId : ''}"`,
      'args = [agy, "--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands", "--model", model]',
      `settings = base64.b64decode('${encode(this.allowAdminOps ? adminSettings || settings : settings)}').decode()`,
      'if settings: args += ["--settings", settings]',
      this.allowAdminOps ? 'pass' : 'args.append("--sandbox")',
      'if conv: args += ["--conversation", conv]',
      'streaming = True',
      agySupervisor,
    ].join('\n');

    const b64Py = encode(pyWrapper);
    const remoteCmd = `python3 -u -c "import base64; exec(base64.b64decode('${b64Py}').decode())"`;

    this.child = spawn('ssh', [...buildSshBaseArgs({ host, user, port, identityFile, knownHostsFile, multiplex: false, keepAlive: true, connectTimeout: 15 }), remoteCmd], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    this.readyPromise = new Promise((resolve, reject) => {
      this._resolveReady = resolve;
      this._rejectReady = reject;
    });
    this._readySettled = false;

    this._readyTimer = this.watch({}, error => {
      if (this._readySettled) return;
      this._failAll(error);
      this.destroy();
    });

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', chunk => this._onStdout(chunk));
    const flushStdout = () => {
      if (!this.closed && this.stdoutBuf) this._onStdout('\n');
    };
    this.child.stdout.on('end', flushStdout);
    this.child.stdout.on('close', flushStdout);
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', chunk => {
      this.stderrTail = (this.stderrTail + chunk).slice(-2000);
    });
    this.child.stdin.on('error', err => {
      if (err.code !== 'EPIPE') this._failAll(err);
    });
    this.child.on('error', err => this._failAll(err));
    this.child.on('close', (code, signal) => {
      flushStdout();
      this.closed = true;
      clearInterval(this._readyTimer);
      const err = new Error(`Persistent agy worker exited (${signal || code})${this.stderrTail.trim() ? `: ${this.stderrTail.trim().slice(-400)}` : ''}`);
      this._failAll(err);
    });
  }

  get isBusy() {
    return this.initializing || Boolean(this.pendingTurn);
  }

  _failAll(err) {
    this.initializing = false;
    if (!this._readySettled) {
      this._readySettled = true;
      clearInterval(this._readyTimer);
      this._rejectReady(err);
    }
    if (this.pendingTurn) {
      const p = this.pendingTurn;
      this.pendingTurn = null;
      clearInterval(p.timer);
      p.reject(err);
    }
  }

  _onStdout(chunk) {
    if (this.closed) return;
    let start = 0;
    while (start < chunk.length) {
      const idx = chunk.indexOf('\n', start);
      const part = chunk.slice(start, idx === -1 ? chunk.length : idx);
      this.stdoutBytes += Buffer.byteLength(part, 'utf8');
      if (this.stdoutBytes > MAX_STDOUT_LINE_BYTES) {
        this.stdoutBuf = '';
        this.stdoutBytes = 0;
        this._failAll(new Error('Antigravity stream JSON line exceeds 16 MiB'));
        this.destroy();
        return;
      }
      this.stdoutBuf += part;
      if (idx === -1) return;
      const line = this.stdoutBuf.trim();
      this.stdoutBuf = '';
      this.stdoutBytes = 0;
      start = idx + 1;
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
        if (!msg || typeof msg !== 'object' || Array.isArray(msg) || (msg.type !== '_bridge_heartbeat' && typeof msg.event !== 'string')) {
          throw new Error('Invalid stream event object');
        }
        if (msg.event === 'result' && (!msg.result || typeof msg.result !== 'object' || Array.isArray(msg.result))) {
          throw new Error('Invalid stream result object');
        }
      } catch (error) {
        const detail = { sessionKey: this.sessionKey, frameLength: line.length, error: error.name };
        try {
          if (this.log) this.log('WARN', 'Ignoring malformed agy stream JSON frame', detail);
          else console.warn('[agy-stream] Ignoring malformed JSON frame', detail);
        } catch {}
        continue;
      }
      try {
        this._handleEvent(msg);
      } catch (error) {
        try {
          if (this.log) this.log('WARN', 'Invalid agy stream event', { sessionKey: this.sessionKey, error: error.message });
          else console.warn('[agy-stream] Invalid stream event', error.message);
        } catch {}
        this._failAll(error);
        this.destroy();
        return;
      }
    }
  }

  _handleEvent(msg) {
    if (msg.type === '_bridge_heartbeat') {
      if (this.pendingTurn?.relayTurn && msg.active_tools?.length) this.pendingTurn.relayTurn.blocked = true;
      this.heartbeat(msg);
      return;
    }
    this.lastEventAt = performance.now();
    if (msg.event === 'init') {
      if (msg.conversation_id) this.conversationId = msg.conversation_id;
      this.initializing = false;
      if (!this._readySettled) {
        this._readySettled = true;
        clearInterval(this._readyTimer);
        this._resolveReady(this.conversationId);
      }
      return;
    }

    if (msg.event === 'step_update' && this.pendingTurn) {
      const p = this.pendingTurn;
      const su = msg.step_update;
      if (p.relayTurn && !['user_input', 'agent_response'].includes(su?.step_type)) p.relayTurn.blocked = true;
      if (!su || typeof su !== 'object' || Array.isArray(su)) {
        p.uncertainStep = true;
        return;
      }
      const stepIndex = su.step_index;
      if (!Number.isSafeInteger(stepIndex) || stepIndex < 0 ||
          typeof su.step_type !== 'string' || !su.step_type.trim()) {
        p.uncertainStep = true;
        return;
      }

      if (su.step_type === 'agent_response') {
        if (typeof su.text_delta === 'string') {
          const previous = p.responseSteps.get(stepIndex) ?? '';
          p.responseSteps.set(stepIndex, previous + su.text_delta);
        }
      } else if (typeof su.step_type === 'string' && su.step_type.trim() && su.step_type !== 'user_input') {
        p.lastNonResponseStepIndex = Math.max(p.lastNonResponseStepIndex, stepIndex);
        if (!p.toolFailure) {
          let rawStep = '';
          try { rawStep = JSON.stringify(su) || ''; } catch {}
          const denied = rawStep.match(/user denied permission for mcp\(([^)]+)\)/i)
            || rawStep.match(/permission check failed[^"\\]*/i);
          if (denied) {
            const toolName = denied[1] && /^[\w./-]+$/.test(denied[1]) ? denied[1].slice(0, 120) : 'unknown';
            p.toolFailure = { reason: 'permission_denied', tool: toolName };
            this.log?.('WARN', 'Antigravity tool permission denied', { sessionKey: this.sessionKey, allowAdminOps: this.allowAdminOps, tool: toolName });
          } else if (su.error || su.is_error === true || /^(?:failed|error|denied|rejected)$/i.test(String(su.status || ''))) {
            p.toolFailure = { reason: 'step_error', tool: String(su.step_type || 'unknown').slice(0, 60) };
            this.log?.('WARN', 'Antigravity non-response step failed', { sessionKey: this.sessionKey, stepType: p.toolFailure.tool, status: su.status || null });
          }
        }
      }
      return;
    }

    if (msg.event === 'result' && this.pendingTurn) {
      const p = this.pendingTurn;
      const res = msg.result;
      if (p.relayTurn && res.denied_actions?.length) p.relayTurn.blocked = true;
      if (res.conversation_id) this.conversationId = res.conversation_id;
      const usage = res.usage || {};
      const failure = res.status !== 'SUCCESS'
        ? new Error(`Antigravity stream status=${res.status}: ${res.error || 'unknown'}`)
        : null;
      if (
        failure &&
        res.status === 'ERROR' &&
        typeof res.error === 'string' &&
        /a response attempt was discarded due to a generation error|output retries exhausted after \d+ attempts?\b/i.test(res.error)
      ) {
        failure.code = 'AGY_GENERATION';
        failure.replaySafe =
          !this.allowAdminOps &&
          p.lastNonResponseStepIndex === -1 &&
          !p.uncertainStep &&
          !p.toolFailure &&
          (res.denied_actions == null || (Array.isArray(res.denied_actions) && res.denied_actions.length === 0));
      }
      let response = failure ? '' : String(res.response ?? '');
      if (!failure && p.responseSteps?.size > 0 &&
          (!response.trim() || p.responseSteps.size > 1 || p.lastNonResponseStepIndex >= 0)) {
        const steps = [...p.responseSteps.entries()]
          .filter(([, text]) => text.trim().length > 0)
          .sort(([a], [b]) => a - b);
        const finalText = steps
          .filter(([index]) => index > p.lastNonResponseStepIndex)
          .map(([, text]) => text)
          .join('');
        const candidate = finalText.trim() ? finalText : (steps.at(-1)?.[1] ?? '');
        if (finalText.trim() && p.lastNonResponseStepIndex >= 0) {
          const prefix = steps
            .filter(([index]) => index <= p.lastNonResponseStepIndex)
            .map(([, text]) => text)
            .join('').trim();
          const full = response.trimStart();
          if (prefix && full.startsWith(prefix)) {
            const remainder = full.slice(prefix.length).trimStart();
            if (remainder.startsWith(finalText.trim())) response = remainder;
          }
        }
        if (candidate.trim() && candidate.trim().length >= response.trim().length) {
          response = candidate;
        }
      }
      if (!failure && Array.isArray(res.denied_actions) && res.denied_actions.length > 0) {
        const names = res.denied_actions.map(a => a?.display_name || a?.action || 'unknown').filter(Boolean).join(', ');
        this.log?.('WARN', 'Antigravity result contained denied_actions', { sessionKey: this.sessionKey, allowAdminOps: this.allowAdminOps, denied: names });
        if (!response.trim()) {
          response = `刚才调用工具（${names || 'mcp'}）被当前会话的权限策略拦截了，任务没有执行。`;
        }
      } else if (!failure && !response.trim() && p.toolFailure) {
        response = p.toolFailure.reason === 'permission_denied'
          ? `刚才调用工具（${p.toolFailure.tool}）被当前会话的权限白名单拦截了，任务没有执行。`
          : '刚才调用工具执行报错，这一轮没有生成回复，详情已记录日志。';
      }
      const result = failure ? null : {
        conversationId: this.conversationId || res.conversation_id,
        response,
        modelUsed: this.model,
        durationSeconds: res.duration_seconds,
        inputTokens: Number(usage.input_tokens || 0) || 0,
        totalTokens: Number(usage.total_tokens || 0) || 0,
      };
      this.pendingTurn = null;
      clearInterval(p.timer);
      this.lastUsedAt = Date.now();
      if (failure) p.reject(failure);
      else p.resolve(result);
    }
  }

  async sendTurn(prompt, timeoutOrOptions = {}, checkCurrent = null) {
    if (this.closed) throw new Error('Persistent agy worker is closed');
    await this.readyPromise;
    checkCurrent?.();
    if (this.closed) throw new Error('Persistent agy worker closed after init');
    if (this.pendingTurn) throw new Error('Concurrent turn on single persistent agy worker');

    this.lastUsedAt = Date.now();
    this.turnsSent += 1;
    return new Promise((resolve, reject) => {
      const timer = this.watch(timeoutOrOptions, err => {
        if (this.pendingTurn?.timer !== timer) return;
        this._failAll(err);
        this.destroy();
      });

      this.pendingTurn = {
        resolve,
        reject,
        timer,
        relayTurn: timeoutOrOptions?.relayTurn,
        responseSteps: new Map(),
        lastNonResponseStepIndex: -1,
        uncertainStep: false,
      };
      const line = JSON.stringify({
        event: 'user',
        _bridge_actor: String(timeoutOrOptions?.turnActor || ''),
        message: { role: 'user', content: String(prompt) },
      }) + '\n';
      this.child.stdin.write(line, err => {
        if (err && this.pendingTurn?.timer === timer) {
          const p = this.pendingTurn;
          this.pendingTurn = null;
          clearInterval(p.timer);
          this.destroy();
          p.reject(err);
        }
      });
    });
  }

  destroy(manual = false) {
    if (manual) this.manuallyClosed = true;
    if (this.closed) return;
    this.closed = true;
    clearInterval(this._readyTimer);
    this._failAll(new Error(manual ? 'Persistent agy worker manually closed' : 'Persistent agy worker destroyed'));
    this.stdoutBuf = '';
    this.stdoutBytes = 0;
    try { this.child.stdin.end(); } catch {}
    terminateChild(this.child);
  }
}

export class AgyStreamPool {
  constructor(sshConfig, { quiet, maxWorkers = 4, idleTtlMs = 45 * 60_000, log = null } = {}) {
    this.sshConfig = sshConfig;
    this.quiet = quiet;
    this.maxWorkers = Number.isSafeInteger(maxWorkers) && maxWorkers > 0 ? maxWorkers : 4;
    this.idleTtlMs = idleTtlMs;
    this.log = log;
    this.workers = new Map();
    this.closed = false;
    this.activeSessions = new Set();
    this.waiters = [];

    this.gcTimer = setInterval(() => this._reapIdle(), 60_000);
    this.gcTimer.unref();
  }

  _reapIdle() {
    const now = Date.now();
    for (const [key, worker] of this.workers.entries()) {
      if (this.activeSessions.has(key)) continue;
      if (worker.closed || (!worker.isBusy && now - worker.lastUsedAt > this.idleTtlMs)) {
        this.log?.('INFO', 'Reaping idle persistent agy worker', { sessionKey: key });
        worker.destroy();
        this.workers.delete(key);
      }
    }
  }

  _evictOldestIfFull() {
    while (this.workers.size >= this.maxWorkers) {
      let candidate = null;
      for (const [key, worker] of this.workers) {
        if (this.activeSessions.has(key) || (!worker.closed && worker.isBusy)) continue;
        if (!candidate || worker.closed || worker.lastUsedAt < candidate.worker.lastUsedAt) {
          candidate = { key, worker };
          if (worker.closed) break;
        }
      }
      if (!candidate) return false;
      this.workers.delete(candidate.key);
      candidate.worker.destroy();
    }
    return true;
  }

  workerSlot(sessionKey, allowAdminOps = false) {
    return allowAdminOps ? 'admin#' + sessionKey : sessionKey;
  }

  hasWorker(sessionKey, allowAdminOps = false) {
    const worker = this.workers.get(this.workerSlot(sessionKey, allowAdminOps));
    return !!worker && !worker.closed;
  }

  _canStart(slot) {
    if (this.activeSessions.has(slot)) return false;
    const own = this.workers.get(slot);
    if (own) return own.closed || !own.isBusy;
    if (this.workers.size < this.maxWorkers) return true;
    for (const [key, worker] of this.workers) {
      if (!this.activeSessions.has(key) && (worker.closed || !worker.isBusy)) return true;
    }
    return false;
  }

  _drainWaiters() {
    if (this.closed) return;
    for (let i = 0; i < this.waiters.length;) {
      const waiter = this.waiters[i];
      if (!this._canStart(waiter.sessionKey)) {
        i++;
        continue;
      }
      this.waiters.splice(i, 1);
      waiter.start();
    }
  }

  closeSession(sessionKey) {
    this._closeSlot(this.workerSlot(sessionKey));
    this._closeSlot(this.workerSlot(sessionKey, true));
    this._drainWaiters();
  }

  _closeSlot(slot) {
    const remaining = [];
    for (const waiter of this.waiters) {
      if (waiter.sessionKey === slot) waiter.reject(new Error('Persistent agy session closed'));
      else remaining.push(waiter);
    }
    this.waiters = remaining;
    const w = this.workers.get(slot);
    if (w) {
      w.destroy(true);
      this.workers.delete(slot);
    }
  }

  closeAll() {
    this.closed = true;
    clearInterval(this.gcTimer);
    for (const waiter of this.waiters.splice(0)) waiter.reject(new Error('Persistent agy pool is closed'));
    for (const w of this.workers.values()) w.destroy(true);
    this.workers.clear();
  }

  get stats() {
    return {
      activeWorkers: this.workers.size,
      maxWorkers: this.maxWorkers,
    };
  }

  async sendTurn({ sessionKey, model, prompt, conversationId, sandbox = true, allowAdminOps = false, ...watchdog }) {
    if (this.closed) throw new Error('Persistent agy pool is closed');
    if (typeof allowAdminOps !== 'boolean' || !sessionKey || sessionKey.includes('#')) throw new Error('Invalid session');
    if (this.quiet) {
      const signal = this.quiet.agySignal;
      await this.quiet.guardAgy();
      watchdog.signal = watchdog.signal ? AbortSignal.any([signal, watchdog.signal]) : signal;
    }
    const slot = this.workerSlot(sessionKey, allowAdminOps);
    const options = { sessionKey, slot, model, prompt, conversationId, sandbox: !allowAdminOps, watchdog, allowAdminOps };
    return new Promise((resolve, reject) => {
      const start = () => {
        if (this.closed) {
          reject(new Error('Persistent agy pool is closed'));
          return;
        }
        this.activeSessions.add(slot);
        this._sendReservedTurn(options).then(resolve, reject).finally(() => {
          this.activeSessions.delete(slot);
          this._drainWaiters();
        });
      };
      if (this._canStart(slot)) start();
      else {
        const { signal } = watchdog;
        if (signal?.aborted) {
          reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          return;
        }
        const cancel = () => {
          const i = this.waiters.indexOf(entry);
          if (i < 0) return;
          this.waiters.splice(i, 1);
          reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }));
        };
        const off = () => signal?.removeEventListener('abort', cancel);
        const entry = {
          sessionKey: slot,
          start: () => { off(); start(); },
          reject: error => { off(); reject(error); },
        };
        this.waiters.push(entry);
        signal?.addEventListener('abort', cancel, { once: true });
      }
    });
  }

  async _sendReservedTurn(options, retry = false) {
    let {
      sessionKey, slot, model, prompt,
      conversationId, sandbox, allowAdminOps,
    } = options;
    const {
      signal,
      isCurrent,
      invalidateResume,
      buildFreshPrompt,
      ...watchdog
    } = options.watchdog || {};
    const check = () => {
      signal?.throwIfAborted();
      if (isCurrent && !isCurrent()) {
        throw Object.assign(new Error('Stale turn'), { name: 'AbortError' });
      }
    };
    check();
    if (this.closed) throw new Error('Persistent agy pool is closed');
    let worker = this.workers.get(slot);
    // Group admin conversations live only in their own worker. Never resume shared chat history.
    if (allowAdminOps && /^(?:wx_)?group:/.test(sessionKey)) {
      conversationId = worker?.allowAdminOps === true && worker.model === model && worker.turnsSent < 40
        ? worker.conversationId || undefined : undefined;
    }
    if (worker && !worker.closed && worker.isBusy) throw new Error('Concurrent turn on single persistent agy worker');
    const needFreshWorker =
      !worker ||
      worker.closed ||
      worker.model !== model ||
      worker.sandbox !== Boolean(sandbox) ||
      worker.allowAdminOps !== Boolean(allowAdminOps) ||
      (conversationId !== undefined && (conversationId || null) !== (worker.conversationId || null)) ||
      (conversationId === undefined && worker.turnsSent > 0);

    if (needFreshWorker) {
      if (worker) {
        worker.destroy();
        this.workers.delete(slot);
      }
      if (!this._evictOldestIfFull()) throw new Error('All persistent agy workers are busy');
      this.log?.('INFO', 'Spawning persistent agy stream-json worker', {
        sessionKey,
        model,
        resuming: Boolean(conversationId),
        allowAdminOps: Boolean(allowAdminOps),
      });
      if (this.closed) throw new Error('Persistent agy pool is closed');
      worker = new PersistentAgyWorker({
        ...this.sshConfig,
        model,
        sandbox,
        conversationId,
        sessionKey,
        allowAdminOps: Boolean(allowAdminOps),
        log: this.log,
      });
      this.workers.set(slot, worker);
    }

    const turnsBefore = worker.turnsSent;
    const cancel = () => worker.destroy(true);
    signal?.addEventListener('abort', cancel, { once: true });
    let cleanup = true;

    try {
      const res = await worker.sendTurn(prompt, watchdog, check);
      if (this.quiet?.relayEnabled && res.response?.trim()) {
        // This answer is already paid for. A near-zero check gates the next
        // turn through the shared flight, without replaying a completed one.
        void this.quiet.afterTurn(false);
      } else if (this.quiet) {
        await this.quiet.afterTurn(this.quiet.relayEnabled && !res.response?.trim());
      }
      check();
      cleanup = false;
      return { ...res, reset: retry, persistentReused: !needFreshWorker };
    } catch (err) {
      check();
      if (this.quiet) await this.quiet.afterTurn(true, err);
      check();
      const live = () => !this.closed && !worker.manuallyClosed && this.workers.get(slot) === worker;
      if (
        retry ||
        !conversationId ||
        !live() ||
        err?.name === 'AbortError' ||
        err?.code === 'ABORT_ERR'
      ) {
        throw err;
      }

      const dispatched = worker.turnsSent > turnsBefore;
      if (dispatched) {
        if (err?.code !== 'AGY_GENERATION') throw err;
        const isolated = allowAdminOps && /^(?:wx_)?group:/.test(sessionKey);
        // Invalidate the poisoned conversation ID even when this turn cannot be replayed.
        if (!isolated && await invalidateResume?.(conversationId) !== true) {
          throw err;
        }
        check();
        if (allowAdminOps || err.replaySafe !== true || !buildFreshPrompt) {
          throw err;
        }
      }

      if (!live()) throw err;
      const next = buildFreshPrompt ? await buildFreshPrompt() : prompt;
      check();
      if (!live() || typeof next !== 'string' || !next.trim()) {
        throw err;
      }

      this.log?.('WARN', 'Retrying agy turn with fresh conversation', {
        sessionKey,
        reason: dispatched ? 'generation_error' : 'resume_init',
      });
      this.workers.delete(slot);
      worker.destroy();
      cleanup = false;
      return this._sendReservedTurn({
        ...options,
        conversationId: undefined,
        prompt: next,
      }, true);
    } finally {
      signal?.removeEventListener('abort', cancel);
      if (cleanup) {
        if (this.workers.get(slot) === worker) {
          this.workers.delete(slot);
        }
        worker.destroy();
      }
    }
  }
}
