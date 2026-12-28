// message-archive.mjs
// Conversation-scoped local message archive.
// Node.js 22+ — no external dependencies.

import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

let DatabaseSync = null;

try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  // Older Node installations can continue in degraded mode.
}

const DAY_MS = 86_400_000;

const DEFAULT_MAX_ROWS = 200_000;
const DEFAULT_MAX_AGE_DAYS = 366;
const DEFAULT_PRUNE_EVERY = 500;

const MAX_TEXT = 65_536;
const MAX_QUOTE_TEXT = 16_384;
const MAX_ATTACHMENTS = 16;
const MAX_ATTACHMENT_JSON = 65_536;
const MAX_QUERY = 512;

function integer(value, fallback, min, max) {
  const n = Number(value);

  if (!Number.isFinite(n)) return fallback;

  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function str(value, max = MAX_TEXT) {
  if (value == null) return '';

  return String(value)
    .replace(/\u0000/g, '')
    .slice(0, max);
}

function identifier(value, label = 'identifier') {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) {
    throw new TypeError(`${label} must be a lossless string`);
  }

  if (
    typeof value !== 'string' &&
    typeof value !== 'number' &&
    typeof value !== 'bigint'
  ) {
    throw new TypeError(`Invalid ${label}`);
  }

  const s = String(value);

  if (
    !s ||
    s.length > 512 ||
    s !== s.trim() ||
    /[\u0000-\u001f\u007f]/u.test(s)
  ) {
    throw new TypeError(`Invalid ${label}`);
  }

  return s;
}

function optionalId(value, label = 'identifier') {
  if (value == null || value === '') return '';

  return identifier(value, label);
}

export function archiveTimestamp(value, fallback = Date.now()) {
  if (value == null || value === '') return fallback;

  let n = Number(value);

  if (!Number.isFinite(n) && typeof value === 'string') {
    n = Date.parse(value);
  }

  if (!Number.isFinite(n) || n <= 0) return fallback;

  if (n < 100_000_000_000) n *= 1000;

  n = Math.trunc(n);

  if (!Number.isSafeInteger(n) || n > 8_640_000_000_000_000) {
    return fallback;
  }

  return n;
}

/**
 * Use at model/prompt boundaries.
 * Preserve the original message separately in SQLite.
 */
export function archivePromptText(value, max = 4096) {
  return str(value, max * 2)
    .normalize('NFKC')
    .replace(/[\p{Cf}\u0000-\u001f\u007f-\u009f]/gu, ' ')
    .replace(/\[/gu, '〔')
    .replace(/\]/gu, '〕')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, max);
}

/**
 * Store only recognized transport metadata.
 * Never accept filesystem paths from incoming messages.
 */
