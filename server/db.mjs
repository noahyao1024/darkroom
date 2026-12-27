// SQLite schema and the small data-access layer around it (design §7).
import { DatabaseSync } from 'node:sqlite';
import { newId, now } from './util.mjs';
import { postStatus } from './posts.mjs';

const MIGRATIONS = [
  `
  CREATE TABLE chats (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    preset TEXT NOT NULL DEFAULT 'novel',
    system_prompt TEXT NOT NULL DEFAULT '',
    zh_only INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE messages (
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    role TEXT NOT NULL,
    content TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'done',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX messages_chat ON messages(chat_id, created_at);
  CREATE TABLE assets (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    file TEXT NOT NULL,
    width INTEGER,
    height INTEGER,
    duration_s REAL,
    prompt TEXT NOT NULL DEFAULT '',
    params_json TEXT NOT NULL DEFAULT '{}',
    parent_asset_id TEXT,
    source_message_id TEXT,
    favorite INTEGER NOT NULL DEFAULT 0,
    cost_usd REAL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX assets_created ON assets(created_at DESC, id DESC);
  CREATE TABLE jobs (
    id TEXT PRIMARY KEY,
    lane TEXT NOT NULL,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    params_json TEXT NOT NULL DEFAULT '{}',
    progress_json TEXT NOT NULL DEFAULT '{}',
    asset_id TEXT,
    message_id TEXT,
    remote_id TEXT,
    quote_usd REAL,
    refunded INTEGER NOT NULL DEFAULT 0,
    error_code TEXT,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER
  );
  CREATE INDEX jobs_status ON jobs(lane, status, created_at);
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE image_timings (key TEXT NOT NULL, ms INTEGER NOT NULL, at INTEGER NOT NULL);
  `,
  // 发布 (design §13.4)
  `
  CREATE TABLE posts (
    id TEXT PRIMARY KEY,
    caption TEXT NOT NULL DEFAULT '',
    tags_json TEXT NOT NULL DEFAULT '[]',
    kind TEXT NOT NULL DEFAULT 'free',
    price_usd REAL,
    planned_at INTEGER,
    status TEXT NOT NULL DEFAULT 'draft',
    posted_at INTEGER,
    posted_url TEXT,
    steps_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX posts_status ON posts(status, planned_at);
  CREATE TABLE post_assets (
    post_id TEXT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
    asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    PRIMARY KEY (post_id, asset_id)
  );
  CREATE INDEX post_assets_asset ON post_assets(asset_id);
  `,
  // First run over the internet: pairing-code requests (design §14.4). No password is ever stored
  // here in the clear, and the browser's handle only as a SHA-256.
  `
  CREATE TABLE setup_requests (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    handle_hash TEXT NOT NULL UNIQUE,
    ip TEXT NOT NULL DEFAULT '',
    ua TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    confirmed_at INTEGER,
    claimed_at INTEGER
  );
  `,
];

// Every asset row carries how many posts use it, and how many of those are not posted yet.
const ASSET_COLS = `a.*,
  (SELECT COUNT(*) FROM post_assets pa WHERE pa.asset_id = a.id) AS post_count,
  (SELECT COUNT(*) FROM post_assets pa JOIN posts p ON p.id = pa.post_id WHERE pa.asset_id = a.id AND p.status != 'posted') AS unposted_count`;
const UNUSED = 'NOT EXISTS (SELECT 1 FROM post_assets pa WHERE pa.asset_id = a.id)';
const POST_COLS = `p.*,
  (SELECT COUNT(*) FROM post_assets pa WHERE pa.post_id = p.id) AS asset_count,
  (SELECT pa.asset_id FROM post_assets pa WHERE pa.post_id = p.id ORDER BY pa.position LIMIT 1) AS first_asset_id`;

export function openDb(file) {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
  const version = db.prepare('PRAGMA user_version').get().user_version;
  for (let v = version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    db.exec(MIGRATIONS[v]);
    db.exec(`PRAGMA user_version = ${v + 1}`);
    db.exec('COMMIT');
  }
  return new Store(db);
}

const parse = (s, fallback = {}) => { try { return JSON.parse(s); } catch { return fallback; } };

