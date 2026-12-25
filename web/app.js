// Boot: shell, routing, the SSE stream, status pill, task panel, login and the first-run notice.
import { $, $$, h, raw, put, api, setAuthHandler, ICON, ACCESS_LOGOUT, clock, leftText, spoken, money, jobError } from './util.js';
import { S, on, fire, upsertJob, active, recent, localQueue, localRunning, cloudRunning, queueEtas, imageRemaining, imageFraction, statusInfo, videoElapsed, textModelName, keySet, spend, startsIn, isRemote, localWord, remoteInfo, accessMode } from './store.js';
import { openDialog, toast } from './ui.js';
import { provider, providerName } from './provider.js';
import { VIEWS, parseHash, go } from './nav.js';
import * as write from './write.js';
import * as image from './image.js';
import * as video from './video.js';
import * as library from './library.js';
import * as publish from './publish.js';
import * as settings from './settings.js';

const modules = { write, image, video, library, publish, settings };
let pointerDown = false;
addEventListener('pointerdown', () => { pointerDown = true; }, true);
// A touch that turns into a scroll ends with pointercancel and never gets its pointerup.
for (const type of ['pointerup', 'pointercancel']) addEventListener(type, () => { pointerDown = false; setTimeout(refreshLive, 0); }, true);

// ── shell ────────────────────────────────────────────────────────────────
function buildShell() {
  $('#rail').innerHTML = String(h`
    <div class="logo" title="暗房"><i></i></div>
    <a href="#write" data-nav="write">${raw(ICON.write)}写作</a>
    <a href="#image" data-nav="image">${raw(ICON.image)}图片</a>
    <a href="#video" data-nav="video">${raw(ICON.video)}视频</a>
    <a href="#library" data-nav="library">${raw(ICON.library)}图库</a>
    <a href="#publish" data-nav="publish">${raw(ICON.publish)}发布</a>
    <div class="grow"></div>
    <button data-act="blur" title="模糊缩略图">${raw(ICON.eye)}模糊</button>
    <a href="#settings" data-nav="settings">${raw(ICON.settings)}设置</a>
    <button data-act="lock" title="锁定">${raw(ICON.lock)}锁定</button>
    <a href="${ACCESS_LOGOUT}" data-act="logout" title="退出 Google 登录" hidden>${raw(ICON.logout)}退出</a>`);
  $('#tabbar').innerHTML = String(h`
    <a href="#write" data-nav="write">${raw(ICON.write)}写作</a>
    <a href="#image" data-nav="image">${raw(ICON.image)}图片</a>
    <a href="#video" data-nav="video">${raw(ICON.video)}视频</a>
    <a href="#library" data-nav="library">${raw(ICON.library)}图库</a>
    <a href="#publish" data-nav="publish">${raw(ICON.publish)}发布</a>`);
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act="blur"], [data-act="lock"], [data-sheet]');
    if (!b) return;
    if (b.dataset.act === 'blur') toggleBlur();
    else if (b.dataset.act === 'lock') lockNow();
    else if (b.hasAttribute('data-sheet')) {
      // "有 1 条该发了" jumps to 发布; everything else opens the task sheet (phone).
      const s = statusInfo();
      if (s.view && document.body.dataset.view !== s.view) go(s.view);
      else toggleSheet();
    }
  });
  $('#sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet') toggleSheet(false); });
  for (const name of VIEWS) modules[name].init($(`#v-${name}`));
}

async function toggleBlur() {
  const blur = !document.body.classList.contains('blur');
  document.body.classList.toggle('blur', blur);
  try { await api('PUT', '/api/settings', { blur }); } catch { /* the class already changed */ }
}

async function lockNow() {
  try { await api('POST', '/api/auth/lock', {}); } catch { /* the 401 opens the login */ }
  showLogin({ error: 'locked' });
}

function toggleSheet(open) {
  const want = open ?? !document.body.classList.contains('sheet-open');
  document.body.classList.toggle('sheet-open', want);
  if (want) renderSheet();
}

function route() {
  const { view, param } = parseHash();
  document.body.dataset.view = view;
  for (const a of $$('[data-nav]')) a.classList.toggle('on', a.dataset.nav === view);
  toggleSheet(false);
  modules[view].show?.(param);
  refreshLive(true);
}

// ── status pill and task panel (design §3.1) ─────────────────────────────
export function statusHtml() {
  const s = statusInfo();
  return h`<span class="dot ${s.dot === 'local' ? '' : s.dot}"></span>${s.text}`;
}

