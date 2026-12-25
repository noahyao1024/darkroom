// /api routes (design §10). Each handler gets (ctx) and returns a JSON-able value or throws HttpError.
import fs from 'node:fs';
import path from 'node:path';
import { checkPrompt, checkCaption } from './guard.mjs';
import { POST_KINDS, MAX_POST_ASSETS, normalizeTags, exportText, postedUrl, dayRange, captionTitle } from './posts.mjs';
import { SIZES, STEPS, estimateImageMs } from './image.mjs';
import { contextWindow } from './text.mjs';
import { thumbPath } from './media.mjs';
import { HttpError, monthStart } from './util.mjs';
import { log } from './log.mjs';
import { PUBLIC_PASSWORD_MIN } from './auth.mjs';
import { publicInfo } from './video/provider.mjs';
import * as setup from './setup.mjs';
import crypto from 'node:crypto';

const routes = [];
const route = (method, pattern, handler, opts = {}) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler, opts });
};

export function matchRoute(method, pathname) {
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = r.re.exec(pathname);
    if (m) return { handler: r.handler, opts: r.opts, params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])) };
  }
  return null;
}

const PASSWORD_MIN = 6;
const need = (cond, code, message, status = 400) => { if (!cond) throw new HttpError(status, code, message); };
const localOnly = (ctx) => need(ctx.local, 'local_only', '只能在这台 Mac 上操作。', 403);
const guard = (text, check = checkPrompt) => {
  const hit = check(text);
  if (hit) throw new HttpError(422, 'guard', hit.message, { term: hit.term });
};
const AUTH_MESSAGES = {
  wrong_password: '口令不对。',
  no_password: '还没有设口令。',
  current_password_required: '先输入当前口令。',
  password_too_short: `这个口令不到 ${PUBLIC_PASSWORD_MIN} 位，不能从外网登录。在服务器本机改一个更长的口令。`,
};
const authError = (r) => new HttpError(r.status, r.code,
  r.code === 'too_many_attempts' ? `错误次数太多，${r.retry_after || 60} 秒后再试。` : AUTH_MESSAGES[r.code], { retry_after: r.retry_after });

/**
 * Who may change the password or the key. Outside public mode: this Mac only. In public mode:
 * anyone signed in, local or remote, who types the current password again (design §14.2 row 6).
 * Cloudflare Access mode: an owner who signed in with Google in the last ten minutes; never a
 * service token. A stolen Access cookie goes stale before it can swap the key (design §14.8).
 */
function mayChangeSecrets(app, ctx, body) {
  if (app.auth.accessMode) {
    need(ctx.access?.identity?.kind === 'user', 'owner_only', '只有用 Google 登录的主人才能改 key。', 403);
    need(app.auth.freshSignIn(ctx.access), 'reauth_required', '改 key 前要重新用 Google 验证：上一次验证已经超过 10 分钟。', 403);
    return;
  }
  if (!app.auth.publicMode) return localOnly(ctx);
  if (!app.auth.passwordSet()) return;
  const r = app.auth.confirmPassword(ctx.req, body.current_password);
  if (!r.ok) throw authError(r);
}

// ── state ───────────────────────────────────────────────────────────────
route('GET', '/api/state', ({ app }) => app.getState());

// ── chats ───────────────────────────────────────────────────────────────
route('GET', '/api/chats', ({ app }) => ({ chats: app.store.listChats() }));

route('POST', '/api/chats', ({ app, body }) => {
  const preset = ['novel', 'roleplay', 'custom'].includes(body.preset) ? body.preset : 'novel';
  return { chat: app.store.createChat({ preset, system_prompt: String(body.system_prompt || ''), zh_only: body.zh_only ?? 1 }) };
});

function chatView(app, chat) {
  const messages = app.store.listMessages(chat.id);
  const { forgottenBefore } = contextWindow(messages, null);
  const active = app.store.activeJobs().filter((j) => j.kind === 'chat' && messages.some((m) => m.id === j.message_id));
  return { chat, messages, forgotten_before: forgottenBefore, jobs: active.map(app.publicJob) };
}

route('GET', '/api/chats/:id', ({ app, params }) => {
  const chat = app.store.getChat(params.id);
  need(chat, 'not_found', '会话不存在。', 404);
  return chatView(app, chat);
});

route('PATCH', '/api/chats/:id', ({ app, params, body }) => {
  need(app.store.getChat(params.id), 'not_found', '会话不存在。', 404);
  const fields = {};
  if (typeof body.title === 'string') fields.title = body.title.trim().slice(0, 60);
  if (['novel', 'roleplay', 'custom'].includes(body.preset)) fields.preset = body.preset;
  if (typeof body.system_prompt === 'string') fields.system_prompt = body.system_prompt.slice(0, 8000);
  if ('zh_only' in body) fields.zh_only = !!body.zh_only;
  return { chat: app.store.updateChat(params.id, fields) };
});

function cancelChatJobs(app, chatId) {
  const ids = new Set(app.store.listMessages(chatId).map((m) => m.id));
  for (const j of app.store.activeJobs()) if (j.kind === 'chat' && ids.has(j.message_id)) app.queues.cancel(j.id);
}

