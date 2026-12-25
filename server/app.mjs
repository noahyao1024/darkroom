// Wires the pieces together: data, queues, handlers, live state.
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from './db.mjs';
import { openSecrets } from './secrets.mjs';
import { initLog, log } from './log.mjs';
import { Queues } from './queue.mjs';
import { Ollama, textHandlers, PRESETS, DEFAULT_TEXT_MODEL, displayModel } from './text.mjs';
import { imageHandler, remoteImageHandler } from './image.mjs';
import { createProviders, publicInfo } from './video/provider.mjs';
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
// The video defaults name one provider's models. Each provider keeps its own (design §5.4).
const VIDEO_KEYS = ['video_model', 'video_model_t2v', 'video_duration', 'video_resolution'];

export function createApp(cfg) {
  fs.mkdirSync(cfg.dataDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(cfg.dataDir, 0o700);
  fs.mkdirSync(path.join(cfg.dataDir, 'thumbs'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(cfg.mediaDir, { recursive: true, mode: 0o700 });
  initLog(cfg.logDir);

  const store = openDb(path.join(cfg.dataDir, 'darkroom.db'));
  const secrets = openSecrets(cfg.dataDir);
  // Remote model mode (design §14.3): pictures, and text, come from a gateway to the model machine.
  const remote = !!cfg.imageApiUrl;
  const ollama = new Ollama(cfg.ollamaUrl, { apiKey: cfg.llmApiKey, mode: cfg.llmApiMode, remote });
  // The picture model's own listing, when it is not the same gateway as the text.
  const imageModels = remote && (ollama.mode !== 'openai' || ollama.v1Url !== cfg.imageApiUrl || cfg.imageApiKey !== cfg.llmApiKey)
    ? new Ollama(cfg.imageApiUrl, { apiKey: cfg.imageApiKey, mode: 'openai', remote }) : null;
  // Each video service is only ever handed its own key (design §5.4).
  const providers = createProviders({
    active: cfg.videoProvider,
    venice: { baseUrl: cfg.veniceUrl, getKey: () => secrets.key('venice_key') },
    openuncensored: { baseUrl: cfg.openUncensoredUrl, getKey: () => secrets.key('openuncensored_key') },
  });
  const provider = providers.active;
  const videoKey = (p = provider) => secrets.keyStatus(p.info.secret);
  let listenPort = cfg.port;
  const auth = createAuth({ store, secrets, port: () => listenPort, allowedHosts: cfg.allowedHosts, trustProxy: cfg.trustProxy, publicUrl: cfg.publicUrl, access: cfg.access });
  // scripts/setup.mjs reads this to refuse when the server signs people in with Cloudflare Access.
  store.setSetting('auth_mode', auth.accessMode ? 'cloudflare-access' : undefined);

  const defaults = { ...DEFAULT_SETTINGS, ...provider.info.defaults, text_model: cfg.defaultTextModel || DEFAULT_TEXT_MODEL };
  // Venice's video defaults stay where they always were, so going back to it finds them untouched.
  const settingKey = (k) => (VIDEO_KEYS.includes(k) && provider.id !== 'venice' ? `${provider.id}.${k}` : k);
  const settings = () => {
    const s = {};
    for (const k of PUBLIC_KEYS) s[k] = store.getSetting(settingKey(k), defaults[k]);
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
  // Remote mode: what the gateway lists right now (design §14.3, the status pill's 「模型机 在线/离线」).
  let remoteStatus = { gateway: 'unknown', text_online: false, image_online: false };

  const getState = () => {
    const s = settings();
    return {
      local: {
        models: loadedModels,
        text_model: s.text_model,
        text_model_name: displayModel(s.text_model),
        text_loaded: loadedModels.includes(s.text_model),
        ollama: ollamaUp ? 'up' : 'down',
        ...(remote ? { remote: true, ...remoteStatus } : {}),
      },
      cloud: {
        configured: videoKey().set,
        provider: publicInfo(provider.info),
        spent_month: store.monthSpend(monthStart()),
        budget: Number(s.budget_usd),
      },
      auth: { password_set: auth.passwordSet(), lan_access: !!s.lan_access && !auth.publicMode, public_mode: auth.publicMode, mode: auth.accessMode ? 'cloudflare-access' : 'password' },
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

  async function refreshRemote() {
    if (stopped || !remote) return;
    const ids = async (client) => (await client.tags()).map((m) => m.name);
    let next;
    try {
      const text = await ids(ollama);
      const image = imageModels ? await ids(imageModels) : text;
      next = { gateway: 'up', text_online: text.includes(settings().text_model), image_online: image.includes(cfg.imageModel) };
    } catch {
      next = { gateway: 'down', text_online: false, image_online: false };
    }
    if (stopped) return;
    if (JSON.stringify(next) !== JSON.stringify(remoteStatus)) { remoteStatus = next; pushState(); }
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
    image: remote ? remoteImageHandler({ store, cfg, onAsset }) : imageHandler({ store, ollama, cfg, onAsset }),
    video: videoHandler({ store, providerOf: providers.of, activeId: provider.id, cfg, onAsset }),
  };
  const queues = new Queues({
    store, handlers,
    onJob: (job) => {
      emit('job', publicJob(job));
      if (remote) { if (job.lane === 'local' && job.status === 'running' && !job.progress?.phase) refreshRemote(); } // once as each starts
      else if (job.lane === 'local' && job.status !== 'running') refreshModels();
      if (job.kind === 'video' || job.status !== 'running') pushState();
    },
  });

  let modelTimer = null;

  return {
    cfg, store, secrets, ollama, provider, providers, videoKey, auth, queues, settings, settingKey, getState, publicJob, publicAsset, publicPost, pushState, postsChanged, refreshModels, refreshRemote,
    setPort: (p) => { listenPort = p; },
    start() {
      queues.recover();
      queues.start();
      scheduleDue();
      if (remote) {
        refreshRemote();
        modelTimer = setInterval(refreshRemote, cfg.remotePollMs);
      } else {
        refreshModels();
        modelTimer = setInterval(refreshModels, 5000);
      }
      modelTimer.unref();
      log('app_started', { port: listenPort, provider: provider.id });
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