function localCard() {
  const lr = localRunning();
  if (lr?.kind === 'image') {
    const p = lr.progress || {};
    const gen = p.phase === 'generating';
    const t = gen ? `出图中 · 第 ${p.step} / ${p.total} 步` : p.phase === 'remote_queued' ? '排队中（模型机忙）' : p.phase === 'unloading' ? '正在卸载文字模型…' : '正在加载图片模型…';
    const elapsed = Date.now() + S.skew - (lr.started_at || Date.now());
    const frac = gen ? imageFraction(lr) : 0;
    return h`<div class="card"><div class="t"><span class="dot"></span><span class="tx">${t}</span></div>
      <div class="d">${lr.params.width}×${lr.params.height} · 已 ${clock(elapsed)} · ${leftText(imageRemaining(lr))}</div>
      <div class="bar"><i style="width:${Math.round(frac * 100)}%"></i></div></div>`;
  }
  if (lr) {
    const p = lr.progress || {};
    const what = lr.kind === 'chat' ? `回复中 · ${lr.label}` : `写${lr.label}中`;
    const t = p.phase === 'loading' ? '正在加载文字模型…' : what;
    const d = p.phase === 'loading' ? `${textModelName()} · 约 7 秒` : `${localWord()}${p.rate ? ` · ${p.rate} 字/秒` : ''}`;
    return h`<div class="card"><div class="t"><span class="dot"></span><span class="tx">${t}</span></div><div class="d">${d}</div></div>`;
  }
  const r = remoteInfo();
  if (r) {
    const l = S.state.local;
    const d = l.gateway === 'down' ? '连不上模型网关，写作和图片暂时不可用' : `文字${l.text_online ? '在线' : '离线'} · 图片${l.image_online ? '在线' : '离线'}`;
    return h`<div class="card"><div class="t"><span class="dot${r.online ? '' : ' idle'}"></span>${r.text}</div><div class="d">${d}</div></div>`;
  }
  if (S.state?.local?.text_loaded) {
    return h`<div class="card"><div class="t"><span class="dot"></span>文字模型已加载</div><div class="d">${textModelName()} · 空闲 5 分钟后自动卸载</div></div>`;
  }
  const down = S.state?.local?.ollama === 'down';
  return h`<div class="card"><div class="t"><span class="dot idle"></span>空闲</div><div class="d">${down ? 'Ollama 没有在运行，写作暂时不可用' : '没有加载模型'}</div></div>`;
}

function cloudCard() {
  const { spent, budget } = spend();
  const { name } = provider();
  const vids = cloudRunning();
  if (vids.length) {
    const v = vids[0];
    const el = videoElapsed(v);
    const avg = v.progress?.average_ms;
    const frac = Math.min(0.97, Math.max(avg ? el / avg : 0, v.progress?.percent ? v.progress.percent / 100 : 0));
    // A video still being collected says where it was sent: that may not be the provider in use now (design §5.4).
    return h`<div class="card"><div class="t"><span class="dot cloud"></span>${providerName(v.params?.provider)} · 生成中${vids.length > 1 ? ` ${vids.length} 段` : ''}</div>
      <div class="d">已 ${clock(el)}${avg ? ` · 通常 ${clock(avg)}` : ''} · 本月 ${money(spent)} / ${money(budget)}</div>
      <div class="bar cloud"><i style="width:${Math.round(frac * 100)}%"></i></div></div>`;
  }
  if (!keySet()) return h`<div class="card"><div class="t"><span class="dot idle"></span>${name} · 未配置</div><div class="d">填入 API key 后可用 · <a href="#settings">去设置</a></div></div>`;
  return h`<div class="card"><div class="t"><span class="dot cloud"></span>${name}</div><div class="d">本月 ${money(spent)} / 预算 ${money(budget)}</div></div>`;
}

const kindLabel = (j) => ({ chat: j.status === 'running' ? '回复中' : '回复', draft: j.label, image: '图片', video: '视频' }[j.kind]);
const thumbOf = (j) => (j.thumb_asset ? h`<div class="th ph media"><img src="/media/${j.thumb_asset}/thumb" alt="" loading="lazy" data-fallback="remove"></div>` : h`<div class="th"></div>`);