route('DELETE', '/api/chats/:id', ({ app, params }) => {
  need(app.store.getChat(params.id), 'not_found', '会话不存在。', 404);
  cancelChatJobs(app, params.id);
  app.store.deleteChat(params.id);
  return { ok: true };
});

route('DELETE', '/api/chats', ({ app, body }) => {
  need(body.confirm === true, 'confirm_required');
  for (const c of app.store.listChats()) cancelChatJobs(app, c.id);
  app.store.deleteAllChats();
  return { ok: true };
});

route('POST', '/api/chats/:id/messages', ({ app, params, body }) => {
  const { store, queues } = app;
  const chat = store.getChat(params.id);
  need(chat, 'not_found', '会话不存在。', 404);
  const messages = store.listMessages(chat.id);
  const busy = store.activeJobs().some((j) => j.kind === 'chat' && messages.some((m) => m.id === j.message_id));
  need(!busy, 'busy', '这个会话还有一条回复没完成。', 409);
  const created = [];
  let target;
  if (body.regenerate) {
    target = messages.find((m) => m.id === body.regenerate && m.role === 'assistant');
    need(target, 'not_found', '找不到这条回复。', 404);
    store.updateMessage(target.id, { content: '', status: 'queued' });
    target = store.getMessage(target.id);
  } else {
    const content = String(body.content || '').trim();
    need(content, 'empty', '消息是空的。');
    need(content.length <= 20000, 'too_long', '消息太长了。');
    created.push(store.addMessage({ chat_id: chat.id, role: 'user', content }));
    if (!chat.title) store.updateChat(chat.id, { title: content.replace(/\s+/g, ' ').slice(0, 16) });
    target = store.addMessage({ chat_id: chat.id, role: 'assistant', status: 'queued' });
  }
  created.push(target);
  store.touchChat(chat.id);
  const job = queues.enqueue({ lane: 'local', kind: 'chat', message_id: target.id, params: { chat_id: chat.id } });
  return { job: app.publicJob(job), messages: created, chat: store.getChat(chat.id) };
});

// ── prompt writer ───────────────────────────────────────────────────────
route('POST', '/api/drafts', ({ app, body }) => {
  if (body.kind === 'caption') return captionDraft(app, body);
  const kind = body.kind === 'motion' ? 'motion' : 'image';
  const text = String(body.text || '').trim().slice(0, 4000);
  let asset_id = null;
  if (kind === 'image') {
    need(text, 'empty', '先写几句想要的画面。');
    guard(text);
  } else {
    if (body.asset_id) {
      const a = app.store.getAsset(body.asset_id);
      need(a && a.kind === 'image', 'not_found', '找不到这张图片。', 404);
      asset_id = a.id;
    }
    if (text) guard(text);
  }
  const job = app.queues.enqueue({ lane: 'local', kind: 'draft', params: { kind, text, asset_id } });
  return { job: app.publicJob(job) };
});

// 文案写手 (design §13.2): one local call per post; the result is saved into the post.
function captionDraft(app, body) {
  const post = app.store.getPost(String(body.post_id || ''));
  need(post, 'not_found', '这条帖子已经删除了。', 404);
  need(post.asset_count || post.caption.trim(), 'empty', '先添加素材，文案写手要看着素材写。');
  const busy = app.store.activeJobs().some((j) => j.kind === 'draft' && j.params?.kind === 'caption' && j.params.post_id === post.id);
  need(!busy, 'busy', '文案写手还在写这一条。', 409);
  const job = app.queues.enqueue({ lane: 'local', kind: 'draft', params: { kind: 'caption', post_id: post.id } });
  return { job: app.publicJob(job) };
}

// ── images ──────────────────────────────────────────────────────────────
route('POST', '/api/images', ({ app, body }) => {
  const prompt = String(body.prompt || '').trim();
  need(prompt, 'empty', '先写画面描述。');
  need(prompt.length <= 4000, 'too_long', '画面描述太长了。');
  guard(prompt);
  const size = SIZES.find((s) => s.width === Number(body.width) && s.height === Number(body.height));
  need(size, 'bad_size', '不支持这个尺寸。');
  const steps = Number(body.steps ?? STEPS.default);
  need(Number.isInteger(steps) && steps >= STEPS.min && steps <= STEPS.max, 'bad_steps', '步数要在 4 到 12 之间。');
  const count = Number(body.count ?? 1);
  need(Number.isInteger(count) && count >= 1 && count <= 4, 'bad_count', '张数要在 1 到 4 之间。');
  const fixed = body.seed !== undefined && body.seed !== null && body.seed !== '';
  if (fixed) need(Number.isInteger(Number(body.seed)) && Number(body.seed) >= 0, 'bad_seed', '种子要是非负整数。');
  let source_message_id = null;
  if (body.source_message_id && app.store.getMessage(body.source_message_id)) source_message_id = body.source_message_id;
  const est = estimateImageMs(app.store, size.width, size.height, steps);
  const jobs = [];
  for (let i = 0; i < count; i++) {
    const seed = fixed ? Number(body.seed) + i : crypto.randomInt(0, 2 ** 31);
    jobs.push(app.queues.enqueue({
      lane: 'local', kind: 'image',
      params: { prompt, width: size.width, height: size.height, steps, seed, source_message_id, est_ms: est, index: i + 1, count },
    }));
  }
  return { jobs: jobs.map(app.publicJob) };
});

