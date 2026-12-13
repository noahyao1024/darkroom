// Local text: Ollama client, chat replies and the prompt writer (design §3.2, §5.1).
import { HARD_LIMITS, checkPrompt, checkCaption } from './guard.mjs';
import { JobError } from './queue.mjs';
import { sleep } from './util.mjs';
import { remoteErrorCode } from './remote.mjs';

export const DEFAULT_TEXT_MODEL = 'rocinante-x:12b';
export const CONTEXT_CHARS = 20000;
export const ZH_ONLY = '只用中文回复，不要附带英文或翻译。';

export const PRESETS = {
  novel: '你是一位中文小说作者。按照用户的要求写作或续写故事：情节连贯，人物和设定前后一致，多用具体的动作、感官细节和自然的对话。直接写正文，不加标题，不解释自己在写什么。',
  roleplay: '你在和用户进行角色扮演。始终以你扮演的角色的身份说话和行动，用第一人称写出角色的言行、神态和感受。不替用户的角色做决定，不跳出角色解释或总结。',
};

export const DRAFT_PROMPTS = {
  image: 'You write prompts for a photorealistic text-to-image model. Output one English paragraph and nothing else: subject, action and setting, lighting, lens or film stock. Describe every person as an adult and state an age of 21 or older. Never use the name of a real person. Never describe anyone as a minor, a teenager, a student, or young-looking.',
  motion: 'You write motion prompts for an image-to-video model. Output one or two English sentences and nothing else: what moves and how the camera moves. Do not describe the scene again.',
  // 发布 (design §13.2): captions for posts only.
  caption: 'Write a caption of one to three sentences for a creator post. Output the caption and nothing else. No hashtags.',
};

/** Account voice + the caption instruction + the hard limits (design §13.2). */
export function captionSystemPrompt(voice) {
  return [String(voice || '').trim(), DRAFT_PROMPTS.caption, HARD_LIMITS].filter(Boolean).join('\n\n');
}

/** The prompts of the post's items in order, and the current caption when rewriting. */
export function captionUserMessage(assets, caption) {
  const lines = assets.map((a, i) => {
    if (a.kind === 'video') return `${i + 1}. Video clip: ${a.prompt || '(no description)'}${a.parentPrompt ? ` (made from a picture of: ${a.parentPrompt})` : ''}`;
    return `${i + 1}. Picture: ${a.prompt || '(no description)'}`;
  });
  // Asked for in so many words: given only a list of prompts, the model tends to answer with a title.
  const parts = ['Write the caption for this post: one to three full sentences, in the voice described above.'];
  if (lines.length) parts.push(`The post contains, in order:\n${lines.join('\n')}`);
  if (String(caption || '').trim()) parts.push(`Current caption, rewrite it:\n${caption.trim()}`);
  return parts.join('\n\n');
}

/** "rocinante-x:12b" → "Rocinante-X 12B" */
export function displayModel(name = '') {
  const [base, tag] = String(name).split(':');
  const pretty = base.split(/[-_]/).map((p) => (p.length <= 2 ? p.toUpperCase() : p[0].toUpperCase() + p.slice(1))).join('-');
  return tag && tag !== 'latest' ? `${pretty} ${tag.toUpperCase()}` : pretty;
}

/** Session preset + optional Chinese-only line + the fixed hard limits (design §5.1). */
export function systemPrompt(chat, settings = {}) {
  const parts = [];
  const preset = chat.preset === 'custom' ? chat.system_prompt : (settings[`preset_${chat.preset}`] || PRESETS[chat.preset] || PRESETS.novel);
  if (preset?.trim()) parts.push(preset.trim());
  if (chat.zh_only) parts.push(ZH_ONLY);
  parts.push(HARD_LIMITS);
  return parts.join('\n\n');
}

/**
 * Which earlier messages go to the model for the reply at `targetId`.
 * Only the most recent ~CONTEXT_CHARS characters are sent; returns the first message that is
 * still remembered so the thread can draw "更早的内容模型已经不记得" above it.
 */
export function contextWindow(messages, targetId) {
  const end = targetId ? messages.findIndex((m) => m.id === targetId) : messages.length;
  const usable = messages.slice(0, end < 0 ? messages.length : end)
    .filter((m) => m.role === 'user' || (m.role === 'assistant' && m.content && ['done', 'stopped'].includes(m.status)));
  let total = 0;
  let start = usable.length;
  while (start > 0) {
    const len = usable[start - 1].content.length;
    if (total + len > CONTEXT_CHARS && start < usable.length) break;
    total += len;
    start--;
  }
  const included = usable.slice(start);
  return { included, forgottenBefore: start > 0 ? included[0]?.id ?? null : null };
}