function jobRow(j, etas) {
  const title = j.kind === 'draft' ? j.label : `${kindLabel(j)} · ${j.label}`;
  let d = '';
  let x = '';
  if (j.status === 'running') {
    const where = localWord();
    if (j.kind === 'image') d = j.progress?.phase === 'generating' ? `${where} · 第 ${j.progress.step}/${j.progress.total} 步 · ${leftText(imageRemaining(j))}` : j.progress?.phase === 'remote_queued' ? '排队中（模型机忙）' : `${where} · 正在加载图片模型…`;
    else if (j.kind === 'video') d = `云端 · 生成中 · ${money(j.quote_usd)}`;
    else d = j.progress?.phase === 'loading' ? `${where} · 正在加载文字模型…` : `${where}${j.progress?.rate ? ` · ${j.progress.rate} 字/秒` : ''}`;
    if (j.lane === 'local') x = j.kind === 'image' ? '取消' : '停止';
  } else if (j.status === 'queued') {
    if (j.lane === 'local') {
      const lr = localRunning();
      const eta = etas.get(j.id) || 0;
      d = j.kind !== 'image' && lr?.kind === 'image' ? '排队 · 出图后回复' : `排队 · ${startsIn(eta)}`;
    } else d = j.paid ? '云端 · 再查一次' : '排队 · 云端';
    if (!(j.lane === 'cloud' && j.paid)) x = '取消';
  } else if (j.status === 'done') {
    const dur = j.started_at && j.finished_at ? j.finished_at - j.started_at : 0;
    d = j.kind === 'video' ? `完成 · ${money(j.quote_usd)}` : j.kind === 'image' ? `完成 · ${spoken(j.progress?.elapsed_ms || dur)}` : '完成';
  } else if (j.status === 'failed') d = `失败 · ${jobError(j)}`;
  else d = '已取消';
  return h`<button class="job" data-job="${j.id}">${thumbOf(j)}<div class="tx"><div class="t">${title}</div><div class="d${j.status === 'failed' ? ' bad' : ''}">${d}</div></div>${x ? h`<span class="x" data-cancel="${j.id}">${x}</span>` : ''}</button>`;
}

export function panelHtml() {
  const etas = queueEtas();
  const lr = localRunning();
  const live = [...(lr ? [lr] : []), ...localQueue(), ...active().filter((j) => j.lane === 'cloud')];
  const done = recent(20);
  return h`<h2>${localWord()}</h2>${localCard()}<h2>云端</h2>${cloudCard()}<h2>任务</h2>
    <div>${live.map((j) => jobRow(j, etas))}${done.map((j) => jobRow(j, etas))}${!live.length && !done.length ? h`<div class="empty-note">还没有任务。点了生成就可以走开，结果会进图库。</div>` : ''}</div>`;
}

async function onPanelClick(e) {
  const c = e.target.closest('[data-cancel]');
  if (c) {
    e.stopPropagation();
    try { await api('DELETE', `/api/jobs/${c.dataset.cancel}`); } catch (err) { toast(err.message, true); }
    return;
  }
  const row = e.target.closest('[data-job]');
  if (!row) return;
  const j = S.jobs.get(row.dataset.job);
  if (!j) return;
  toggleSheet(false);
  if (j.kind === 'chat') go('write', j.chat_id);
  else if (j.kind === 'draft' && j.params?.kind === 'caption') go('publish', j.params.post_id);
  else if (j.kind === 'draft') go(j.params?.kind === 'motion' ? 'video' : 'image');
  else if (j.status === 'done' && j.asset_id) go('library', j.asset_id);
  else go(j.kind === 'video' ? 'video' : 'image');
}

function renderSheet() {
  const el = $('#sheet-in');
  el.innerHTML = String(h`<div class="grab"></div><div data-panel-sheet>${panelHtml()}</div>
    <div class="tools"><button class="btn" data-act="blur">模糊</button><a class="btn" href="#settings">设置</a>${accessMode() ? h`<a class="btn" href="${ACCESS_LOGOUT}">退出</a>` : S.state?.auth?.password_set ? h`<button class="btn" data-act="lock">锁定</button>` : ''}</div>`);
  el.onclick = onPanelClick;
}

/** Re-render everything that moves with time or jobs; skipped while a press is in progress. */
export function refreshLive(force = false) {
  if (pointerDown && !force) return;
  const status = String(statusHtml());
  for (const el of $$('[data-status]')) if (el.offsetParent) put(el, status);
  for (const el of $$('[data-panel]')) {
    if (!el.offsetParent) continue;
    if (!el.onclick) el.onclick = onPanelClick;
    put(el, panelHtml());
  }
  if (document.body.classList.contains('sheet-open')) {
    const p = $('[data-panel-sheet]');
    if (p) put(p, panelHtml());
  }
  const lockBtn = $('#rail [data-act="lock"]');
  if (lockBtn) lockBtn.hidden = accessMode() || !S.state?.auth?.password_set;
  const logoutBtn = $('#rail [data-act="logout"]');
  if (logoutBtn) logoutBtn.hidden = !accessMode();
}