route('GET', '/api/images/estimate', ({ app, query }) => {
  const w = Number(query.get('width')); const h = Number(query.get('height')); const steps = Number(query.get('steps') || 9);
  return { ms: estimateImageMs(app.store, w, h, steps) };
});

// ── video ───────────────────────────────────────────────────────────────
async function catalog(app, force) {
  try { return await app.provider.listModels({ force }); } catch { throw new HttpError(502, 'catalog_unavailable', `暂时拿不到 ${app.provider.info.name} 的模型目录。`); }
}

route('GET', '/api/video/models', async ({ app, query }) => {
  const c = await catalog(app, query.get('force') === '1');
  const s = app.settings();
  // `provider`: whose models these are. A page that still holds another provider's list drops it (design §5.4).
  return { provider: app.provider.id, fetched_at: c.fetched_at, models: c.models, defaults: { i2v: s.video_model, t2v: s.video_model_t2v, duration: s.video_duration, resolution: s.video_resolution } };
});

route('POST', '/api/video/quote', async ({ app, body }) => {
  need(typeof body.model === 'string' && typeof body.duration === 'string', 'bad_request');
  try {
    return { quote: await app.provider.quote({ model: body.model, duration: body.duration, resolution: body.resolution || undefined, audio: typeof body.audio === 'boolean' ? body.audio : undefined }) };
  } catch (e) {
    throw new HttpError(502, 'quote_unavailable', '暂时拿不到报价。');
  }
});

route('POST', '/api/videos', async ({ app, body }) => {
  // The page says which service it showed the price and the notice for. One left open across a switch
  // (or older than the choice, which never says) does not get to submit under the other's words (design §5.4).
  const said = body.provider;
  if (said !== undefined ? said !== app.provider.id : app.provider.id !== 'venice') {
    throw new HttpError(409, 'provider_changed', `视频服务现在是 ${app.provider.info.name}，这个页面还是之前的。刷新页面后再生成。`);
  }
  need(app.videoKey().set, 'no_key', `还没有填 ${app.provider.info.name} 的 API key。`);
  const prompt = String(body.prompt || '').trim();
  need(prompt, 'empty', '先写动作描述。');
  guard(prompt);
  const { models } = await catalog(app, false);
  const model = models.find((m) => m.id === body.model);
  need(model, 'bad_model', '这个模型不在可选列表里。');
  let frame = null;
  if (model.model_type === 'image-to-video') {
    frame = body.asset_id ? app.store.getAsset(body.asset_id) : null;
    // Only pictures this app made can be a first frame (design §6.3).
    need(frame && frame.kind === 'image' && fs.existsSync(frame.file), 'frame_required', '先从图库选一张首帧。');
    if (model.min_short_side) {
      need(Math.min(frame.width, frame.height) >= model.min_short_side, 'frame_too_small',
        `这个模型要求首帧短边至少 ${model.min_short_side} 像素，换一张或换个模型。`);
    }
  } else {
    need(!body.asset_id, 'bad_model', '文生视频模型不接受首帧。');
  }
  need(model.durations.includes(body.duration), 'bad_duration', '这个模型不支持这个时长。');
  if (model.resolutions.length) need(model.resolutions.includes(body.resolution), 'bad_resolution', '这个模型不支持这个清晰度。');
  if (model.prompt_character_limit) need(prompt.length <= model.prompt_character_limit, 'too_long', `动作描述不能超过 ${model.prompt_character_limit} 个字符。`);
  let aspect_ratio;
  if (model.model_type === 'text-to-video' && model.aspect_ratios.length) {
    aspect_ratio = model.aspect_ratios.includes(body.aspect_ratio) ? body.aspect_ratio : (model.aspect_ratios.includes('9:16') ? '9:16' : model.aspect_ratios[0]);
  }
  const audio = model.audio_configurable ? !!body.audio : undefined;
  let quote;
  try {
    quote = await app.provider.quote({ model: model.id, duration: body.duration, resolution: model.resolutions.length ? body.resolution : undefined, audio });
  } catch { throw new HttpError(502, 'quote_unavailable', '暂时拿不到报价，没有提交。'); }
  const s = app.settings();
  const spent = app.store.monthSpend(monthStart());
  if (spent + quote > Number(s.budget_usd) && body.over_budget_ok !== true) {
    throw new HttpError(409, 'over_budget', `这次生成后本月会超出预算（$${Number(s.budget_usd).toFixed(2)}）。仍要生成？`, { spent, budget: Number(s.budget_usd), quote });
  }
  const job = app.queues.enqueue({
    lane: 'cloud', kind: 'video', quote_usd: quote,
    params: {
      // Which service it goes to stays with the job: it is polled there whatever is active later (design §5.4).
      provider: app.provider.id,
      model: model.id, model_name: model.name, privacy: model.privacy, model_type: model.model_type, model_snapshot: model,
      prompt, duration: body.duration, resolution: model.resolutions.length ? body.resolution : null, audio, aspect_ratio,
      asset_id: frame?.id || null,
    },
  });
  return { job: app.publicJob(job) };
});