export class Ollama {
  /** remote: a gateway to another machine (design §14.3), so its failures get the remote error codes. */
  constructor(url, { apiKey = '', mode = 'ollama', remote = false } = {}) {
    this.url = String(url || '').replace(/\/+$/, '');
    this.apiKey = apiKey;
    this.mode = mode === 'openai' ? 'openai' : 'ollama';
    this.remote = remote;
    this.v1Url = /\/v1$/i.test(this.url) ? this.url : `${this.url}/v1`;
  }

  async request(path, { method = 'GET', body, signal, base = this.url } = {}) {
    const headers = {};
    if (body) headers['Content-Type'] = 'application/json';
    if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
    let res;
    try {
      res = await fetch(base + path, {
        method, signal,
        headers: Object.keys(headers).length ? headers : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new JobError(this.remote ? 'gateway_down' : 'ollama_down');
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const remote = this.remote && remoteErrorCode(res.status, text);
      throw new JobError(remote || (res.status === 404 && /model/i.test(text) ? 'model_missing' : 'ollama_error'), { http: res.status });
    }
    return res;
  }

  async ps() {
    if (this.mode === 'openai') return [];
    return (await (await this.request('/api/ps')).json()).models || [];
  }

  async tags() {
    if (this.mode === 'openai') {
      const list = (await (await this.request('/models', { base: this.v1Url })).json()).data || [];
      return list.map((m) => ({ name: m.id, model: m.id })).filter((m) => m.name);
    }
    return (await (await this.request('/api/tags')).json()).models || [];
  }

  /** Unload every model and wait until /api/ps is empty (design §4, before each image). */
  async unloadAll({ timeoutMs = 15000, signal } = {}) {
    if (this.mode === 'openai') return { unloaded: [], remaining: [] };
    let models;
    try { models = await this.ps(); } catch (e) { if (signal?.aborted) throw e; return { unloaded: [], remaining: [] }; }
    for (const m of models) {
      await this.request('/api/generate', { method: 'POST', body: { model: m.name || m.model, keep_alive: 0 }, signal }).catch((e) => { if (signal?.aborted) throw e; });
    }
    const end = Date.now() + timeoutMs;
    let remaining = models;
    while (remaining.length && Date.now() < end) {
      await sleep(250, signal);
      remaining = await this.ps().catch(() => []);
    }
    return { unloaded: models.map((m) => m.name || m.model), remaining: remaining.map((m) => m.name || m.model) };
  }

  /** Stream /api/chat (or OpenAI /v1/chat/completions); calls onToken(delta) per chunk; resolves with full text. */
  async chat({ model, messages, options, signal }, onToken) {
    if (this.mode === 'openai') return this.chatOpenAI({ model, messages, options, signal }, onToken);
    const res = await this.request('/api/chat', { method: 'POST', body: { model, stream: true, messages, options }, signal });
    const decoder = new TextDecoder();
    let buf = '';
    let full = '';
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let obj;
        try { obj = JSON.parse(line); } catch { continue; }
        if (obj.error) throw new JobError('ollama_error');
        const delta = obj.message?.content || '';
        if (delta) { full += delta; onToken(delta); }
        if (obj.done) return full;
      }
    }
    return full;
  }

  async chatOpenAI({ model, messages, options, signal }, onToken) {
    const body = { model, stream: true, messages };
    if (options?.temperature !== undefined) body.temperature = options.temperature;
    if (options?.num_predict !== undefined) body.max_tokens = options.num_predict;
    const res = await this.request('/chat/completions', { method: 'POST', body, signal, base: this.v1Url });
    const decoder = new TextDecoder();
    let buf = '';
    let full = '';
    for await (const chunk of res.body) {
      buf += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') {
          if (data === '[DONE]') return full;
          continue;
        }
        let obj;
        try { obj = JSON.parse(data); } catch { continue; }
        if (obj.error) throw new JobError('ollama_error');
        const delta = obj.choices?.[0]?.delta?.content || '';
        if (delta) { full += delta; onToken(delta); }
      }
    }
    return full;
  }
}

