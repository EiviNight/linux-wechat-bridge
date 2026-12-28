import fs from 'node:fs';
import path from 'node:path';

export class SessionStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.sessions = new Map();
    this.load();
  }

  load() {
    this.loadError = null;
    this.writeBlocked = false;
    this.corruptBackupPath = null;
    let text;
    try {
      text = fs.readFileSync(this.filePath, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        this.sessions = new Map();
        return;
      }
      this.loadError = error;
      this.writeBlocked = true;
      console.error('[session-store] Cannot read session store, writes disabled', this.filePath, error);
      return;
    }

    let raw;
    try {
      raw = JSON.parse(text);
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('Session store root must be a JSON object');
      }
    } catch (error) {
      this.loadError = error;
      this.writeBlocked = true;
      try {
        let timestamp = Date.now();
        let backup = `${this.filePath}.corrupt.${timestamp}`;
        while (fs.existsSync(backup)) backup = `${this.filePath}.corrupt.${++timestamp}`;
        fs.renameSync(this.filePath, backup);
        this.corruptBackupPath = backup;
        this.sessions = new Map();
        this.writeBlocked = false;
        console.error('[session-store] Corrupt session store backed up, starting a new store', backup, error);
      } catch (backupError) {
        this.loadError = backupError;
        this.writeBlocked = true;
        console.error('[session-store] Corrupt session store backup failed, writes disabled', this.filePath, error, backupError);
      }
      return;
    }

    const loaded = new Map();
    for (const [k, v] of Object.entries(raw)) {
      if (v && typeof v === 'object') loaded.set(k, v);
    }
    this.sessions = loaded;
  }

  save(sessions = this.sessions) {
    if (this.writeBlocked) {
      throw new Error('Session store writes disabled until a successful reload', { cause: this.loadError });
    }
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    const data = Object.fromEntries(sessions.entries());
    try {
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, this.filePath);
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch {}
    }
  }

  get(sessionKey) {
    return this.sessions.get(sessionKey) ?? null;
  }

  upsert(sessionKey, patch) {
    const prev = this.sessions.get(sessionKey) ?? { turns: 0 };
    const next = {
      ...prev,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    const staged = new Map(this.sessions);
    staged.set(sessionKey, next);
    this.save(staged);
    this.sessions = staged;
    return next;
  }

  clearConversation(sessionKey) {
    const prev = this.sessions.get(sessionKey);
    if (!prev) return false;
    const next = { ...prev, conversationId: null, sessionId: null, contextTokens: 0,
      lastInputTokens: null, isFreshWindow: true, turns: 0, updatedAt: new Date().toISOString() };
    const staged = new Map(this.sessions);
    staged.set(sessionKey, next);
    this.save(staged);
    this.sessions = staged;
    return true;
  }

  listSummary() {
    return [...this.sessions.entries()].map(([sessionKey, s]) => ({
      sessionKey,
      hasConversation: Boolean(s.conversationId || s.sessionId),
      model: s.model ?? null,
      turns: s.turns ?? 0,
      updatedAt: s.updatedAt ?? null,
    }));
  }
}