// ── jobs ────────────────────────────────────────────────────────────────
route('GET', '/api/jobs', ({ app }) => ({ active: app.store.activeJobs().map(app.publicJob), recent: app.store.recentJobs(20).map(app.publicJob) }));

route('DELETE', '/api/jobs/:id', ({ app, params }) => {
  const r = app.queues.cancel(params.id);
  if (r.error === 'not_found') throw new HttpError(404, 'not_found');
  if (r.error === 'paid') {
    // Venice has taken the money by now; a provider that charges on completion has not, but has no cancel either.
    const later = app.providers.of(app.store.getJob(params.id)?.params?.provider)?.info.charge === 'on_completion';
    throw new HttpError(409, 'paid', later ? '云端任务已经提交，不能取消。' : '云端任务已经付费，不能取消。');
  }
  if (r.error) throw new HttpError(409, r.error);
  return { job: app.publicJob(r.job) };
});

route('POST', '/api/jobs/:id/retry', ({ app, params }) => {
  const r = app.queues.retry(params.id);
  if (r.error === 'not_found') throw new HttpError(404, 'not_found');
  if (r.error) throw new HttpError(409, r.error);
  return { job: app.publicJob(r.job) };
});

// ── library ─────────────────────────────────────────────────────────────
route('GET', '/api/assets', ({ app, query }) => {
  const limit = Math.min(Number(query.get('limit') || 60), 200);
  const items = app.store.listAssets({ kind: query.get('kind'), favorite: query.get('favorite') === '1', unused: query.get('unused') === '1', before: query.get('before'), limit });
  const last = items.at(-1);
  const c = app.store.assetCounts();
  return {
    items: items.map(app.publicAsset),
    next: items.length === limit && last ? `${last.created_at}_${last.id}` : null,
    counts: { all: c.all_count || 0, image: c.image || 0, video: c.video || 0, favorite: c.favorite || 0, unused: c.unused || 0 },
  };
});

/** 文字 → 图片 → 视频; a deleted link shows as { deleted: true }. */
function sourceChain(app, asset) {
  const { store } = app;
  const chain = [];
  let cur = asset;
  let top = asset;
  while (cur) {
    chain.unshift({ level: cur.kind, asset: app.publicAsset(cur) });
    top = cur;
    if (!cur.parent_asset_id) break;
    const parent = store.getAsset(cur.parent_asset_id);
    if (!parent) { chain.unshift({ level: 'image', deleted: true }); top = null; break; }
    cur = parent;
  }
  if (top?.source_message_id) {
    const msg = store.getMessage(top.source_message_id);
    const chat = msg ? store.getChat(msg.chat_id) : null;
    if (msg && chat) {
      const n = store.listMessages(chat.id).filter((m) => m.role === 'assistant').findIndex((m) => m.id === msg.id) + 1;
      chain.unshift({ level: 'text', chat_id: chat.id, chat_title: chat.title || '新会话', message_id: msg.id, index: n });
    } else chain.unshift({ level: 'text', deleted: true });
  }
  return chain;
}

route('GET', '/api/assets/:id', ({ app, params }) => {
  const a = app.store.getAsset(params.id);
  need(a, 'not_found', '这一项已经删除了。', 404);
  // 「用在」(design §13.3)
  const posts = app.store.postsForAsset(a.id).map((p) => ({ id: p.id, title: captionTitle(p.caption), status: p.status, planned_at: p.planned_at, posted_at: p.posted_at }));
  return { asset: app.publicAsset(a), chain: sourceChain(app, a), posts };
});

route('PATCH', '/api/assets/:id', ({ app, params, body }) => {
  need(app.store.getAsset(params.id), 'not_found', '这一项已经删除了。', 404);
  const a = app.store.updateAsset(params.id, { favorite: !!body.favorite });
  return { asset: app.publicAsset(a) };
});

/** Delete the files and the row. Returns the posts it was taken out of, or null if it was already gone. */
function removeAsset(app, id) {
  const a = app.store.getAsset(id);
  if (!a) return null;
  fs.rmSync(a.file, { force: true });
  fs.rmSync(thumbPath(app.cfg.dataDir, a.id), { force: true });
  // Children keep parent_asset_id (their chain shows "已删除"); posts drop it (design §13.2).
  return app.store.deleteAsset(id);
}

route('DELETE', '/api/assets/:id', ({ app, params, emitAsset }) => {
  const posts = removeAsset(app, params.id);
  need(posts, 'not_found', '这一项已经删除了。', 404);
  emitAsset({ deleted: params.id });
  app.postsChanged(posts);
  return { ok: true, posts };
});