/** Clean what the prompt writer returns: no surrounding quotes or "Prompt:" label. */
export function cleanDraft(text) {
  let t = String(text).trim();
  for (let i = 0; i < 2; i++) {
    if (/^["“'].*["”']$/s.test(t)) t = t.slice(1, -1).trim();
    t = t.replace(/^(?:here(?:'s| is)[^:\n]*:|prompt\s*:|motion\s*:|caption\s*:)\s*/i, '').trim();
  }
  return t;
}

/** A caption as the writer returns it, minus any hashtags it added anyway: the tags come from the post. */
export const cleanCaption = (text) => cleanDraft(text).replace(/(?:\s*#[\p{L}\p{N}_]+)+\s*$/u, '').trim();

/**
 * Queue handlers for `chat` and `draft`.
 * deps: { store, ollama, settings(): object, emitToken(data), onPost?(postId) }
 */
export function textHandlers({ store, ollama, settings, emitToken, onPost = () => {} }) {
  const options = () => {
    const s = settings();
    return { temperature: Number(s.temperature ?? 0.8), num_predict: Number(s.num_predict ?? 1024) };
  };
  const model = () => settings().text_model || DEFAULT_TEXT_MODEL;

  async function startPhase(ctx) {
    let loaded = false;
    try { loaded = (await ollama.ps()).some((m) => (m.name || m.model) === model()); } catch { /* reported by the request */ }
    ctx.progress({ phase: loaded ? 'waiting' : 'loading', model: model() });
  }

  // Streams into ctx, flushing to the database once a second (design §5.1).
  async function stream(ctx, messages, onFlush) {
    let text = '';
    let last = 0;
    let first = 0;
    const flush = (force) => {
      const t = Date.now();
      if (!force && t - last < 1000) return;
      last = t;
      const secs = first ? (t - first) / 1000 : 0;
      onFlush(text);
      ctx.progress({ phase: 'streaming', chars: text.length, rate: secs > 1 ? Math.round(text.length / secs) : null });
    };
    try {
      await ollama.chat({ model: model(), messages, options: options(), signal: ctx.signal }, (delta) => {
        if (!first) { first = Date.now(); ctx.progress({ phase: 'streaming' }); }
        text += delta;
        emitToken({ job_id: ctx.job.id, message_id: ctx.job.message_id, delta });
        flush(false);
      });
    } finally {
      onFlush(text);
    }
    return text;
  }

  const chat = {
    async run(ctx) {
      const msg = store.getMessage(ctx.job.message_id);
      if (!msg) throw new JobError('message_gone');
      const chatRow = store.getChat(msg.chat_id);
      if (!chatRow) throw new JobError('message_gone');
      const { included } = contextWindow(store.listMessages(chatRow.id), msg.id);
      const messages = [
        { role: 'system', content: systemPrompt(chatRow, settings()) },
        ...included.map((m) => ({ role: m.role, content: m.content })),
      ];
      store.updateMessage(msg.id, { content: '', status: 'streaming' });
      await startPhase(ctx);
      try {
        await stream(ctx, messages, (text) => store.updateMessage(msg.id, { content: text }));
        store.updateMessage(msg.id, { status: 'done' });
        store.touchChat(chatRow.id);
        return {};
      } catch (err) {
        if (ctx.signal.aborted && ctx.signal.reason === 'shutdown') throw err;
        store.updateMessage(msg.id, { status: ctx.signal.aborted ? 'stopped' : 'failed' });
        throw err;
      }
    },
    recover(job) { if (job.message_id) store.updateMessage(job.message_id, { content: '', status: 'queued' }); },
    onCancelQueued(job) { if (job.message_id) store.updateMessage(job.message_id, { status: 'stopped' }); },
    resetForRetry(job) { if (job.message_id) store.updateMessage(job.message_id, { content: '', status: 'queued' }); },
  };

  // The caption writer reads the post's items; a video's own prompt only says how it moves.
  function captionMessages(postId) {
    const post = store.getPost(postId);
    if (!post) throw new JobError('post_gone');
    const assets = store.postAssets(postId).map((a) => ({
      ...a, parentPrompt: a.kind === 'video' && a.parent_asset_id ? store.getAsset(a.parent_asset_id)?.prompt || '' : '',
    }));
    return [
      { role: 'system', content: captionSystemPrompt(settings().account_voice) },
      { role: 'user', content: captionUserMessage(assets, post.caption) },
    ];
  }

  const draft = {
    async run(ctx) {
      const { kind, text = '', asset_id, post_id } = ctx.job.params;
      let messages;
      if (kind === 'caption') messages = captionMessages(post_id);
      else {
        let user = text;
        if (kind === 'motion') {
          const asset = asset_id ? store.getAsset(asset_id) : null;
          user = [asset?.prompt ? `Image prompt: ${asset.prompt}` : '', text ? `What should happen: ${text}` : ''].filter(Boolean).join('\n') || 'A gentle, natural motion with a slow camera push-in.';
        }
        messages = [
          { role: 'system', content: `${DRAFT_PROMPTS[kind] || DRAFT_PROMPTS.image}\n\n${HARD_LIMITS}` },
          { role: 'user', content: user },
        ];
      }
      await startPhase(ctx);
      let latest = '';
      await stream(ctx, messages, (t) => { latest = t; });
      const out = kind === 'caption' ? cleanCaption(latest) : cleanDraft(latest);
      const hit = kind === 'caption' ? checkCaption(out) : checkPrompt(out);
      if (hit) throw new JobError('guard', { progress: { ...ctx.job.progress, phase: 'done', text: '', guard: hit.message } });
      if (kind === 'caption') {
        if (!out) throw new JobError('empty_draft');
        // "改动即存": the caption lands in the post even if nobody is watching the page.
        if (!store.getPost(post_id)) throw new JobError('post_gone');
        store.updatePost(post_id, { caption: out });
        onPost(post_id);
      }
      return { progress: { ...ctx.job.progress, phase: 'done', text: out } };
    },
  };

  return { chat, draft };
}