function publicAttachment(a) {
  if (!a || typeof a !== 'object') return null;

  const type = str(a.type, 32).toLowerCase();

  if (!/^[a-z0-9_-]{1,32}$/u.test(type)) return null;

  const result = { type };
  const forwardId = a.forwardId ?? a.data?.id ?? a.id;
  if (type === 'forward' && /^[\w.:-]{1,256}$/u.test(String(forwardId ?? ''))) {
    result.forwardId = String(forwardId);
  }
  if (/^[1-9]\d{0,19}$/u.test(String(a.svrId ?? ''))) result.svrId = String(a.svrId);
  if (Number.isSafeInteger(a.localId) && a.localId > 0) result.localId = a.localId;
  const filename = a.filename || a.file_name;
  if (typeof filename === 'string' && /^[^\\/:*?"<>|\x00-\x1f]{1,255}$/u.test(filename) && !/^\.+$/u.test(filename)) {
    result.filename = filename;
  }

  for (const key of [
    'id',
    'kind',
    'fileId',
    'file_id',
    'fid',
    'uuid',
    'md5',
    'sha256',
    'emojiId',
    'emoji_id',
    'packageId',
    'package_id',
    'summary',
    'name',
    'description',
    'mime',
    'mimeType',
    'subType',
    'sub_type',
  ]) {
    const value = a[key];

    if (
      typeof value === 'string' ||
      typeof value === 'number'
    ) {
      if (!/https?:\/\/|(?:^|[?&])(?:rkey|auth|token|sig(?:nature)?)=/iu.test(String(value))) {
        result[key] = str(value, 512);
      }
    }
  }

  if (
    typeof a.file === 'string' &&
    /^[A-Za-z0-9_.=-]{1,512}$/u.test(a.file) &&
    a.file !== '.' &&
    a.file !== '..'
  ) {
    result.file = a.file;
  }

  // Signed transport URLs belong only in the live OneBot cache.
  for (const key of ['size', 'width', 'height']) {
    const n = Number(a[key]);

    if (Number.isSafeInteger(n) && n >= 0) {
      result[key] = n;
    }
  }

  return result;
}

export function archivePublicAttachments(attachments) {
  if (!Array.isArray(attachments)) return [];

  return attachments
    .slice(0, MAX_ATTACHMENTS)
    .map(publicAttachment)
    .filter(Boolean);
}

/**
 * Only the trusted outbound delivery path may supply these descriptors.
 */
function trustedLocalImage(a) {
  if (!a || typeof a !== 'object') {
    throw new TypeError('Invalid outgoing image descriptor');
  }

  const localPath = String(a.localPath ?? '');
  const vaultId = str(a.vaultId, 256);
  const sha256 = String(a.sha256 ?? '').toLowerCase();

  if (
    !localPath ||
    !isAbsolute(localPath) ||
    localPath.length > 4096 ||
    localPath.includes('\u0000')
  ) {
    throw new TypeError('Invalid outgoing image path');
  }

  if (!/^[a-f0-9]{64}$/u.test(sha256)) {
    throw new TypeError('Outgoing image requires SHA-256');
  }

  const size = Number(a.size);

  if (!Number.isSafeInteger(size) || size <= 0) {
    throw new TypeError('Invalid outgoing image size');
  }

  return {
    type: 'image',
    archiveLocal: true,
    kind: a.kind === 'sticker' ? 'sticker' : 'image',
    localPath: resolve(localPath),
    vaultId,
    sha256,
    size,
    name: str(a.name, 256),
  };
}

function parseAttachments(json) {
  if (
    typeof json !== 'string' ||
    json.length > MAX_ATTACHMENT_JSON
  ) {
    return [];
  }

  try {
    const parsed = JSON.parse(json);

    if (!Array.isArray(parsed)) return [];

    return parsed
      .slice(0, MAX_ATTACHMENTS)
      .filter(a => a && typeof a === 'object')
      .map(a => a.archiveLocal === true ? a : publicAttachment(a))
      .filter(Boolean);
  } catch {
    return [];
  }
}

function encodeAttachments(attachments) {
  const result = [];

  for (const attachment of attachments.slice(0, MAX_ATTACHMENTS)) {
    const next = [...result, attachment];

    if (JSON.stringify(next).length > MAX_ATTACHMENT_JSON) break;

    result.push(attachment);
  }

  return JSON.stringify(result);
}

function decodeRow(row) {
  if (!row || row.recalled) return null;

  return {
    id: row.id,
    sessionKey: row.session_key,
    messageId: row.message_id,
    serverId: row.server_id || null,
    ...(row.local_id ? { localId: row.local_id } : {}),
    userId: row.sender_id,
    senderId: row.sender_id,
    nickname: row.sender_name,
    senderName: row.sender_name,
    isSelf: Boolean(row.is_self),
    timestamp: row.ts,
    time: Math.floor(row.ts / 1000),
    text: row.text,
    replyId: row.quoted_id || null,
    quotedId: row.quoted_id || null,
    quotedSenderName: row.quoted_sender_name,
    quotedText: row.quoted_text,
    attachments: parseAttachments(row.attachments_json),
    recalled: false,
  };
}

export class MessageArchive {
  #db = null;
  #statements = new Map();
  #writes = 0;
  #closed = false;
  #failed = false;
  #tokenizer = null;
  #log;
  #maxRows;
  #maxAgeMs;
  #pruneEvery;

  constructor({
    filename,
    log = null,
    maxRows = DEFAULT_MAX_ROWS,
    maxAgeDays = DEFAULT_MAX_AGE_DAYS,
    pruneEvery = DEFAULT_PRUNE_EVERY,
  } = {}) {
    this.#log = typeof log === 'function' ? log : null;

    this.#maxRows = integer(
      maxRows,
      DEFAULT_MAX_ROWS,
      1,
      10_000_000,
    );

    this.#maxAgeMs = integer(
      maxAgeDays,
      DEFAULT_MAX_AGE_DAYS,
      1,
      3650,
    ) * DAY_MS;

    this.#pruneEvery = integer(
      pruneEvery,
      DEFAULT_PRUNE_EVERY,
      1,
      100_000,
    );

    if (!DatabaseSync) {
      this.#log?.('WARN', 'Message archive unavailable', {
        reason: 'node:sqlite unavailable',
      });

      return;
    }

    if (!filename || typeof filename !== 'string') {
      throw new TypeError('MessageArchive filename is required');
    }

    const dbPath = filename === ':memory:'
      ? filename
      : resolve(filename);

    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), {
        recursive: true,
        mode: 0o700,
      });
    }

    try {
      this.#db = new DatabaseSync(dbPath);

      this.#db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        PRAGMA foreign_keys = ON;
        PRAGMA secure_delete = ON;
        PRAGMA temp_store = MEMORY;
        PRAGMA wal_autocheckpoint = 1000;
      `);

      if (dbPath !== ':memory:') {
        const mode = this.#db
          .prepare('PRAGMA journal_mode')
          .get();

        if (String(mode.journal_mode).toLowerCase() !== 'wal') {
          throw new Error('SQLite WAL mode unavailable');
        }
      }

      this.#transaction(() => {
        this.#initializeSchema();
        this.#initializeFts();
        this.#prune();
      });

      this.#log?.('INFO', 'Message archive ready', {
        tokenizer: this.#tokenizer,
        maxRows: this.#maxRows,
        maxAgeDays: this.#maxAgeMs / DAY_MS,
      });
    } catch (error) {
      try {
        this.#db?.close();
      } catch {
        // Preserve initial exception.
      }

      this.#db = null;
      this.#failed = true;

      throw error;
    }
  }

  get enabled() {
    return Boolean(this.#db && !this.#closed && !this.#failed);
  }

  get tokenizer() {
    return this.#tokenizer;
  }

  #statement(sql) {
    let statement = this.#statements.get(sql);

    if (!statement) {
      statement = this.#db.prepare(sql);
      this.#statements.set(sql, statement);
    }

    return statement;
  }

  #transaction(fn) {
    this.#db.exec('BEGIN IMMEDIATE');

    try {
      const result = fn();

      this.#db.exec('COMMIT');

      return result;
    } catch (error) {
      try {
        this.#db.exec('ROLLBACK');
      } catch {
        this.#failed = true;
      }

      throw error;
    }
  }

  #initializeSchema() {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id                  INTEGER PRIMARY KEY AUTOINCREMENT,
        session_key         TEXT NOT NULL,
        message_id          TEXT NOT NULL,
        server_id           TEXT,
        local_id            INTEGER,
        sender_id           TEXT NOT NULL DEFAULT '',
        sender_name         TEXT NOT NULL DEFAULT '',
        is_self             INTEGER NOT NULL DEFAULT 0
                            CHECK (is_self IN (0, 1)),
        ts                  INTEGER NOT NULL,
        text                TEXT NOT NULL DEFAULT '',
        quoted_id           TEXT,
        quoted_sender_name  TEXT NOT NULL DEFAULT '',
        quoted_text         TEXT NOT NULL DEFAULT '',
        attachments_json    TEXT NOT NULL DEFAULT '[]',
        recalled            INTEGER NOT NULL DEFAULT 0
                            CHECK (recalled IN (0, 1))
      );

      CREATE UNIQUE INDEX IF NOT EXISTS messages_session_message
        ON messages(session_key, message_id);

      CREATE INDEX IF NOT EXISTS messages_session_server
        ON messages(session_key, server_id);

      CREATE INDEX IF NOT EXISTS messages_session_ts
        ON messages(session_key, ts, id);

      CREATE INDEX IF NOT EXISTS messages_session_quote
        ON messages(session_key, quoted_id);

      CREATE INDEX IF NOT EXISTS messages_retention
        ON messages(ts, id);

      CREATE TABLE IF NOT EXISTS archive_recalls (
        session_key  TEXT NOT NULL,
        ref_id       TEXT NOT NULL,
        recalled_at  INTEGER NOT NULL,
        PRIMARY KEY (session_key, ref_id)
      ) WITHOUT ROWID;
    `);
    if (!this.#db.prepare('PRAGMA table_info(messages)').all().some(row => row.name === 'local_id')) {
      this.#db.exec('ALTER TABLE messages ADD COLUMN local_id INTEGER');
    }
  }

  #initializeFts() {
    const existing = this.#db.prepare(`
      SELECT sql
      FROM sqlite_master
      WHERE type = 'table'
        AND name = 'messages_fts'
    `).get();

    let rebuild = false;

    if (existing) {
      this.#tokenizer = /trigram/i.test(existing.sql)
        ? 'trigram'
        : 'unicode61';
    } else {
      try {
        this.#db.exec(`
          CREATE VIRTUAL TABLE messages_fts USING fts5(
            text,
            quoted_text,
            content='messages',
            content_rowid='id',
            tokenize='trigram'
          );
        `);

        this.#tokenizer = 'trigram';
      } catch (error) {
        if (!/tokenizer|trigram/i.test(String(error.message))) {
          throw error;
        }

        this.#db.exec(`
          CREATE VIRTUAL TABLE messages_fts USING fts5(
            text,
            quoted_text,
            content='messages',
            content_rowid='id',
            tokenize='unicode61'
          );
        `);

        this.#tokenizer = 'unicode61';

        this.#log?.('WARN', 'FTS5 trigram unavailable', {
          fallback: 'unicode61',
        });
      }

      rebuild = true;
    }

    this.#db.exec(`
      CREATE TRIGGER IF NOT EXISTS messages_fts_ai
      AFTER INSERT ON messages
      BEGIN
        INSERT INTO messages_fts(rowid, text, quoted_text)
        VALUES (new.id, new.text, new.quoted_text);
      END;

      CREATE TRIGGER IF NOT EXISTS messages_fts_ad
      AFTER DELETE ON messages
      BEGIN
        INSERT INTO messages_fts(
          messages_fts, rowid, text, quoted_text
        )
        VALUES (
          'delete', old.id, old.text, old.quoted_text
        );
      END;

      CREATE TRIGGER IF NOT EXISTS messages_fts_au
      AFTER UPDATE OF text, quoted_text ON messages
      BEGIN
        INSERT INTO messages_fts(
          messages_fts, rowid, text, quoted_text
        )
        VALUES (
          'delete', old.id, old.text, old.quoted_text
        );

        INSERT INTO messages_fts(rowid, text, quoted_text)
        VALUES (new.id, new.text, new.quoted_text);
      END;
    `);

    if (rebuild) {
      this.#db.exec(`
        INSERT INTO messages_fts(messages_fts)
        VALUES ('rebuild');
      `);
    }
  }

  #cutoff() {
    return Date.now() - this.#maxAgeMs;
  }

  #prune() {
    this.#statement(`
      DELETE FROM messages
      WHERE ts < ?
    `).run(this.#cutoff());

    this.#statement(`
      DELETE FROM messages
      WHERE id IN (
        SELECT id
        FROM messages
        ORDER BY ts DESC, id DESC
        LIMIT -1 OFFSET ?
      )
    `).run(this.#maxRows);

    // Recall identifiers deliberately survive message pruning.
    // They contain no message body or media descriptors.
  }

  #hasRecall(sessionKey, ref) {
    if (!ref) return false;

    return Boolean(this.#statement(`
      SELECT 1 AS found
      FROM archive_recalls
      WHERE session_key = ?
        AND ref_id = ?
      LIMIT 1
    `).get(sessionKey, ref));
  }

  /**
   * Fail closed for quote retrieval when recall state is unavailable.
   */
  isRecalled(sessionKey, idOrServerId) {
    if (!this.enabled) return true;

    const session = identifier(sessionKey, 'sessionKey');
    const ref = identifier(idOrServerId, 'message reference');

    return this.#hasRecall(session, ref);
  }

  #redact(session, initialRefs) {
    const pending = [...new Set(initialRefs.filter(Boolean))];
    const seen = new Set();

    const find = this.#statement(`
      SELECT message_id, server_id
      FROM messages
      WHERE session_key = ?
        AND (message_id = ? OR server_id = ?)
    `);

    const tombstone = this.#statement(`
      INSERT INTO archive_recalls(
        session_key, ref_id, recalled_at
      )
      VALUES (?, ?, ?)
      ON CONFLICT(session_key, ref_id)
      DO NOTHING
    `);

    const wipe = this.#statement(`
      UPDATE messages
      SET recalled = 1,
          text = '',
          quoted_id = NULL,
          quoted_sender_name = '',
          quoted_text = '',
          attachments_json = '[]'
      WHERE session_key = ?
        AND (message_id = ? OR server_id = ?)
    `);

    const wipeCopies = this.#statement(`
      UPDATE messages
      SET quoted_id = NULL,
          quoted_sender_name = '',
          quoted_text = ''
      WHERE session_key = ?
        AND quoted_id = ?
    `);

    let affected = 0;
    const now = Date.now();

    while (pending.length) {
      const ref = pending.pop();

      if (!ref || seen.has(ref)) continue;

      seen.add(ref);

      const aliases = find.all(session, ref, ref);

      for (const alias of aliases) {
        if (alias.message_id && !seen.has(alias.message_id)) {
          pending.push(alias.message_id);
        }

        if (alias.server_id && !seen.has(alias.server_id)) {
          pending.push(alias.server_id);
        }
      }

      tombstone.run(session, ref, now);

      affected += Number(wipe.run(session, ref, ref).changes);
      wipeCopies.run(session, ref);
    }

    return affected;
  }

  /**
   * Ordinary incoming messages:
   *   archive.record(msg)
   *
   * Trusted outgoing images:
   *   archive.record(msg, { sentImages: [...] })
   *
   * Never spread an incoming payload into the second argument.
   */
  record(msg, { sentImages = [] } = {}) {
    if (!this.enabled) return false;

    if (!msg || typeof msg !== 'object') {
      throw new TypeError('Message object required');
    }

    const session = identifier(msg.sessionKey, 'sessionKey');

    const messageId = optionalId(
      msg.messageId ?? msg.message_id ?? msg.serverId,
      'messageId',
    );

    if (!messageId) return false;

    const serverId = optionalId(
      msg.serverId ?? msg.server_id,
      'serverId',
    );

    const senderId = optionalId(
      msg.userId ?? msg.senderId ?? msg.sender_id,
      'senderId',
    );

    const self = msg.isSelf === true ||
      (
        msg.selfId != null &&
        senderId !== '' &&
        senderId === String(msg.selfId)
      );

    if (!Array.isArray(sentImages)) {
      throw new TypeError('sentImages must be an array');
    }

    if (sentImages.length && !self) {
      throw new Error('Local images require trusted self message');
    }

    const trusted = sentImages
      .slice(0, MAX_ATTACHMENTS)
      .map(trustedLocalImage);

    const incoming = archivePublicAttachments(msg.attachments);

    const result = this.#transaction(() => {
      const existing = this.#statement(`
        SELECT *
        FROM messages
        WHERE session_key = ?
          AND message_id = ?
      `).get(session, messageId);

      const effectiveServerId = serverId || existing?.server_id || '';

      if (
        existing?.recalled ||
        msg.recalled === true ||
        this.#hasRecall(session, messageId) ||
        this.#hasRecall(session, effectiveServerId)
      ) {
        this.#redact(session, [
          messageId,
          serverId,
          existing?.server_id,
        ]);

        return false;
      }

      if (
        existing?.sender_id &&
        senderId &&
        existing.sender_id !== senderId
      ) {
        throw new Error('Archive message sender conflict');
      }

      if (
        existing?.server_id &&
        serverId &&
        existing.server_id !== serverId
      ) {
        throw new Error('Archive message server ID conflict');
      }

      const rawTs = msg.timestamp ?? msg.time ?? msg.ts;

      const ts = archiveTimestamp(
        rawTs,
        existing?.ts ?? Date.now(),
      );

      if (ts < this.#cutoff()) return false;

      if (ts > Date.now() + 10 * 60_000) {
        throw new RangeError('Archive timestamp too far in future');
      }

      const previousAttachments = parseAttachments(
        existing?.attachments_json,
      );

      const previousLocal = previousAttachments.filter(
        a => a.archiveLocal === true,
      );

      let attachments;

      if (trusted.length) {
        attachments = [...trusted, ...incoming];
      } else if (previousLocal.length) {
        // A subsequent OneBot echo must not discard local media.
        attachments = [
          ...previousLocal,
          ...incoming.filter(a => a.type !== 'image'),
        ];
      } else if (incoming.length) {
        attachments = incoming;
      } else {
        attachments = previousAttachments;
      }

      let quotedId = optionalId(
        msg.quotedId ??
        msg.replyId ??
        msg.quoted_id ??
        existing?.quoted_id,
        'quotedId',
      );

      const sameQuote = Boolean(
        quotedId && quotedId === existing?.quoted_id,
      );

      let quotedText = str(
        msg.quotedText ??
        msg.quoted_text ??
        (sameQuote ? existing?.quoted_text : ''),
        MAX_QUOTE_TEXT,
      );

      let quotedSenderName = str(
        msg.quotedSenderName ??
        msg.quoted_sender_name ??
        (sameQuote ? existing?.quoted_sender_name : ''),
        256,
      );

      if (
        !quotedId ||
        quotedId === messageId ||
        this.#hasRecall(session, quotedId)
      ) {
        quotedId = '';
        quotedText = '';
        quotedSenderName = '';
      } else {
        // Prefer the canonical same-session quote when available.
        const original = this.#statement(`
          SELECT text, sender_name
          FROM messages
          WHERE session_key = ?
            AND message_id = ?
            AND recalled = 0
        `).get(session, quotedId);

        if (original) {
          quotedText = str(original.text, MAX_QUOTE_TEXT);
          quotedSenderName = str(original.sender_name, 256);
        }
      }

      const text = str(
        msg.text ?? existing?.text ?? '',
        MAX_TEXT,
      );

      const senderName = str(
        msg.nickname ??
        msg.senderName ??
        msg.sender_name ??
        existing?.sender_name ??
        senderId,
        256,
      );

      this.#statement(`
        INSERT INTO messages (
          session_key,
          message_id,
          server_id,
          local_id,
          sender_id,
          sender_name,
          is_self,
          ts,
          text,
          quoted_id,
          quoted_sender_name,
          quoted_text,
          attachments_json,
          recalled
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)

        ON CONFLICT(session_key, message_id)
        DO UPDATE SET
          server_id = excluded.server_id,
          local_id = coalesce(excluded.local_id, messages.local_id),
          sender_id = excluded.sender_id,
          sender_name = excluded.sender_name,
          is_self = excluded.is_self,
          ts = excluded.ts,
          text = excluded.text,
          quoted_id = excluded.quoted_id,
          quoted_sender_name = excluded.quoted_sender_name,
          quoted_text = excluded.quoted_text,
          attachments_json = excluded.attachments_json
        WHERE messages.recalled = 0
      `).run(
        session,
        messageId,
        effectiveServerId || null,
        Number.isSafeInteger(msg.localId) && msg.localId > 0 ? msg.localId : null,
        senderId || existing?.sender_id || '',
        senderName,
        self || existing?.is_self ? 1 : 0,
        ts,
        text,
        quotedId || null,
        quotedSenderName,
        quotedText,
        encodeAttachments(attachments),
      );

      if (++this.#writes >= this.#pruneEvery) {
        this.#prune();
        this.#writes = 0;
      }

      return true;
    });

    return result;
  }

  markRecalled(sessionKey, idOrServerId) {
    if (!this.enabled) return false;

    const session = identifier(sessionKey, 'sessionKey');
    const ref = identifier(idOrServerId, 'message reference');

    try {
      this.#transaction(() => {
        this.#redact(session, [ref]);
      });

      return true;
    } catch (error) {
      // No more quote retrieval after a failed recall transaction.
      this.#failed = true;

      this.#log?.('ERROR', 'Archive recall transaction failed');

      throw error;
    }
  }

  getByMessageId(sessionKey, messageId) {
    if (!this.enabled) return null;

    const session = identifier(sessionKey, 'sessionKey');
    const ref = identifier(messageId, 'messageId');

    if (this.#hasRecall(session, ref)) return null;

    const row = this.#statement(`
      SELECT *
      FROM messages
      WHERE session_key = ?
        AND message_id = ?
        AND recalled = 0
        AND ts >= ?
      LIMIT 1
    `).get(session, ref, this.#cutoff());

    return decodeRow(row);
  }

  getByServerId(sessionKey, serverId) {
    if (!this.enabled) return null;

    const session = identifier(sessionKey, 'sessionKey');
    const ref = identifier(serverId, 'serverId');

    if (this.#hasRecall(session, ref)) return null;

    const rows = this.#statement(`
      SELECT *
      FROM messages
      WHERE session_key = ?
        AND server_id = ?
        AND recalled = 0
        AND ts >= ?
      LIMIT 2
    `).all(session, ref, this.#cutoff());

    // Ambiguous transport identifiers must never select an arbitrary row.
    if (rows.length !== 1) return null;

    return decodeRow(rows[0]);
  }

  resolveSender(sessionKey, target) {
    const rows = this.#statement(`
      SELECT DISTINCT sender_id FROM messages
      WHERE session_key = ? AND recalled = 0 AND ts >= ? AND sender_id != ''
        AND (sender_id = ? OR sender_name = ?)
      ORDER BY sender_id = ? DESC LIMIT 2
    `).all(identifier(sessionKey, 'sessionKey'), this.#cutoff(), target, target, target);
    return rows.length === 1 || rows[0]?.sender_id === target ? rows[0].sender_id : null;
  }

  *summaryRows(sessionKey, { start = 0, end = Date.now() + 1, sender = '', count = 0, exclude = '' }) {
    if (!this.enabled) return;
    const rows = this.#statement(`
      SELECT * FROM messages
      WHERE session_key = ? AND recalled = 0 AND ts >= ? AND ts < ?
        AND message_id != ? AND (? = '' OR sender_id = ?)
        AND (trim(text) != '' OR attachments_json != '[]')
      ORDER BY ts DESC, id DESC LIMIT ?
    `).iterate(identifier(sessionKey, 'sessionKey'), Math.max(start, this.#cutoff()), end,
      String(exclude), sender, sender, count ? integer(count, 100, 1, 500) : -1);
    for (const row of rows) yield decodeRow(row);
  }

  getRecent(sessionKey, limit = 100) {
    if (!this.enabled) return [];

    const session = identifier(sessionKey, 'sessionKey');
    const n = integer(limit, 100, 0, 1000);

    if (!n) return [];

    return this.#statement(`
      SELECT *
      FROM messages
      WHERE session_key = ?
        AND recalled = 0
        AND ts >= ?
      ORDER BY ts DESC, id DESC
      LIMIT ?
    `)
      .all(session, this.#cutoff(), n)
      .reverse()
      .map(decodeRow);
  }

  getContextAround(sessionKey, ts, {
    before = 2,
    after = 2,
    excludeMessageId = null,
  } = {}) {
    if (!this.enabled) return [];

    const session = identifier(sessionKey, 'sessionKey');

    const timestamp = archiveTimestamp(ts, 0);

    if (!timestamp || timestamp < this.#cutoff()) return [];

    const leftCount = integer(before, 2, 0, 20);
    const rightCount = integer(after, 2, 0, 20);

    const exclude = optionalId(
      excludeMessageId,
      'excludeMessageId',
    );

    const anchor = exclude
      ? this.#statement(`
          SELECT id, ts
          FROM messages
          WHERE session_key = ?
            AND message_id = ?
            AND recalled = 0
        `).get(session, exclude)
      : null;

    if (exclude && this.#hasRecall(session, exclude)) {
      return [];
    }

    const anchorTs = anchor?.ts ?? timestamp;
    const anchorId = anchor?.id ?? 0;

    const cutoff = this.#cutoff();

    const left = this.#statement(`
      SELECT *
      FROM messages
      WHERE session_key = ?
        AND recalled = 0
        AND ts >= ?
        AND message_id <> ?
        AND (ts, id) < (?, ?)
      ORDER BY ts DESC, id DESC
      LIMIT ?
    `).all(
      session,
      cutoff,
      exclude,
      anchorTs,
      anchorId,
      leftCount,
    );

    const right = this.#statement(`
      SELECT *
      FROM messages
      WHERE session_key = ?
        AND recalled = 0
        AND ts >= ?
        AND message_id <> ?
        AND (ts, id) > (?, ?)
      ORDER BY ts ASC, id ASC
      LIMIT ?
    `).all(
      session,
      cutoff,
      exclude,
      anchorTs,
      anchorId,
      rightCount,
    );

    return [
      ...left.reverse().map(row => ({
        ...decodeRow(row),
        contextPosition: 'before',
      })),
      ...right.map(row => ({
        ...decodeRow(row),
        contextPosition: 'after',
      })),
    ];
  }

  search(sessionKey, query, limit = 8) {
    if (!this.enabled) return [];

    const session = identifier(sessionKey, 'sessionKey');
    const n = integer(limit, 8, 0, 50);

    if (!n) return [];

    const q = str(query, MAX_QUERY).trim();

    if (!q) return [];

    const cutoff = this.#cutoff();
    const candidates = Math.min(200, Math.max(32, n * 6));

    const needsSubstring =
      Array.from(q).length < 3 ||
      (
        this.#tokenizer === 'unicode61' &&
        /\p{Script=Han}/u.test(q)
      );

    if (needsSubstring) {
      return this.#statement(`
        SELECT *
        FROM messages
        WHERE session_key = ?
          AND recalled = 0
          AND ts >= ?
          AND (
            instr(lower(text), lower(?)) > 0 OR
            instr(lower(quoted_text), lower(?)) > 0
          )
        ORDER BY ts DESC, id DESC
        LIMIT ?
      `)
        .all(session, cutoff, q, q, n)
        .map(decodeRow);
    }

    // FTS5 literal phrase. No user-controlled operators or columns.
    const phrase = `"${q.replace(/"/gu, '""')}"`;

    const lexical = this.#statement(`
      SELECT m.*
      FROM messages_fts
      JOIN messages AS m ON m.id = messages_fts.rowid
      WHERE messages_fts MATCH ?
        AND m.session_key = ?
        AND m.recalled = 0
        AND m.ts >= ?
      ORDER BY bm25(messages_fts, 1.0, 0.35), m.id DESC
      LIMIT ?
    `).all(phrase, session, cutoff, candidates);

    const chronological = this.#statement(`
      SELECT m.*
      FROM messages_fts
      JOIN messages AS m ON m.id = messages_fts.rowid
      WHERE messages_fts MATCH ?
        AND m.session_key = ?
        AND m.recalled = 0
        AND m.ts >= ?
      ORDER BY m.ts DESC, m.id DESC
      LIMIT ?
    `).all(phrase, session, cutoff, candidates);

    const scores = new Map();

    function addRank(rows, weight) {
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];

        const entry = scores.get(row.id) ?? {
          row,
          score: 0,
        };

        entry.score += weight / (60 + i + 1);
        scores.set(row.id, entry);
      }
    }

    addRank(lexical, 1);
    addRank(chronological, 0.7);

    return [...scores.values()]
      .sort((a, b) =>
        b.score - a.score ||
        b.row.ts - a.row.ts ||
        b.row.id - a.row.id
      )
      .slice(0, n)
      .map(({ row, score }) => ({
        ...decodeRow(row),
        score,
      }));
  }

  close() {
    if (this.#closed) return;

    this.#closed = true;
    this.#statements.clear();

    if (!this.#db) return;

    try {
      this.#db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    } finally {
      this.#db.close();
      this.#db = null;
    }
  }
}