route('DELETE', '/api/assets', ({ app, body, emitAsset }) => {
  need(body.confirm === true, 'confirm_required');
  const ids = Array.isArray(body.ids) ? body.ids : app.store.allAssetIds();
  let n = 0;
  const posts = [];
  for (const id of ids) {
    const p = removeAsset(app, String(id));
    if (p) { n++; posts.push(...p); emitAsset({ deleted: String(id) }); }
  }
  app.postsChanged(posts);
  log('assets_deleted', { count: n });
  return { deleted: n };
});

// ── posts (design §13) ──────────────────────────────────────────────────
const postOr404 = (app, id) => {
  const p = app.store.getPost(id);
  need(p, 'not_found', '这条帖子已经删除了。', 404);
  return p;
};

function assetIdsFrom(app, list) {
  need(Array.isArray(list), 'bad_assets', '素材列表不对。');
  const ids = [...new Set(list.map(String))];
  need(ids.length <= MAX_POST_ASSETS, 'too_many_assets', `一条帖子最多 ${MAX_POST_ASSETS} 个素材。`);
  for (const id of ids) need(app.store.getAsset(id), 'asset_missing', '有素材已经删除了。', 404);
  return ids;
}

const price = (v) => {
  if (v === null || v === '') return null;
  const n = Number(v);
  need(Number.isFinite(n) && n > 0 && n <= 1000, 'bad_price', '价格要在 0 到 1000 美元之间。');
  return Math.round(n * 100) / 100;
};

function tagsFrom(input) {
  const { tags, bad } = normalizeTags(input);
  need(!bad, 'bad_tag', `标签「${bad}」里只能有文字、数字和下划线，最长 40 个字。`);
  guard(tags.join(' '), checkCaption);
  return tags;
}

/** What a create or PATCH may change, validated. Captions and tags pass the guard (design §13.2). */
function postFields(app, body, post = null) {
  const f = {};
  if ('caption' in body) {
    const caption = String(body.caption ?? '');
    need(caption.length <= 5000, 'too_long', '文案太长了。');
    guard(caption, checkCaption);
    f.caption = caption;
  }
  if ('tags' in body) f.tags = tagsFrom(body.tags);
  if ('price_usd' in body) f.price_usd = price(body.price_usd);
  if ('kind' in body) {
    need(POST_KINDS.includes(body.kind), 'bad_kind', '类型只能是免费帖、付费帖或群发消息。');
    f.kind = body.kind;
    const current = 'price_usd' in f ? f.price_usd : post?.price_usd ?? null;
    if (body.kind !== 'free' && current === null) f.price_usd = app.settings().account_price ?? null;
  }
  if ('planned_at' in body) {
    const t = body.planned_at === null ? null : Number(body.planned_at);
    need(t === null || (Number.isInteger(t) && t > Date.UTC(2000, 0) && t < Date.UTC(2100, 0)), 'bad_time', '计划时间不对。');
    f.planned_at = t;
  }
  if ('asset_ids' in body) f.asset_ids = assetIdsFrom(app, body.asset_ids);
  if ('steps' in body) {
    need(body.steps && typeof body.steps === 'object', 'bad_steps');
    f.steps = { ...(post?.steps || {}) };
    for (const k of ['download', 'copy', 'open']) if (k in body.steps) f.steps[k] = !!body.steps[k];
  }
  if ('posted_url' in body) {
    need(post?.status === 'posted', 'not_posted', '标为已发布之后才能填帖子的网址。');
    f.posted_url = urlFrom(body.posted_url);
  }
  return f;
}

function urlFrom(v) {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const u = postedUrl(v);
  need(u, 'bad_url', '只接受 https:// 开头的有效网址。');
  return u;
}

/** The chats a post's items came from (an image's message, or the image a video was made from). */
function sourceChats(app, assets) {
  const out = new Map();
  for (const a of assets) {
    let cur = a;
    for (let i = 0; cur && !cur.source_message_id && cur.parent_asset_id && i < 5; i++) cur = app.store.getAsset(cur.parent_asset_id);
    const msg = cur?.source_message_id ? app.store.getMessage(cur.source_message_id) : null;
    const chat = msg ? app.store.getChat(msg.chat_id) : null;
    if (chat && !out.has(chat.id)) out.set(chat.id, { chat_id: chat.id, title: chat.title || '新会话' });
  }
  return [...out.values()];
}

/** One post in full: its items in order, what they cost to make, where they came from. */
function postView(app, post) {
  const assets = app.store.postAssets(post.id);
  const cost = assets.reduce((n, a) => n + (a.kind === 'video' && a.cost_usd ? a.cost_usd : 0), 0);
  return {
    ...app.publicPost(post),
    assets: assets.map(app.publicAsset),
    counts: { image: assets.filter((a) => a.kind === 'image').length, video: assets.filter((a) => a.kind === 'video').length },
    cost_usd: Math.round(cost * 100) / 100,
    chats: sourceChats(app, assets),
  };
}