// ── live stream ─────────────────────────────────────────────────────────
// The server says something at least every 10 s (a `ping` when nothing else happens). A longer
// silence is a connection that died without an error: WebKit drops it that way when a download starts
// (to it, the page is being left) and after a spell in the background. Nothing reconnects by itself
// then, so the page opens a new stream, and the snapshot it starts with catches everything up.
const PING_MS = 10000;
const STALE_MS = 25000;
let es = null;
let retryTimer = null;
let downloadTimer = null;
let heard = 0;
function connect() {
  disconnect();
  heard = Date.now();
  const src = new EventSource('/api/events');
  es = src;
  const listen = (type, fn) => src.addEventListener(type, (e) => { heard = Date.now(); fn(JSON.parse(e.data)); });
  listen('snapshot', (d) => {
    const before = S.jobs;
    S.state = d.state;
    S.skew = d.state.now - Date.now();
    S.settings = d.settings;
    S.jobs = new Map(d.jobs.map((j) => [j.id, j]));
    S.connected = true;
    document.body.classList.toggle('blur', !!d.settings.blur);
    hideLogin();
    fire('snapshot', d);
    // The views act on a job changing status. What changed while the stream was away gets its event now.
    for (const j of d.jobs) {
      const prev = before.get(j.id);
      if (prev && prev.status !== j.status) fire('job', { job: j, prev });
    }
    fire('jobs');
    refreshLive(true);
    maybeNotice();
  });
  listen('state', (d) => {
    S.state = d;
    S.skew = S.state.now - Date.now();
    fire('state', S.state);
    refreshLive();
  });
  listen('job', (j) => {
    const prev = S.jobs.get(j.id);
    upsertJob(j);
    fire('job', { job: j, prev });
    refreshLive();
  });
  listen('token', (d) => fire('token', d));
  listen('asset', (d) => fire('asset', d));
  listen('post', (d) => fire('post', d));
  listen('ping', (d) => { S.skew = d.now - Date.now(); });
  src.onerror = () => {
    S.connected = false;
    if (src.readyState === EventSource.CLOSED) {
      clearTimeout(retryTimer);
      retryTimer = setTimeout(async () => {
        try { await api('GET', '/api/state'); connect(); } catch (err) { if (err.status !== 401 && err.code !== 'access_denied') retryTimer = setTimeout(connect, 3000); }
      }, 500);
    }
  };
}
/** Close the stream and call off whatever was about to reopen it. */
function disconnect() {
  es?.close();
  es = null;
  clearTimeout(retryTimer);
  clearTimeout(downloadTimer);
}
function checkStream(limit = STALE_MS) {
  if (es && Date.now() - heard > limit) connect();
}
// Back in view: one missed ping is reason enough.
document.addEventListener('visibilitychange', () => { if (!document.hidden) checkStream(PING_MS + 2000); });
// A download starting, by a link or by util.js's download(): the stream is about to be dropped, or
// already has been. One new stream after the last of a batch, not one per file.
document.addEventListener('click', (e) => {
  if (!es || !e.target.closest?.('a[download]')) return;
  clearTimeout(downloadTimer);
  downloadTimer = setTimeout(connect, 1500);
}, true);

// ── login (design §8) ────────────────────────────────────────────────────
let loginEl = null;
function showLogin(data = {}) {
  disconnect();
  if (loginEl) return;
  const onMac = data.error === 'locked' || data.local === true;
  const wrap = document.createElement('div');
  wrap.className = 'overlay login';
  wrap.innerHTML = String(h`<form class="dialog">
    <div class="logo"><i></i></div>
    <h3>暗房</h3>
    <p>${data.password_set === false ? '这台 Mac 还没有设口令，局域网访问不可用。' : '输入口令继续。'}</p>
    <input class="field small" type="password" autocomplete="current-password" placeholder="口令" required>
    <p class="err" hidden></p>
    <button class="btn primary" type="submit" style="justify-content:center">进入</button>
    ${onMac ? '' : h`<p class="note">${location.protocol === 'https:' ? '经 HTTPS 访问。' : '传输不加密，只在信任的网络里打开。'}</p>`}</form>`);
  $('form', wrap).onsubmit = async (e) => {
    e.preventDefault();
    const err = $('.err', wrap);
    try {
      await api('POST', '/api/auth/login', { password: $('input', wrap).value });
      hideLogin();
      connect();
    } catch (ex) {
      err.textContent = ex.message || '口令不对。';
      err.hidden = false;
      $('input', wrap).select();
    }
  };
  document.body.append(wrap);
  loginEl = wrap;
  setTimeout(() => $('input', wrap)?.focus(), 30);
}
function hideLogin() { loginEl?.remove(); loginEl = null; }

