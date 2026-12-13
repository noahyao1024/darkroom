// Wires the pieces together: data, queues, handlers, live state.
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from './db.mjs';
import { openSecrets } from './secrets.mjs';
import { initLog, log } from './log.mjs';
import { Queues } from './queue.mjs';
import { Ollama, textHandlers, PRESETS, DEFAULT_TEXT_MODEL, displayModel } from './text.mjs';
import { imageHandler } from './image.mjs';
import { createProvider } from './video/provider.mjs';
import { videoHandler } from './video/job.mjs';
import { createAuth } from './auth.mjs';
import { emit } from './bus.mjs';
import { monthStart } from './util.mjs';
import { killPendingThumbs } from './media.mjs';
import { isDue } from './posts.mjs';

export const DEFAULT_SETTINGS = {
  lan_access: false,
  idle_lock: true,
  budget_usd: 20,
  video_model: 'minimax-h3-max-turbo-image-to-video',
  video_model_t2v: 'minimax-h3-max-turbo-text-to-video',
  video_duration: '5s',
  video_resolution: '768P',
  text_model: DEFAULT_TEXT_MODEL,
  temperature: 0.8,
  num_predict: 1024,
  preset_novel: PRESETS.novel,
  preset_roleplay: PRESETS.roleplay,
  blur: false,
  onboarded: false,
  // 发布 → 账号 (design §13.3). Nothing here signs in to any external platform; it feeds the caption writer and export.
  account_name: '',
  account_url: '',
  account_voice: '',
  account_tags: [],
  account_price: null,
};
const PUBLIC_KEYS = Object.keys(DEFAULT_SETTINGS);