route('GET', '/api/posts', ({ app, query }) => {
  const status = ['draft', 'scheduled', 'posted'].includes(query.get('status')) ? query.get('status') : undefined;
  let range;
  if (query.get('day')) {
    range = dayRange(query.get('day'));
    need(range, 'bad_day', '日期要写成 2026-12-15 这样。');
  }
  const t = Date.now();
  const posts = app.store.listPosts({ status, from: range?.[0], to: range?.[1] }).map((p) => app.publicPost(p, t));
  return { posts, counts: app.store.postCounts(t) };
});

route('POST', '/api/posts', ({ app, body }) => {
  const fields = postFields(app, body);
  const post = app.store.createPost(fields);
  app.postsChanged([post.id]);
  return { post: postView(app, post) };
});

route('GET', '/api/posts/:id', ({ app, params }) => ({ post: postView(app, postOr404(app, params.id)) }));

route('PATCH', '/api/posts/:id', ({ app, params, body }) => {
  const post = postOr404(app, params.id);
  const fields = postFields(app, body, post);
  const fresh = app.store.updatePost(post.id, fields);
  app.postsChanged([post.id]);
  return { post: postView(app, fresh) };
});

route('DELETE', '/api/posts/:id', ({ app, params }) => {
  const post = postOr404(app, params.id);
  for (const j of app.store.activeJobs()) if (j.kind === 'draft' && j.params?.post_id === post.id) app.queues.cancel(j.id);
  app.store.deletePost(post.id);
  app.postsChanged([post.id]);
  return { ok: true };
});

// 「标为已发布」: a person says they posted it, optionally with the post's address.
route('POST', '/api/posts/:id/posted', ({ app, params, body }) => {
  const post = postOr404(app, params.id);
  need(post.asset_count > 0, 'empty', '这条帖子还没有素材。');
  const fresh = app.store.updatePost(post.id, { status: 'posted', posted_at: post.posted_at || Date.now(), posted_url: urlFrom(body.url) });
  app.postsChanged([post.id]);
  return { post: postView(app, fresh) };
});

// Back out of 已发布: it lands in 草稿 or 已排期 by the same rule as always.
route('POST', '/api/posts/:id/unpost', ({ app, params }) => {
  const post = postOr404(app, params.id);
  need(post.status === 'posted', 'not_posted', '这条帖子还没有发布。');
  const fresh = app.store.updatePost(post.id, { status: 'draft', posted_at: null, posted_url: null });
  app.postsChanged([post.id]);
  return { post: postView(app, fresh) };
});

// What 「下载素材」 and 「复制文案」 use. `#ai` is always the last tag (design §13.1).
route('GET', '/api/posts/:id/export', ({ app, params }) => {
  const post = postOr404(app, params.id);
  const s = app.settings();
  const text = exportText(post.caption, [...post.tags, ...(s.account_tags || [])]);
  const files = app.store.postAssets(post.id).map((a, i) => {
    const n = String(i + 1).padStart(2, '0');
    return { id: a.id, kind: a.kind, url: `/media/${a.id}?download=1&n=${i + 1}`, filename: `${n}-${a.id}${path.extname(a.file)}` };
  });
  return { text, files };
});

// ── settings ────────────────────────────────────────────────────────────
function settingsView(app, ctx) {
  const id = ctx.access?.identity;
  return {
    settings: app.settings(),
    // The active provider and its key. `venice_key` is what older pages and scripts read.
    video_provider: publicInfo(app.provider.info),
    video_key: app.videoKey(),
    venice_key: app.secrets.keyStatus('venice_key'),
    // A key kept for a provider that is not in use: shown so it can be cleared (design §5.4).
    other_video_keys: app.providers.list.filter((p) => p !== app.provider && app.videoKey(p).set).map((p) => ({ id: p.id, name: p.info.name, ...app.videoKey(p) })),
    password_set: app.auth.passwordSet(),
    local: ctx.local,
    lan_url: `http://${app.lanName()}:${app.cfg.port}`,
    public_mode: app.auth.publicMode,
    auth_mode: app.auth.accessMode ? 'cloudflare-access' : 'password',
    ...(app.auth.accessMode ? { access: { email: id?.email || null, service: id?.kind === 'service', fresh: app.auth.freshSignIn(ctx.access) } } : {}),
  };
}

route('GET', '/api/settings', ({ app, ...ctx }) => settingsView(app, ctx));

