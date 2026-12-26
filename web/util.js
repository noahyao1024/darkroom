// Small helpers shared by every view: escaping templates, API calls, formatting, icons.

class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
export const raw = (s) => new Raw(String(s ?? ''));
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Tagged template: interpolations are escaped unless wrapped in raw(); arrays are joined. */
export function h(strings, ...vals) {
  let out = strings[0];
  vals.forEach((v, i) => {
    const one = (x) => (x instanceof Raw ? x.s : x === false || x === null || x === undefined ? '' : esc(x));
    out += (Array.isArray(v) ? v.map(one).join('') : one(v)) + strings[i + 1];
  });
  return new Raw(out);
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
export function render(el, tpl) { el.innerHTML = String(tpl); return el; }
const lastHtml = new WeakMap();
/** Set el's HTML unless it is what was set last: a list that has not changed keeps its pictures instead of loading them again. */
export function put(el, html) {
  const s = String(html);
  if (lastHtml.get(el) === s) return;
  lastHtml.set(el, s);
  el.innerHTML = s;
}

export class ApiError extends Error {
  constructor(status, data) {
    super(data?.message || data?.error || `HTTP ${status}`);
    this.status = status;
    this.code = data?.error;
    this.data = data || {};
  }
}

let onAuthNeeded = () => {};
export const setAuthHandler = (fn) => { onAuthNeeded = fn; };

/** Cloudflare Access mode (design §14.8): signing out of Access, and the way to sign in again. */
export const ACCESS_LOGOUT = '/cdn-cgi/access/logout';

export async function api(method, path, body) {
  // Darkroom never redirects an API call. Behind Cloudflare Access, a redirect means the sign-in ran out.
  const opts = { method, headers: {}, credentials: 'same-origin', redirect: 'manual' };
  if (method !== 'GET') {
    opts.headers['Content-Type'] = 'application/json';
    opts.headers['X-Darkroom'] = '1';
    opts.body = JSON.stringify(body ?? {});
  }
  let res;
  try { res = await fetch(path, opts); } catch { throw new ApiError(0, { error: 'offline', message: '连不上暗房服务。' }); }
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  // Access's redirect to its login page, or its own page where Darkroom would have answered in JSON.
  if (res.type === 'opaqueredirect' || ((res.status === 401 || res.status === 403) && data === null)) {
    data = { error: 'access_expired', message: '登录已过期。' };
    onAuthNeeded(data);
    throw new ApiError(401, data);
  }
  if (res.status === 403 && data?.error === 'access_denied') onAuthNeeded(data);
  if (res.status === 401 && path !== '/api/auth/login') onAuthNeeded(data);
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

// ── formatting ───────────────────────────────────────────────────────────
const pad = (n) => String(n).padStart(2, '0');
/** 88000 → "1:28" */
export function clock(ms) {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  const hh = Math.floor(s / 3600);
  return hh ? `${hh}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
}
/** 88000 → "1 分 28 秒" */
export function spoken(ms) {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  return s % 60 ? `${m} 分 ${s % 60} 秒` : `${m} 分钟`;
}
/** "剩 1:28" while the estimate lasts; once it has run out and the work is still going, 「即将完成」, never "剩 0:00". */
export const leftText = (ms, fmt = clock) => (ms >= 500 ? `剩 ${fmt(ms)}` : '即将完成');
/** 380000 → "约 6 分钟" style rounding for estimates */
export function about(ms) {
  const s = Math.max(0, Math.round((ms || 0) / 1000));
  if (s < 90) return `${Math.max(5, Math.round(s / 5) * 5)} 秒`;
  return `${Math.round(s / 60)} 分钟`;
}
export const money = (v) => (v === null || v === undefined || Number.isNaN(Number(v)) ? '—' : `$${Number(v).toFixed(2)}`);
const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
export function relDay(t) {
  if (!t) return '';
  const d = new Date(t);
  const now = new Date();
  const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (Date.now() - t < 5 * 60_000) return '刚刚';
  if (t >= day0) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (t >= day0 - 86400_000) return '昨天';
  if (t >= day0 - 6 * 86400_000) return WEEK[d.getDay()];
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}
export function when(t) {
  const d = new Date(t);
  const now = new Date();
  const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (t >= day0) return `今天 ${hm}`;
  if (t >= day0 - 86400_000) return `昨天 ${hm}`;
  return `${d.getFullYear() === now.getFullYear() ? '' : d.getFullYear() + '年'}${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}
export const secs = (d) => String(d || '').replace(/s$/, '');

// ── video providers (design §5.4) ────────────────────────────────────────
// A job or an asset says which one it went to; those from before there was a choice are Venice's.
const PROVIDERS = {
  venice: { name: 'Venice' },
  // Charged when the clip completes: a refusal or a failure costs nothing, so nothing is "refunded".
  openuncensored: { name: 'OpenUncensored', paysOnCompletion: true },
};
export const providerName = (id) => PROVIDERS[id || 'venice']?.name || String(id);

// ── job error texts (design §3.4, §4) ───────────────────────────────────
export function jobError(job) {
  const c = job.error_code;
  const pid = job.params?.provider || 'venice';
  const name = providerName(pid);
  const unpaid = !!PROVIDERS[pid]?.paysOnCompletion;
  const T = {
    image_crashed: '出图中断了，可能是内存不够（别的程序在用文字模型）。',
    mflux_missing: '找不到出图程序（mflux）。',
    unload_failed: '文字模型没能卸载，为了不挤爆内存，这张图没有出。稍后点重试。',
    // Remote model mode (design §14.3).
    worker_offline: '模型机不在线：文字和图片暂时用不了，视频不受影响。',
    remote_busy: '模型机正忙，稍后点重试。',
    gateway_down: '连不上模型网关。',
    remote_auth: '模型网关不接受暗房的 token。',
    remote_error: '模型机出错了。',
    ollama_down: 'Ollama 没有在运行。',
    ollama_error: '文字模型出错了。',
    model_missing: 'Ollama 里没有这个文字模型，去设置里换一个。',
    message_gone: '这条消息已经删除了。',
    content_rejected: unpaid ? '模型提供方拒绝了这段内容，没有收费。可以换一个模型再试。'
      : job.refunded ? '模型提供方拒绝了这段内容，费用已退回。可以换一个模型再试。' : '模型提供方拒绝了这段内容。可以换一个模型再试。',
    upstream_rejected: `${name} 的上游拒绝了这次请求，没有收费。不会自动再试；可以换一个模型，或者改动后重新生成。`,
    generation_failed: `这段没有生成出来，${name} 不收费。可以重试。`,
    insufficient_balance: `${name} 余额不足。`,
    key_invalid: `${name} 不接受这个 API key。`,
    no_key: `还没有填 ${name} 的 API key。`,
    timeout: '等了很久还没有结果。',
    expired: `${name} 上的结果已经过期或被删除。`,
    not_found: `${name} 上查不到这段视频。只有提交时用的那个 key 看得到它：如果换过 key，换回原来的，再点「再查一次」。`,
    provider_changed: `这段视频当时是要交给 ${name} 的，还没提交视频服务就换了：没有提交，也没有收费。请在视频页重新生成。`,
    overloaded: '这个模型现在太忙了，稍后再试。',
    network: `连不上 ${name}。`,
    upstream: `${name} 出错了。`,
    bad_request: `${name} 不接受这次请求。`,
    // With a detail, the line under this one says what came instead of a clear answer: an unclear one,
    // none in time, or a broken connection. Without (this app restarted mid-create, or Venice), nothing is known.
    submit_unknown: pid !== 'venice' && job.progress?.detail ? `提交后没有得到明确的答复，不确定 ${name} 有没有收下这段视频。`
      : `提交没有得到答复（服务重启了，或者连接断了），不确定 ${name} 有没有收到。`,
    // Either service still has it: Venice's copy is only deleted once the file is on disk here.
    download_failed: `成片没能完整存下来。它还在 ${name} 上，不会再收费：点「再查一次」重新下载。`,
    provider_unavailable: '这段视频交给了另一个视频服务，这个版本不认识它。',
    frame_missing: '首帧图片已经删除了。',
    model_unavailable: '这个模型现在不可用。',
    guard: job.progress?.guard || '这里不生成任何包含未成年人的图片或视频。',
    post_gone: '这条帖子已经删除了。',
    empty_draft: '文案写手什么也没写出来，再试一次。',
  };
  return T[c] || '出错了。';
}

// ── icons (from the mock) ────────────────────────────────────────────────
export const ICON = {
  write: '<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/></svg>',
  image: '<svg viewBox="0 0 24 24"><rect x="3.5" y="4.5" width="17" height="15" rx="3"/><circle cx="9" cy="10" r="1.6"/><path d="M4 17l5-4.5 4 3.5 3-2.5 4 3.5"/></svg>',
  video: '<svg viewBox="0 0 24 24"><rect x="3.5" y="5.5" width="17" height="13" rx="3"/><path d="M10.5 9.5v5l4-2.5-4-2.5z"/></svg>',
  library: '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="7" height="7" rx="1.8"/><rect x="13" y="4" width="7" height="7" rx="1.8"/><rect x="4" y="13" width="7" height="7" rx="1.8"/><rect x="13" y="13" width="7" height="7" rx="1.8"/></svg>',
  eye: '<svg viewBox="0 0 24 24"><path d="M2.5 12s3.5-6.5 9.5-6.5S21.5 12 21.5 12s-3.5 6.5-9.5 6.5S2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/></svg>',
  settings: '<svg viewBox="0 0 24 24"><path d="M4 7h10M18 7h2M4 17h2M10 17h10"/><circle cx="16" cy="7" r="2"/><circle cx="8" cy="17" r="2"/></svg>',
  lock: '<svg viewBox="0 0 24 24"><rect x="5" y="10.5" width="14" height="9.5" rx="2.5"/><path d="M8.5 10.5V8a3.5 3.5 0 017 0v2.5"/></svg>',
  logout: '<svg viewBox="0 0 24 24"><path d="M14 4.5h3.5a2.5 2.5 0 012.5 2.5v10a2.5 2.5 0 01-2.5 2.5H14"/><path d="M10 8l-4 4 4 4M6 12h9.5"/></svg>',
  publish: '<svg viewBox="0 0 24 24"><path d="M21 3L10 14"/><path d="M21 3l-7 18-4-7-7-4 18-7z"/></svg>',
  up: '<svg viewBox="0 0 24 24"><path d="M12 19V5M6 11l6-6 6 6"/></svg>',
  stop: '<svg viewBox="0 0 24 24"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>',
  play: '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>',
  move: '<svg viewBox="0 0 24 24"><path d="M9 7v10l8-5-8-5z"/></svg>',
  back: '<svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg>',
  down: '<svg viewBox="0 0 24 24" style="width:14px;height:14px"><path d="M6 9l6 6 6-6"/></svg>',
};

export const ring = (frac, cloud, spin) => {
  const off = 138.2 * (1 - Math.max(0.03, Math.min(1, frac || 0)));
  return `<svg class="ring${cloud ? ' cloud' : ''}${spin ? ' spin' : ''}" viewBox="0 0 50 50"><circle class="bg" cx="25" cy="25" r="22"/><circle class="fg" cx="25" cy="25" r="22" style="stroke-dashoffset:${off}"/></svg>`;
};

/** Start a download with a link that is in the page, so that app.js sees the click: it has a stream to reopen. */
export function download(url, filename = '') {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
}

export function debounce(fn, ms) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

export function autoGrow(ta, max = 240) {
  ta.style.height = 'auto';
  ta.style.height = `${Math.min(max, ta.scrollHeight)}px`;
}