export function createApp(cfg) {
  fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(cfg.dataDir, 0o700);
  fs.mkdirSync(path.join(cfg.dataDir, 'thumbs'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(cfg.mediaDir, { recursive: true, mode: 0o700 });
  initLog(cfg.logDir);

  const store = openDb(path.join(cfg.dataDir, 'darkroom.db'));
  const secrets = openSecrets(cfg.dataDir);
  const ollama = new Ollama(cfg.ollamaUrl, { apiKey: cfg.llmApiKey, mode: cfg.llmApiMode });
  const provider = createProvider({ baseUrl: cfg.veniceUrl, getKey: () => secrets.veniceKey() });
  let listenPort = cfg.port;
  const auth = createAuth({ store, secrets, port: () => listenPort, allowedHosts: cfg.allowedHosts, trustProxy: cfg.trustProxy, publicUrl: cfg.publicUrl });

  const defaults = { ...DEFAULT_SETTINGS, text_model: cfg.defaultTextModel || DEFAULT_TEXT_MODEL };
  const settings = () => {
    const s = {};
    for (const k of PUBLIC_KEYS) s[k] = store.getSetting(k, defaults[k]);
    return s;
  };

  const publicAsset = (a) => {
    if (!a) return null;
    const { file, ...rest } = a;
    return { ...rest, ext: path.extname(file).slice(1), url: `/media/${a.id}`, thumb: `/media/${a.id}/thumb` };
  };

  /** A post as lists show it: no file paths; the first item and how many there are. */
  const publicPost = (p, t = Date.now()) => {
    if (!p) return null;
    const { first_asset_id, ...rest } = p;
    return { ...rest, due: isDue(p, t), first_asset: first_asset_id ? publicAsset(store.getAsset(first_asset_id)) : null };
  };

  const titleFor = (job) => {
    const msg = job.message_id ? store.getMessage(job.message_id) : null;
    const chat = msg ? store.getChat(msg.chat_id) : null;
    return { chat_id: chat?.id || null, title: chat?.title || '新会话' };
  };

  /** What the browser sees of a job: no file paths, pids or model snapshots. */
  const publicJob = (job) => {
    if (!job) return null;
    const { model_snapshot, ...params } = job.params || {};
    const { pid, output, download_url, ...progress } = job.progress || {};
    const out = {
      id: job.id, lane: job.lane, kind: job.kind, status: job.status, error_code: job.error_code,
      created_at: job.created_at, started_at: job.started_at, finished_at: job.finished_at,
      asset_id: job.asset_id, message_id: job.message_id, paid: !!job.remote_id,
      quote_usd: job.quote_usd, refunded: job.refunded, params, progress,
    };
    if (job.kind === 'chat') {
      const t = titleFor(job);
      out.chat_id = t.chat_id;
      out.label = t.title;
    } else if (job.kind === 'draft') out.label = { motion: '动作描述', caption: '文案' }[params.kind] || '提示词';
    else if (job.kind === 'image') out.label = `${params.width}×${params.height}`;
    else if (job.kind === 'video') out.label = `${String(params.duration || '').replace('s', '')} 秒${params.resolution ? ` · ${params.resolution}` : ''}`;
    out.thumb_asset = job.kind === 'video' ? (job.asset_id || params.asset_id || null) : job.asset_id;
    return out;
  };

  let loadedModels = [];
  let ollamaUp = true;

  const getState = () => {
    const s = settings();
    return {
      local: {
        models: loadedModels,
        text_model: s.text_model,
        text_model_name: displayModel(s.text_model),
        text_loaded: loadedModels.includes(s.text_model),
        ollama: ollamaUp ? 'up' : 'down',
      },
      cloud: {
        configured: secrets.keyStatus().set,
        spent_month: store.monthSpend(monthStart()),
        budget: Number(s.budget_usd),
      },
      auth: { password_set: auth.passwordSet(), lan_access: !!s.lan_access && !auth.publicMode, public_mode: auth.publicMode },
      posts: { ...store.postCounts(), unused_assets: store.assetCounts().unused || 0 },
      now: Date.now(),
    };
  };

  let stopped = false;
  let stateTimer = null;
  const pushState = () => {
    if (stateTimer || stopped) return;
    stateTimer = setTimeout(() => { stateTimer = null; emit('state', getState()); }, 50);
  };

  async function refreshModels() {
    if (stopped) return;
    try {
      const names = (await ollama.ps()).map((m) => m.name || m.model).sort();
      if (stopped) return;
      ollamaUp = true;
      if (names.join() !== loadedModels.join()) { loadedModels = names; pushState(); }
    } catch {
      if (ollamaUp || loadedModels.length) { ollamaUp = false; loadedModels = []; pushState(); }
    }
  }

  // A scheduled post turning due changes the status pill with nothing else happening: wake up for it.
  let dueTimer = null;
  const scheduleDue = () => {
    clearTimeout(dueTimer);
    if (stopped) return;
    const next = store.nextDueAfter(Date.now());
    if (next === null) return;
    dueTimer = setTimeout(() => { pushState(); scheduleDue(); }, Math.min(Math.max(0, next - Date.now()) + 50, 2 ** 31 - 1));
    dueTimer.unref();
  };

  /** After posts change: tell the pages (SSE `post`), refresh the counts, re-arm the due timer. */
  const postsChanged = (ids = []) => {
    if (stopped) return;
    for (const id of new Set(ids)) emit('post', { id, post: publicPost(store.getPost(id)) });
    pushState();
    scheduleDue();
  };

  const onAsset = (asset, extra = {}) => { if (!stopped && asset) emit('asset', { asset: publicAsset(asset), ...extra }); };
  const handlers = {
    ...textHandlers({ store, ollama, settings, emitToken: (t) => emit('token', t), onPost: (id) => postsChanged([id]) }),
    image: imageHandler({ store, ollama, cfg, onAsset }),
    video: videoHandler({ store, provider, cfg, onAsset }),
  };
  const queues = new Queues({
    store, handlers,
    onJob: (job) => {
      emit('job', publicJob(job));
      if (job.lane === 'local' && job.status !== 'running') refreshModels();
      if (job.kind === 'video' || job.status !== 'running') pushState();
    },
  });

  let modelTimer = null;

  return {
    cfg, store, secrets, ollama, provider, auth, queues, settings, getState, publicJob, publicAsset, publicPost, pushState, postsChanged, refreshModels,
    setPort: (p) => { listenPort = p; },
    start() {
      queues.recover();
      queues.start();
      refreshModels();
      scheduleDue();
      modelTimer = setInterval(refreshModels, 5000);
      modelTimer.unref();
      log('app_started', { port: listenPort });
    },
    async stop() {
      clearInterval(modelTimer);
      clearTimeout(dueTimer);
      auth.stop();
      await queues.stop();
      stopped = true;
      clearTimeout(stateTimer);
      killPendingThumbs();
      store.close();
    },
  };
}