route('PUT', '/api/settings', async ({ app, body, ...ctx }) => {
  const { store } = app;
  const set = (k, v) => store.setSetting(k, v);
  if ('lan_access' in body) {
    localOnly(ctx);
    if (body.lan_access) need(!app.auth.publicMode, 'public_mode', '公网模式下不能打开局域网访问。', 403);
    if (body.lan_access) need(app.auth.passwordSet(), 'password_required', '先设口令，再打开局域网访问。');
    set('lan_access', !!body.lan_access);
    ctx.afterResponse(() => app.relisten());
  }
  if ('idle_lock' in body && !app.auth.accessMode) set('idle_lock', !!body.idle_lock);
  if ('budget_usd' in body) {
    const v = Number(body.budget_usd);
    need(Number.isFinite(v) && v >= 0 && v <= 10000, 'bad_budget', '预算要是 0 到 10000 之间的数字。');
    set('budget_usd', Math.round(v * 100) / 100);
  }
  for (const k of ['video_model', 'video_model_t2v', 'video_duration', 'video_resolution', 'text_model']) {
    if (typeof body[k] === 'string' && body[k].length < 200) set(app.settingKey(k), body[k]);
  }
  if ('temperature' in body) {
    const v = Number(body.temperature);
    need(Number.isFinite(v) && v >= 0 && v <= 2, 'bad_temperature', '温度要在 0 到 2 之间。');
    set('temperature', v);
  }
  if ('num_predict' in body) {
    const v = Number(body.num_predict);
    need(Number.isInteger(v) && v >= 64 && v <= 8192, 'bad_num_predict', '单次回复上限要在 64 到 8192 之间。');
    set('num_predict', v);
  }
  for (const k of ['preset_novel', 'preset_roleplay']) if (typeof body[k] === 'string') set(k, body[k].slice(0, 8000));
  if ('blur' in body) set('blur', !!body.blur);
  if ('onboarded' in body) set('onboarded', !!body.onboarded);
  // 账号 (design §13.3): for the caption writer and the export. No third-party platform login lives here.
  if ('account_name' in body) set('account_name', String(body.account_name ?? '').trim().slice(0, 60));
  if ('account_url' in body) set('account_url', urlFrom(body.account_url) || '');
  if ('account_voice' in body) {
    const v = String(body.account_voice ?? '').slice(0, 2000);
    guard(v, checkCaption);
    set('account_voice', v);
  }
  if ('account_tags' in body) set('account_tags', tagsFrom(body.account_tags));
  if ('account_price' in body) set('account_price', price(body.account_price));
  app.pushState();
  return settingsView(app, ctx);
});

// Set or change the password. It cannot be cleared: once set, every visit needs it.
route('PUT', '/api/settings/password', ({ app, req, body, ...ctx }) => {
  const min = app.auth.publicMode ? PUBLIC_PASSWORD_MIN : PASSWORD_MIN;
  if (!app.auth.publicMode) localOnly(ctx);
  const pw = typeof body.password === 'string' ? body.password : '';
  need(pw.length >= min, 'password_short', `口令至少 ${min} 位。`);
  need(pw.length <= 200, 'password_long', '口令太长了。');
  mayChangeSecrets(app, { ...ctx, req }, body);
  app.auth.setPassword(pw); // signs every device out
  ctx.setHeader('Set-Cookie', app.auth.issueCookie(req)); // except the one that just set it
  app.pushState();
  return settingsView(app, ctx);
}, { password: true });

// The video key (design §5.4). `/api/settings/video-key` is the active provider's; `provider` in the
// body names another one, which is how a key left behind by a switch gets cleared.
// `/api/settings/venice-key` is the same thing for Venice, under the address it has always had.
function providerNamed(app, id) {
  if (id === undefined || id === null) return app.provider;
  const p = typeof id === 'string' ? app.providers.list.find((x) => x.id === id) : null;
  need(p, 'bad_provider', '没有这个视频服务。');
  return p;
}

function saveVideoKey(app, ctx, body, provider) {
  if (!app.auth.publicMode) localOnly(ctx);
  const key = String(body.key || '').trim();
  need(/^[\x21-\x7e]{10,300}$/.test(key), 'bad_key', '这不像一个 API key。');
  // A key that says whose it is only goes where it belongs: saving it elsewhere would send it to the wrong service.
  const { name, key_prefix: prefix } = provider.info;
  const owner = app.providers.list.find((p) => p.info.key_prefix && key.startsWith(p.info.key_prefix));
  if (owner && owner !== provider) throw new HttpError(400, 'wrong_provider_key', `这是 ${owner.info.name} 的 key（${owner.info.key_prefix} 开头），这里要的是 ${name} 的。`);
  if (prefix) need(key.startsWith(prefix), 'wrong_provider_key', `${name} 的 key 以 ${prefix} 开头，这个不是。`);
  mayChangeSecrets(app, ctx, body);
  app.secrets.update({ [provider.info.secret]: key });
  log('video_key_saved', { provider: provider.id });
  app.pushState();
}

function clearVideoKey(app, ctx, body, provider) {
  mayChangeSecrets(app, ctx, body);
  // The key of a provider that is not in use cannot be put back from the page. While clips are still
  // being collected from it, it stays: without it they could not be fetched (design §5.4).
  if (provider !== app.provider) {
    const waiting = app.store.activeJobs().filter((j) => j.kind === 'video' && (j.params?.provider || 'venice') === provider.id).length;
    if (waiting) throw new HttpError(409, 'key_in_use', `还有 ${waiting} 段交给 ${provider.info.name} 的视频没有取回，要用这个 key。等它们结束再清除。`);
  }
  app.secrets.update({ [provider.info.secret]: undefined });
  log('video_key_cleared', { provider: provider.id });
  app.pushState();
}