/** Cloudflare Access mode: the sign-in ran out or no longer passes. Access itself signs people in again. */
function showAccessGone() {
  disconnect();
  if (loginEl) return;
  const wrap = document.createElement('div');
  wrap.className = 'overlay login';
  wrap.innerHTML = String(h`<div class="dialog">
    <div class="logo"><i></i></div>
    <h3>暗房</h3>
    <p>Google 登录已过期。重新打开暗房，用 Google 再登录一次。</p>
    <button class="btn primary" data-reload style="justify-content:center">重新打开</button>
    <p class="note"><a href="${ACCESS_LOGOUT}">换个账号</a></p></div>`);
  $('[data-reload]', wrap).onclick = () => location.reload();
  document.body.append(wrap);
  loginEl = wrap;
}
setAuthHandler((data) => (accessMode() || String(data?.error || '').startsWith('access_') ? showAccessGone() : showLogin(data || {})));

// ── first run: set the password before anything else ─────────────────────
let setupEl = null;
function maybeSetup() {
  if (accessMode()) return false; // no password in Cloudflare Access mode
  if (S.state?.auth?.password_set || setupEl) return !!setupEl;
  const min = S.state?.auth?.public_mode ? 12 : 6;
  const wrap = document.createElement('div');
  wrap.className = 'overlay login';
  wrap.innerHTML = String(h`<form class="dialog">
    <div class="logo"><i></i></div>
    <h3>先设一个口令</h3>
    <p>以后每次打开暗房都要输入它，这台 Mac 上也一样。至少 ${min} 位。</p>
    <input class="field small" type="password" data-p1 autocomplete="new-password" placeholder="口令" required>
    <input class="field small" type="password" data-p2 autocomplete="new-password" placeholder="再输一次" required style="margin-top:8px">
    <p class="err" hidden></p>
    <button class="btn primary" type="submit" style="justify-content:center">保存并进入</button></form>`);
  $('form', wrap).onsubmit = async (e) => {
    e.preventDefault();
    const err = $('.err', wrap);
    const p1 = $('[data-p1]', wrap).value;
    const fail = (msg) => { err.textContent = msg; err.hidden = false; };
    if (p1.length < min) return fail(`口令至少 ${min} 位。`);
    if (p1 !== $('[data-p2]', wrap).value) return fail('两次输入不一样。');
    try {
      await api('PUT', '/api/settings/password', { password: p1 });
      wrap.remove();
      setupEl = null;
      connect(); // the old stream was closed when the password signed everyone out
    } catch (ex) { fail(ex.message || '没有保存成功。'); }
  };
  document.body.append(wrap);
  setupEl = wrap;
  setTimeout(() => $('[data-p1]', wrap)?.focus(), 30);
  return true;
}

// ── first-run notice (design §6.5) ───────────────────────────────────────
let noticeShown = false;
function maybeNotice() {
  if (maybeSetup()) return;
  if (noticeShown || S.settings.onboarded) return;
  noticeShown = true;
  openDialog({
    cls: 'notice', dismiss: false,
    title: '开始之前',
    body: h`<p>暗房有两条写进程序的规则，没有开关：</p>
      <ul><li><b>不涉及未成年人。</b>图片和视频的提示词里只要出现未成年人就会被拒绝，不分场景。</li>
      <li><b>不涉及真实的人。</b>不能上传外部图片；写作模型不写真实、可辨认的人。</li></ul>
      <p>${isRemote() ? '文字和图片在你自己的模型机上生成。' : '文字和图片始终在这台 Mac 上生成。'}<b>视频这一步会把首帧图片和动作描述发给第三方（${provider().name}）</b>，按次计费。</p>`,
    actions: [{ label: '知道了', kind: 'primary', onClick: () => api('PUT', '/api/settings', { onboarded: true }).then((r) => { S.settings = r.settings; }).catch(() => {}) }],
  });
}

// Thumbnails that fail to load: a video falls back to its own first frame, others disappear.
// (Inline onerror handlers are blocked by the Content-Security-Policy.)
document.addEventListener('error', (e) => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement)) return;
  if (img.dataset.fallback === 'video' && img.dataset.src) {
    const v = document.createElement('video');
    Object.assign(v, { className: 'cover', muted: true, preload: 'metadata', src: `${img.dataset.src}#t=0.1` });
    img.replaceWith(v);
  } else if (img.dataset.fallback === 'remove') img.remove();
}, true);

// ── boot ────────────────────────────────────────────────────────────────
buildShell();
addEventListener('hashchange', route);
route();
connect();
setInterval(() => { checkStream(); fire('tick'); refreshLive(); }, 1000);
on('asset', () => refreshLive());