export class Store {
  constructor(db) {
    this.db = db;
    this.stmts = new Map();
  }
  q(sql) {
    let s = this.stmts.get(sql);
    if (!s) { s = this.db.prepare(sql); this.stmts.set(sql, s); }
    return s;
  }
  /** immediate: take the write lock up front, for check-then-write against another process (the setup CLI). */
  tx(fn, { immediate = false } = {}) {
    this.db.exec(immediate ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  close() { this.db.close(); }

  // settings: JSON values
  getSetting(key, fallback) {
    const row = this.q('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? parse(row.value, fallback) : fallback;
  }
  setSetting(key, value) {
    if (value === undefined) this.q('DELETE FROM settings WHERE key = ?').run(key);
    else this.q('INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
  }

  // chats and messages
  createChat({ title = '', preset = 'novel', system_prompt = '', zh_only = 1 } = {}) {
    const t = now();
    const chat = { id: newId(), title, preset, system_prompt, zh_only: zh_only ? 1 : 0, created_at: t, updated_at: t };
    this.q('INSERT INTO chats(id, title, preset, system_prompt, zh_only, created_at, updated_at) VALUES(?,?,?,?,?,?,?)')
      .run(chat.id, chat.title, chat.preset, chat.system_prompt, chat.zh_only, t, t);
    return chat;
  }
  getChat(id) { return this.q('SELECT * FROM chats WHERE id = ?').get(id); }
  listChats() { return this.q('SELECT * FROM chats ORDER BY updated_at DESC').all(); }
  updateChat(id, fields) {
    const allowed = ['title', 'preset', 'system_prompt', 'zh_only'];
    const keys = Object.keys(fields).filter((k) => allowed.includes(k));
    if (!keys.length) return this.getChat(id);
    const vals = keys.map((k) => (k === 'zh_only' ? (fields[k] ? 1 : 0) : String(fields[k])));
    this.q(`UPDATE chats SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...vals, now(), id);
    return this.getChat(id);
  }
  touchChat(id) { this.q('UPDATE chats SET updated_at = ? WHERE id = ?').run(now(), id); }
  deleteChat(id) { this.q('DELETE FROM chats WHERE id = ?').run(id); }
  deleteAllChats() { this.db.exec('DELETE FROM messages; DELETE FROM chats;'); }

  addMessage({ chat_id, role, content = '', status = 'done' }) {
    const m = { id: newId(), chat_id, role, content, status, created_at: now() };
    this.q('INSERT INTO messages(id, chat_id, role, content, status, created_at) VALUES(?,?,?,?,?,?)')
      .run(m.id, chat_id, role, content, status, m.created_at);
    return m;
  }
  getMessage(id) { return this.q('SELECT * FROM messages WHERE id = ?').get(id); }
  listMessages(chatId) { return this.q('SELECT * FROM messages WHERE chat_id = ? ORDER BY created_at, id').all(chatId); }
  updateMessage(id, fields) {
    const keys = Object.keys(fields).filter((k) => ['content', 'status'].includes(k));
    if (!keys.length) return;
    this.q(`UPDATE messages SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => fields[k]), id);
  }

  // assets
  createAsset(a) {
    const asset = {
      id: a.id || newId(), kind: a.kind, file: a.file, width: a.width ?? null, height: a.height ?? null,
      duration_s: a.duration_s ?? null, prompt: a.prompt || '', params_json: JSON.stringify(a.params || {}),
      parent_asset_id: a.parent_asset_id || null, source_message_id: a.source_message_id || null,
      favorite: 0, cost_usd: a.cost_usd ?? null, created_at: a.created_at || now(),
    };
    this.q(`INSERT INTO assets(id, kind, file, width, height, duration_s, prompt, params_json, parent_asset_id,
      source_message_id, favorite, cost_usd, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(asset.id, asset.kind, asset.file, asset.width, asset.height, asset.duration_s, asset.prompt, asset.params_json,
        asset.parent_asset_id, asset.source_message_id, asset.favorite, asset.cost_usd, asset.created_at);
    return this.getAsset(asset.id);
  }
  getAsset(id) {
    const row = this.q(`SELECT ${ASSET_COLS} FROM assets a WHERE a.id = ?`).get(id);
    return row ? assetOut(row) : null;
  }
  listAssets({ kind, favorite, unused, before, limit = 60 } = {}) {
    const where = [];
    const args = [];
    if (kind === 'image' || kind === 'video') { where.push('a.kind = ?'); args.push(kind); }
    if (favorite) where.push('a.favorite = 1');
    if (unused) where.push(UNUSED);
    if (before) {
      const [t, id] = String(before).split('_');
      where.push('(a.created_at < ? OR (a.created_at = ? AND a.id < ?))');
      args.push(Number(t), Number(t), id || '');
    }
    const sql = `SELECT ${ASSET_COLS} FROM assets a ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY a.created_at DESC, a.id DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...args, Math.min(Number(limit) || 60, 200));
    return rows.map(assetOut);
  }
  assetCounts() {
    return this.q(`SELECT COUNT(*) AS all_count, SUM(a.kind = 'image') AS image, SUM(a.kind = 'video') AS video,
      SUM(a.favorite) AS favorite, SUM(${UNUSED}) AS unused FROM assets a`).get();
  }
  updateAsset(id, fields) {
    if ('favorite' in fields) this.q('UPDATE assets SET favorite = ? WHERE id = ?').run(fields.favorite ? 1 : 0, id);
    return this.getAsset(id);
  }
  /** Deletes the asset and takes it out of every post that used it; returns those post ids. */
  deleteAsset(id) {
    return this.tx(() => {
      const posts = this.q('SELECT post_id FROM post_assets WHERE asset_id = ?').all(id).map((r) => r.post_id);
      this.q('DELETE FROM post_assets WHERE asset_id = ?').run(id);
      this.q('DELETE FROM assets WHERE id = ?').run(id);
      for (const p of posts) { this.renumberPost(p); this.refreshPostStatus(p); }
      return posts;
    });
  }
  allAssetIds() { return this.q('SELECT id FROM assets').all().map((r) => r.id); }

  // jobs
  createJob({ lane, kind, params = {}, message_id = null, asset_id = null, quote_usd = null, status = 'queued' }) {
    const job = { id: newId(), lane, kind, status, created_at: now() };
    this.q(`INSERT INTO jobs(id, lane, kind, status, params_json, progress_json, message_id, asset_id, quote_usd, created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run(job.id, lane, kind, status, JSON.stringify(params), '{}', message_id, asset_id, quote_usd, job.created_at);
    return this.getJob(job.id);
  }
  getJob(id) {
    const row = this.q('SELECT * FROM jobs WHERE id = ?').get(id);
    return row ? jobOut(row) : null;
  }
  updateJob(id, fields) {
    const cols = ['status', 'asset_id', 'message_id', 'remote_id', 'quote_usd', 'refunded', 'error_code', 'started_at', 'finished_at'];
    const sets = [];
    const vals = [];
    for (const k of cols) if (k in fields) { sets.push(`${k} = ?`); vals.push(fields[k] ?? null); }
    if ('progress' in fields) { sets.push('progress_json = ?'); vals.push(JSON.stringify(fields.progress || {})); }
    if ('params' in fields) { sets.push('params_json = ?'); vals.push(JSON.stringify(fields.params || {})); }
    if (sets.length) this.db.prepare(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
    return this.getJob(id);
  }
  /** Is this clip already some job's? */
  hasRemote(remoteId) { return !!this.q('SELECT 1 AS x FROM jobs WHERE remote_id = ? LIMIT 1').get(remoteId); }
  jobsByStatus(lane, statuses) {
    const marks = statuses.map(() => '?').join(',');
    return this.db.prepare(`SELECT * FROM jobs WHERE lane = ? AND status IN (${marks}) ORDER BY created_at, id`).all(lane, ...statuses).map(jobOut);
  }
  activeJobs() {
    return this.q(`SELECT * FROM jobs WHERE status IN ('queued', 'running') ORDER BY created_at, id`).all().map(jobOut);
  }
  recentJobs(limit = 20) {
    return this.q(`SELECT * FROM jobs WHERE status IN ('done', 'failed', 'cancelled') ORDER BY finished_at DESC, id DESC LIMIT ?`).all(limit).map(jobOut);
  }
  jobForMessage(messageId) {
    return this.q(`SELECT * FROM jobs WHERE message_id = ? ORDER BY created_at DESC LIMIT 1`).get(messageId);
  }
  monthSpend(since) {
    // Local estimate (design §5.3): quotes of submitted, non-refunded videos.
    const r = this.q(`SELECT COALESCE(SUM(quote_usd), 0) AS s FROM jobs WHERE kind = 'video' AND remote_id IS NOT NULL
      AND refunded = 0 AND created_at >= ?`).get(since);
    return Math.round(r.s * 100) / 100;
  }

  // posts (design §13.4)
  createPost({ asset_ids = [], ...fields } = {}) {
    const t = now();
    const id = newId();
    this.tx(() => {
      this.q('INSERT INTO posts(id, created_at, updated_at) VALUES(?,?,?)').run(id, t, t);
      this.writePost(id, fields);
      this.setPostAssets(id, asset_ids);
      this.refreshPostStatus(id);
    });
    return this.getPost(id);
  }
  getPost(id) {
    const row = this.q(`SELECT ${POST_COLS} FROM posts p WHERE p.id = ?`).get(id);
    return row ? postOut(row) : null;
  }
  /** Unposted posts, plus the latest `postedLimit` posted ones; optional status and [from, to) on planned_at. */
  listPosts({ status, from, to, postedLimit = 100 } = {}) {
    const where = [];
    const args = [];
    if (status) { where.push('p.status = ?'); args.push(status); }
    if (from !== undefined) { where.push('p.planned_at >= ? AND p.planned_at < ?'); args.push(from, to); }
    const w = where.length ? `AND ${where.join(' AND ')}` : '';
    const open = this.db.prepare(`SELECT ${POST_COLS} FROM posts p WHERE p.status != 'posted' ${w}`).all(...args);
    const posted = this.db.prepare(`SELECT ${POST_COLS} FROM posts p WHERE p.status = 'posted' ${w} ORDER BY p.posted_at DESC, p.id DESC LIMIT ?`).all(...args, postedLimit);
    return [...open, ...posted].map(postOut);
  }
  updatePost(id, fields) {
    this.tx(() => {
      this.writePost(id, fields);
      if (Array.isArray(fields.asset_ids)) this.setPostAssets(id, fields.asset_ids);
      this.q('UPDATE posts SET updated_at = ? WHERE id = ?').run(now(), id);
      this.refreshPostStatus(id);
    });
    return this.getPost(id);
  }
  writePost(id, fields) {
    const cols = { caption: 'caption', kind: 'kind', price_usd: 'price_usd', planned_at: 'planned_at', status: 'status', posted_at: 'posted_at', posted_url: 'posted_url' };
    const sets = [];
    const vals = [];
    for (const [k, col] of Object.entries(cols)) if (k in fields) { sets.push(`${col} = ?`); vals.push(fields[k] ?? null); }
    if ('tags' in fields) { sets.push('tags_json = ?'); vals.push(JSON.stringify(fields.tags || [])); }
    if ('steps' in fields) { sets.push('steps_json = ?'); vals.push(JSON.stringify(fields.steps || {})); }
    if (sets.length) this.db.prepare(`UPDATE posts SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  }
  setPostAssets(id, assetIds) {
    this.q('DELETE FROM post_assets WHERE post_id = ?').run(id);
    assetIds.forEach((a, i) => this.q('INSERT INTO post_assets(post_id, asset_id, position) VALUES(?,?,?)').run(id, a, i));
  }
  renumberPost(id) {
    this.postAssetIds(id).forEach((a, i) => this.q('UPDATE post_assets SET position = ? WHERE post_id = ? AND asset_id = ?').run(i, id, a));
  }
  postAssetIds(id) { return this.q('SELECT asset_id FROM post_assets WHERE post_id = ? ORDER BY position').all(id).map((r) => r.asset_id); }
  postAssets(id) { return this.postAssetIds(id).map((a) => this.getAsset(a)).filter(Boolean); }
  refreshPostStatus(id) {
    const p = this.q('SELECT status, caption, planned_at FROM posts WHERE id = ?').get(id);
    if (!p) return;
    const status = postStatus(p, this.postAssetIds(id).length);
    if (status !== p.status) this.q('UPDATE posts SET status = ? WHERE id = ?').run(status, id);
  }
  deletePost(id) { this.q('DELETE FROM posts WHERE id = ?').run(id); }
  postsForAsset(assetId) {
    return this.q(`SELECT p.id, p.caption, p.status, p.planned_at, p.posted_at FROM post_assets pa JOIN posts p ON p.id = pa.post_id
      WHERE pa.asset_id = ? ORDER BY p.created_at DESC`).all(assetId);
  }
  postCounts(t = now()) {
    const r = this.q(`SELECT SUM(status = 'scheduled') AS scheduled, SUM(status = 'draft') AS drafts,
      SUM(status = 'scheduled' AND planned_at <= ?) AS due FROM posts`).get(t);
    return { scheduled: r.scheduled || 0, drafts: r.drafts || 0, due: r.due || 0 };
  }
  /** The next time a scheduled post becomes due, after `t`. */
  nextDueAfter(t = now()) {
    return this.q(`SELECT MIN(planned_at) AS at FROM posts WHERE status = 'scheduled' AND planned_at > ?`).get(t).at ?? null;
  }

  // pairing-code setup requests (design §14.4)
  addSetupRequest(r) {
    this.q(`INSERT INTO setup_requests(id, code, password_hash, handle_hash, ip, ua, created_at, expires_at)
      VALUES(?,?,?,?,?,?,?,?)`).run(newId(), r.code, r.password_hash, r.handle_hash, r.ip, r.ua, r.created_at, r.expires_at);
  }
  /** Not confirmed and not expired, oldest first. */
  pendingSetupRequests(t = now()) {
    return this.q('SELECT * FROM setup_requests WHERE confirmed_at IS NULL AND expires_at > ? ORDER BY created_at').all(t);
  }
  setupRequestsFrom(ip, since) {
    return this.q('SELECT COUNT(*) AS n FROM setup_requests WHERE ip = ? AND created_at > ?').get(ip, since).n;
  }
  setupRequestByHandle(handleHash) {
    return this.q('SELECT * FROM setup_requests WHERE handle_hash = ?').get(handleHash) || null;
  }
  updateSetupRequest(id, fields) {
    for (const k of ['confirmed_at', 'claimed_at', 'password_hash']) if (k in fields) this.q(`UPDATE setup_requests SET ${k} = ? WHERE id = ?`).run(fields[k], id);
  }
  /** Confirmed since `since` and not yet claimed by its browser. */
  claimableSetupRequests(since) {
    return this.q('SELECT COUNT(*) AS n FROM setup_requests WHERE confirmed_at >= ? AND claimed_at IS NULL').get(since).n;
  }
  /** Drop requests nobody confirmed: all of them, or only those created before `before`. Returns how many. */
  deleteUnconfirmedSetup({ before = Number.MAX_SAFE_INTEGER } = {}) {
    return Number(this.q('DELETE FROM setup_requests WHERE confirmed_at IS NULL AND created_at < ?').run(before).changes);
  }
  deleteAllSetup() { this.q('DELETE FROM setup_requests').run(); }

  // image timing history for estimates (design §5.2)
  addImageTiming(key, ms) { this.q('INSERT INTO image_timings(key, ms, at) VALUES(?,?,?)').run(key, ms, now()); }
  recentImageTimings(key, n = 5) {
    return this.q('SELECT ms FROM image_timings WHERE key = ? ORDER BY at DESC, rowid DESC LIMIT ?').all(key, n).map((r) => r.ms);
  }
}

function assetOut(row) {
  const { params_json, ...rest } = row;
  return { ...rest, favorite: !!row.favorite, params: parse(params_json) };
}

function postOut(row) {
  const { tags_json, steps_json, ...rest } = row;
  return { ...rest, tags: parse(tags_json, []), steps: parse(steps_json) };
}

function jobOut(row) {
  const { params_json, progress_json, ...rest } = row;
  return { ...rest, refunded: !!row.refunded, params: parse(params_json), progress: parse(progress_json) };
}