async function testVideoKey(app, provider) {
  const key = app.secrets.key(provider.info.secret);
  need(key, 'no_key', '还没有填 key。');
  const r = await provider.testKey(key);
  return { ok: r.ok, code: r.code || null, ...(typeof r.remaining_usd === 'number' ? { remaining_usd: r.remaining_usd } : {}) };
}

const keyView = (app, provider) => ({ provider: provider.id, video_key: app.videoKey(provider) });

route('PUT', '/api/settings/video-key', ({ app, body, ...ctx }) => {
  const provider = providerNamed(app, body.provider);
  saveVideoKey(app, ctx, body, provider);
  return keyView(app, provider);
});

route('DELETE', '/api/settings/video-key', ({ app, body, ...ctx }) => {
  const provider = providerNamed(app, body.provider);
  clearVideoKey(app, ctx, body, provider);
  return keyView(app, provider);
});

route('POST', '/api/settings/video-key/test', ({ app, body }) => testVideoKey(app, providerNamed(app, body.provider)));

route('PUT', '/api/settings/venice-key', ({ app, body, ...ctx }) => {
  saveVideoKey(app, ctx, body, app.providers.of('venice'));
  return { venice_key: app.secrets.keyStatus('venice_key') };
});

route('DELETE', '/api/settings/venice-key', ({ app, body, ...ctx }) => {
  clearVideoKey(app, ctx, body, app.providers.of('venice'));
  return { venice_key: app.secrets.keyStatus('venice_key') };
});

route('POST', '/api/settings/venice-key/test', ({ app }) => testVideoKey(app, app.providers.of('venice')));

route('GET', '/api/text/models', async ({ app }) => {
  // Remote mode: the gateway lists the picture model too; it is not a text model (design §14.3).
  const remote = !!app.cfg.imageApiUrl;
  let models;
  try { models = (await app.ollama.tags()).map((m) => m.name); } catch {
    throw remote ? new HttpError(502, 'gateway_down', '连不上模型网关。') : new HttpError(502, 'ollama_down', 'Ollama 没有在运行。');
  }
  return { models: remote ? models.filter((m) => m !== app.cfg.imageModel) : models };
});

// ── auth ────────────────────────────────────────────────────────────────
route('POST', '/api/auth/login', ({ app, req, body, setHeader }) => {
  const r = app.auth.login(req, String(body.password || ''));
  if (!r.ok) throw authError(r);
  setHeader('Set-Cookie', r.cookie);
  return { ok: true };
}, { public: true, password: true });

// ── first run over the internet: the pairing code (design §14.4) ───────
/** These two count against the same attempt limits as the password (design §14.2 row 4). */
function setupLimit(app, req) {
  const who = { ip: app.auth.clientIp(req), remote: app.auth.isRemote(req) };
  const b = app.auth.limiter.blocked(who.ip, who);
  if (b) throw new HttpError(429, 'too_many_attempts', `尝试太多了，${b.retry_after} 秒后再试。`, { retry_after: b.retry_after });
  return who;
}

route('POST', '/api/setup/request', ({ app, req, body }) => {
  need(setup.windowOpen(app.store), 'setup_closed', '还没有完成首次设置。', 403);
  const { ip } = setupLimit(app, req);
  const pw = typeof body.password === 'string' ? body.password : '';
  need(pw.length >= PUBLIC_PASSWORD_MIN, 'password_short', `口令至少 ${PUBLIC_PASSWORD_MIN} 位。`);
  need(pw.length <= 200, 'password_long', '口令太长了。');
  const r = setup.createRequest(app.store, { password: pw, ip, ua: req.headers['user-agent'] });
  need(r.error !== 'closed', 'setup_closed', '还没有完成首次设置。', 403);
  need(r.error !== 'rate', 'too_many_requests', `同一个地址一小时内最多提交 ${setup.PER_IP_PER_HOUR} 次。`, 429);
  need(r.error !== 'full', 'setup_full', '待确认的请求已经满了，稍后再试。', 429);
  log('setup_requested', {});
  return { code: setup.formatCode(r.code), handle: r.handle, expires_at: r.expires_at };
}, { public: true, password: true });

route('POST', '/api/setup/status', ({ app, req, body, setHeader }) => {
  const who = setupLimit(app, req);
  const r = setup.checkHandle(app.store, body.handle);
  if (r.status === 'unknown') {
    const locked = app.auth.limiter.fail(who.ip, who);
    if (locked) throw new HttpError(429, 'too_many_attempts', `尝试太多了，${locked.retry_after} 秒后再试。`, { retry_after: locked.retry_after });
  }
  if (r.claim) {
    setHeader('Set-Cookie', app.auth.issueCookie(req));
    log('setup_claimed', {});
  }
  return { status: r.status };
}, { public: true, password: true });

route('POST', '/api/auth/lock', ({ app }) => {
  need(app.auth.passwordSet(), 'no_password', '设了口令才能锁定。');
  app.auth.lock();
  return { ok: true };
}, { password: true });
