// 视频 (design §3.4, §5.4): first frame from the library only, motion prompt, the provider's model, live quote.
import { $, h, raw, put, api, ICON, ring, clock, spoken, money, secs, jobError, autoGrow, download } from './util.js';
import { S, on, active, recent, videoElapsed, keySet, spend, accessMode } from './store.js';
import { provider, providerName, keySteps, keyTestText, resendNote, topupUrl, topupNote } from './provider.js';
import { toast, openMenu, confirmBox } from './ui.js';
import { go } from './nav.js';
import { createFeed } from './feed.js';
import { confirmDelete } from './detail.js';

let root;
let frames = [];
let selected = null; // asset id | 'none'
let catalog = null;
let catalogError = null;
const choice = { i2v: null, t2v: null, duration: null, resolution: null, audio: true, aspect: '9:16' };
let quote = { value: null, loading: false, seq: 0, error: null };
let draftJob = null;
let draftText = '';
let feed;
let local = true;
let publicMode = false;
let submitting = false;
const dismissed = new Set(JSON.parse(localStorage.getItem('darkroom.dismissed-v') || '[]'));
const playing = new Set();

export function init(section) {
  root = section;
  root.innerHTML = String(h`
    <div class="page">
      <div class="head"><h1>视频</h1><span class="sub" data-provider-sub></span><span class="sp"></span><button class="status" data-status data-sheet></button></div>
      <div class="body"><div class="maker">
        <div class="form">
          <div class="label">首帧（来自图库）</div>
          <div class="frames" data-frames></div>
          <div class="label">动作描述（英文）<span class="sp"></span><button data-act="draft"><span class="dot"></span><span data-draft-label>让 Rocinante 写</span></button></div>
          <textarea class="field mono" rows="3" data-prompt placeholder="she slowly turns her head toward the window, rain streaks down the glass, the camera pushes in gently"></textarea>
          <p class="err" data-err hidden style="margin-top:8px"></p>
          <div data-model-part></div>
          <div class="end" data-end></div>
        </div>
        <div class="results"><div class="grid" data-grid></div><div class="more-sentinel" data-more></div></div>
      </div></div>
    </div>
    <aside class="side" data-panel></aside>`);
  const prompt = $('[data-prompt]', root);
  prompt.addEventListener('input', () => { autoGrow(prompt, 240); $('[data-err]', root).hidden = true; renderEnd(); });
  root.addEventListener('click', onClick);
  feed = createFeed({ kind: 'video', onChange: renderGrid });
  feed.observe($('[data-more]', root));
  on('job', ({ job, prev }) => onJob(job, prev));
  on('token', (t) => {
    if (t.job_id !== draftJob) return;
    draftText += t.delta;
    prompt.value = draftText;
    autoGrow(prompt, 240);
  });
  on('tick', () => { if (root.offsetParent) renderLive(); });
  on('state', () => { syncProvider(); if (root.offsetParent) { renderSub(); renderEnd(); } });
  on('snapshot', () => { syncProvider(); if (root.offsetParent) renderAll(); });
  on('asset', (d) => {
    if (d.asset?.kind !== 'image' || d.updated) return;
    frames.unshift(d.asset);
    // Where a first frame is required, the first picture to arrive becomes it.
    const before = selected;
    settleFrame();
    renderFrames();
    if (selected !== before) { renderModelPart(); renderEnd(); requote(); }
  });
}

export async function show(param) {
  api('GET', '/api/settings').then((r) => { local = r.local; publicMode = !!r.public_mode; renderEnd(); }).catch(() => {});
  await loadFrames(param);
  if (!catalog) await loadCatalog();
  if (!feed.items.length && !feed.done) feed.loadMore();
  renderAll();
  requote();
}

async function loadFrames(param) {
  try { frames = (await api('GET', '/api/assets?kind=image&limit=12')).items; } catch { frames = []; }
  if (param === 'none') selected = 'none';
  else if (param) {
    if (!frames.some((f) => f.id === param)) {
      try { frames.unshift((await api('GET', `/api/assets/${param}`)).asset); } catch { /* deleted */ }
    }
    selected = frames.some((f) => f.id === param) ? param : selected;
  }
  if (!selected || (selected !== 'none' && !frames.some((f) => f.id === selected))) selected = frames[0]?.id || 'none';
  settleFrame();
}

/** Text to video is the provider's to offer. Without it "no first frame" is not a choice. */
const t2v = () => provider().text_to_video !== false;
function settleFrame() {
  if (!t2v() && selected === 'none' && frames.length) selected = frames[0].id;
}

async function loadCatalog() {
  try {
    catalog = await api('GET', '/api/video/models');
    catalogError = null;
    const d = catalog.defaults;
    choice.duration = d.duration;
    choice.resolution = d.resolution;
  } catch (e) {
    catalogError = e.message;
  }
}

/**
 * The models, their prices and what the notice says belong to one provider. A page left open while the
 * server was restarted with the other one drops all of it and reads the new provider's (design §5.4).
 */
let syncing = false;
async function syncProvider() {
  if (syncing || !catalog?.provider || !S.state || catalog.provider === provider().id) return;
  syncing = true;
  catalog = null;
  choice.i2v = null;
  choice.t2v = null;
  quote = { value: null, loading: false, seq: quote.seq + 1, error: null };
  renderAll();
  await loadCatalog();
  syncing = false;
  renderAll();
  requote();
}

const mode = () => (selected === 'none' && t2v() ? 't2v' : 'i2v');
/** The first frame an image-to-video model would get, if one is chosen. */
const frameId = () => (selected && selected !== 'none' ? selected : null);
const models = () => (catalog?.models || []).filter((m) => m.model_type === (mode() === 'i2v' ? 'image-to-video' : 'text-to-video'));
function model() {
  const list = models();
  const want = choice[mode()] || (mode() === 'i2v' ? catalog?.defaults.i2v : catalog?.defaults.t2v);
  return list.find((m) => m.id === want) || list[0] || null;
}
/** Keep duration and resolution valid for the chosen model. */
function settle() {
  const m = model();
  if (!m) return;
  if (!m.durations.includes(choice.duration)) choice.duration = m.default_duration;
  if (m.resolutions.length && !m.resolutions.includes(choice.resolution)) choice.resolution = m.default_resolution;
  if (m.aspect_ratios.length && !m.aspect_ratios.includes(choice.aspect)) choice.aspect = m.aspect_ratios.includes('9:16') ? '9:16' : m.aspect_ratios[0];
}

/** Long duration lists (5–15 s in 1 s steps) show 5 / 10 / 15 plus the current one; the rest sit in a menu. */
function shownDurations(m) {
  if (m.durations.length <= 5) return m.durations;
  const n = (d) => Number(secs(d));
  const keep = m.durations.filter((d, i) => i === 0 || i === m.durations.length - 1 || n(d) % 5 === 0 || d === choice.duration);
  return keep.length <= 5 ? keep : m.durations.slice(0, 5);
}

/** `relayed` (design §5.4): through the provider to its upstream, and the clip stays with the provider for a while. */
function privacyTag(m) {
  if (m.privacy === 'private') return h`<span class="tag">不留存</span>`;
  if (m.privacy !== 'relayed') return h`<span class="tag warn">匿名转发</span>`;
  const days = provider().retention_days;
  return h`<span class="tag warn">${days ? `成片留存 ${days} 天` : '经上游转发'}</span>`;
}

function renderAll() { settleFrame(); renderSub(); renderFrames(); renderModelPart(); renderEnd(); renderGrid(); }

function renderSub() {
  $('[data-provider-sub]', root).textContent = S.state ? `${provider().name} API` : '';
}

function renderFrames() {
  put($('[data-frames]', root), h`${frames.map((f) => h`<button class="tile ph media${selected === f.id ? ' sel' : ''}" data-frame="${f.id}" style="aspect-ratio:${f.width}/${f.height}" title="${f.width}×${f.height}"><img src="${f.thumb}" alt="" loading="lazy"></button>`)}
    ${t2v() ? h`<button class="none${selected === 'none' ? ' sel' : ''}" data-frame="none">不用<br>首帧</button>`
      : frames.length ? '' : h`<p class="note">图库里还没有图片。${provider().name} 只做图生视频：先去<a href="#image">图片</a>做一张，再回来选它做首帧。</p>`}`);
}

function renderModelPart() {
  const el = $('[data-model-part]', root);
  if (catalogError) { el.innerHTML = String(h`<div class="label">模型</div><p class="err">${catalogError}</p><button class="btn" data-act="reload-catalog" style="margin-top:8px">再试一次</button>`); return; }
  if (!catalog) { el.innerHTML = String(h`<div class="label">模型</div><p class="note">正在读取 ${provider().name} 的模型目录…</p>`); return; }
  settle();
  const m = model();
  if (!m) { el.innerHTML = String(h`<div class="label">模型</div><p class="note">目录里没有可用的${mode() === 'i2v' ? '图生视频' : '文生视频'}模型。</p>`); return; }
  el.innerHTML = String(h`
    <div class="label">模型</div>
    <button class="field select" data-act="models" style="padding:9px 12px"><span class="nm">${m.name}</span><span class="tag">成人内容可用</span><span class="hide-s">${privacyTag(m)}</span><span style="color:var(--text-3)">⌄</span></button>
    <div class="row" style="margin-top:12px">${shownDurations(m).map((d) => h`<button class="chip${choice.duration === d ? ' on' : ''}" data-dur="${d}">${secs(d)} 秒</button>`)}${shownDurations(m).length < m.durations.length ? h`<button class="chip" data-act="more-durations">其他时长 ⌄</button>` : ''}</div>
    ${m.resolutions.length ? h`<div class="row" style="margin-top:8px">${m.resolutions.map((r) => h`<button class="chip${choice.resolution === r ? ' on' : ''}" data-res="${r}">${r}</button>`)}</div>` : ''}
    ${mode() === 't2v' && m.aspect_ratios.length ? h`<div class="row" style="margin-top:8px">${m.aspect_ratios.map((r) => h`<button class="chip${choice.aspect === r ? ' on' : ''}" data-aspect="${r}">${r}</button>`)}</div>` : ''}
    ${m.audio_configurable ? h`<div class="row" style="margin-top:8px"><button class="chip${choice.audio ? ' on' : ''}" data-act="audio">声音${choice.audio ? ' ✓' : ''}</button></div>` : ''}`);
}

function outText(m) {
  const what = mode() === 'i2v' ? '首帧图片和动作描述' : '动作描述';
  if (m.privacy === 'relayed') {
    const p = provider();
    const up = m.upstream?.length ? `（现在是 ${m.upstream.map(providerName).join('、')}）` : '';
    const kept = p.retention_days ? `成片会在 ${p.name} 上保留 ${p.retention_days} 天才删除，暗房下载之后也没法提前删。` : '';
    return `这一步会离开本机：${what}会发给 ${p.name}，再由它转给上游的模型服务${up}，两边都看得到内容。${kept}文字和图片始终在本机生成。`;
  }
  const keep = m.privacy === 'private' ? '所选模型不留存内容。' : 'Venice 会匿名转发给模型厂商，厂商看得到内容，并可能留存。';
  return `这一步会离开本机：${what}会发给 Venice，${keep}文字和图片始终在本机生成。`;
}

let lastEnd = '';
function renderEnd() {
  const el = $('[data-end]', root);
  if (!el) return;
  // Re-rendering must not eat a key that is being typed.
  const keyInput = $('[data-key]', el);
  const keyVal = keyInput?.value || '';
  const hadFocus = keyInput && document.activeElement === keyInput;
  if (!paintEnd(el)) return;
  const k2 = $('[data-key]', el);
  if (k2 && keyVal) { k2.value = keyVal; if (hadFocus) k2.focus(); }
}

/** Returns true when the DOM was replaced. */
function paintEnd(el) {
  const m = catalog ? model() : null;
  const { spent, budget } = spend();
  const priceRow = h`<div class="price"><span>本次 <b>${quote.loading ? '报价中…' : quote.value !== null ? money(quote.value) : '—'}</b></span><span>本月 ${money(spent)} / 预算 ${money(budget)}</span></div>`;
  const set = (html) => {
    const str = String(html);
    if (str === lastEnd) return false;
    lastEnd = str;
    el.innerHTML = str;
    return true;
  };
  // Which provider, and whether it has a key, is not known until the first state arrives.
  if (!S.state) return set('');
  if (!keySet()) {
    return set(h`${m ? priceRow : ''}
      <div class="setup card">
        <div class="t"><span class="dot cloud"></span>视频要用 ${provider().name} 的 API，还没有填 key</div>
        <ol>${keySteps()}<li>${publicMode ? h`在<a href="#settings">设置</a>里粘贴，${accessMode() ? '登录超过 10 分钟要先重新用 Google 验证' : '要再输一次当前口令'}；只保存在服务器上` : '粘贴到这里，只保存在这台 Mac 上'}</li></ol>
        ${local && !publicMode ? h`<div class="row" style="flex-wrap:nowrap"><input class="field small" type="password" data-key placeholder="粘贴 API key" autocomplete="off" style="flex:1;min-width:0"><button class="btn" data-act="save-key">保存并测试</button></div>`
          : publicMode ? '' : h`<p class="note">保存 key 只能在这台 Mac 上操作。</p>`}
        <p class="note" style="margin-top:10px">写作和图片不需要它，照常可用。</p>
      </div>`);
  }
  const prompt = $('[data-prompt]', root).value.trim();
  const ready = m && prompt && quote.value !== null && !quote.loading && !submitting && (mode() === 't2v' || frameId());
  return set(h`
    ${m ? h`<div class="out"><span class="dot cloud"></span><span>${outText(m)}</span></div>` : ''}
    ${priceRow}
    <button class="btn go" data-act="go" ${ready ? '' : 'disabled'}><span class="dot cloud"></span>生成视频 <span>· 云端 · ${quote.value !== null && !quote.loading ? money(quote.value) : '…'}</span></button>
    ${quote.error ? h`<p class="err" style="margin-top:8px">${quote.error}</p>` : ''}`);
}

/** Re-quote after every change of model, duration or resolution; the button waits (design §3.4). */
async function requote() {
  const m = catalog ? model() : null;
  if (!m) { quote = { ...quote, value: null, loading: false }; renderEnd(); return; }
  const seq = ++quote.seq;
  quote.loading = true;
  quote.error = null;
  renderEnd();
  try {
    const r = await api('POST', '/api/video/quote', { model: m.id, duration: choice.duration, resolution: m.resolutions.length ? choice.resolution : undefined, audio: m.audio_configurable ? choice.audio : undefined });
    if (seq !== quote.seq) return;
    quote = { ...quote, value: r.quote, loading: false };
  } catch (e) {
    if (seq !== quote.seq) return;
    quote = { ...quote, value: null, loading: false, error: e.message };
  }
  renderEnd();
}

async function startDraft() {
  if (draftJob) return;
  const text = $('[data-prompt]', root).value.trim();
  try {
    const r = await api('POST', '/api/drafts', { kind: 'motion', asset_id: selected !== 'none' ? selected : undefined, text: text || undefined });
    draftJob = r.job.id;
    draftText = '';
    $('[data-draft-label]', root).textContent = '正在写…';
  } catch (e) {
    const err = $('[data-err]', root); err.textContent = e.message; err.hidden = false;
  }
}

async function submit(overBudgetOk = false) {
  const m = model();
  const prompt = $('[data-prompt]', root).value.trim();
  if (!m || !prompt) return;
  submitting = true;
  renderEnd();
  try {
    await api('POST', '/api/videos', {
      // Whose models and price this page is showing: the server refuses when it is not the one in use.
      provider: catalog.provider || provider().id,
      asset_id: mode() === 'i2v' ? frameId() || undefined : undefined, prompt, model: m.id, duration: choice.duration,
      resolution: m.resolutions.length ? choice.resolution : undefined,
      audio: m.audio_configurable ? choice.audio : undefined,
      aspect_ratio: mode() === 't2v' && m.aspect_ratios.length ? choice.aspect : undefined,
      over_budget_ok: overBudgetOk || undefined,
    });
    root.querySelector('.results').scrollTop = 0;
  } catch (e) {
    if (e.code === 'over_budget') {
      submitting = false;
      if (await confirmBox('超出预算', e.message, '仍要生成')) return submit(true);
    } else if (e.code === 'guard') {
      const err = $('[data-err]', root); err.textContent = e.message; err.hidden = false;
    } else toast(e.message, true);
  } finally {
    submitting = false;
    renderEnd();
  }
}

async function saveKey() {
  const key = $('[data-key]', root)?.value.trim();
  if (!key) return;
  try {
    await api('PUT', '/api/settings/video-key', { key });
    const t = await api('POST', '/api/settings/video-key/test', {});
    if (t.ok) toast(keyTestText(t, { saved: true }));
    else toast(`${keyTestText(t, { saved: true })}${t.code === 'key_invalid' ? '可以在设置里换一个。' : '稍后在设置里再测一次。'}`, true, 6000);
  } catch (e) { toast(e.message, true); }
}

// ── results ─────────────────────────────────────────────────────────────
const tileAr = (j) => {
  const f = j.params?.asset_id && frames.find((x) => x.id === j.params.asset_id);
  if (f) return `${f.width}/${f.height}`;
  const a = j.params?.aspect_ratio;
  return a ? a.replace(':', '/') : '832/1216';
};

function runTile(j) {
  const p = j.progress || {};
  if (j.status === 'queued') {
    return h`<div class="tile run" data-job="${j.id}" style="aspect-ratio:${tileAr(j)}"><b style="font-weight:500;color:var(--text-2)">${j.paid ? '再查一次' : '排队中'}</b>${j.paid ? '马上开始' : '前面还有两段在生成'}${j.paid ? '' : h`<button data-cancel="${j.id}">取消</button>`}</div>`;
  }
  if (!j.paid && p.phase === 'checking') return h`<div class="tile run" data-job="${j.id}" style="aspect-ratio:${tileAr(j)}">${raw(ring(0.2, true, true))}<b>核对中…</b>看 ${providerName(j.params?.provider)} 有没有收下</div>`;
  if (!j.paid) return h`<div class="tile run" data-job="${j.id}" style="aspect-ratio:${tileAr(j)}">${raw(ring(0.2, true, true))}<b>${p.retry_in_ms ? '模型忙，稍后重试提交' : '提交中…'}</b>${money(j.quote_usd)}</div>`;
  const el = videoElapsed(j);
  const avg = p.average_ms;
  // The provider's own progress figure when it gives one, the usual time otherwise; whichever is further.
  const frac = Math.max(avg ? el / avg : 0, p.percent ? p.percent / 100 : 0);
  return h`<div class="tile run" data-job="${j.id}" style="aspect-ratio:${tileAr(j)}">${raw(ring(frac ? Math.min(0.97, frac) : 0.1, true))}<b>${p.phase === 'saving' ? '保存中…' : `生成中 · ${clock(el)}`}</b>${avg ? `通常 ${spoken(avg)}` : '　'}<span class="note">关掉页面也会继续</span></div>`;
}

function failTile(j) {
  const code = j.error_code;
  const acts = [];
  const refused = code === 'content_rejected' || code === 'upstream_rejected';
  const topup = topupUrl(j.params?.provider);
  if (refused) acts.push(h`<button data-act="models">换个模型</button>`);
  if (code === 'insufficient_balance' && topup) acts.push(h`<a href="${topup}" target="_blank" rel="noopener noreferrer">充值</a>`);
  if (code === 'key_invalid') acts.push(h`<a href="#settings">去设置</a>`);
  if (code === 'timeout') acts.push(h`<button data-retry="${j.id}">再查一次</button>`);
  else if (!refused && code !== 'expired' && code !== 'provider_changed') acts.push(h`<button data-retry="${j.id}">${j.paid ? '再查一次' : '重试'}</button>`);
  acts.push(h`<button data-dismiss="${j.id}">关闭</button>`);
  const sugg = j.progress?.suggested_prompt;
  // What the service itself said, when it said something: its words, shown as they came. Venice's tile stays as it was.
  const detail = (j.params?.provider || 'venice') === 'venice' ? null : j.progress?.detail;
  const topupHint = code === 'insufficient_balance' ? topupNote(j.params?.provider) : '';
  return h`<div class="tile fail" data-job="${j.id}" style="aspect-ratio:${tileAr(j)}"><b>没有做成</b><span>${jobError(j)}</span>
    ${detail ? h`<span class="said" title="${detail}">${String(detail).slice(0, 200)}</span>` : ''}
    ${code === 'submit_unknown' ? h`<span class="note">${resendNote(j.params?.provider)}</span>` : ''}
    ${topupHint ? h`<span class="note">${topupHint}</span>` : ''}
    ${sugg ? h`<span class="note">${providerName(j.params?.provider)} 建议的写法：</span><span class="sugg">${sugg}</span><button data-use-sugg="${j.id}">填进动作描述</button>` : ''}
    <div class="acts">${acts}</div></div>`;
}

function doneTile(a) {
  const p = a.params || {};
  if (playing.has(a.id)) {
    return h`<div class="tile ph media playing" data-asset="${a.id}" style="aspect-ratio:${a.width && a.height ? `${a.width}/${a.height}` : '832/1216'}"><video class="player" src="${a.url}" controls loop autoplay playsinline></video></div>`;
  }
  return h`<div class="tile ph media" data-asset="${a.id}" style="aspect-ratio:${a.width && a.height ? `${a.width}/${a.height}` : '832/1216'}" tabindex="0">
    <img src="${a.thumb}" alt="" loading="lazy" data-fallback="video" data-src="${a.url}"><div class="shade"></div>
    <div class="play">${raw(ICON.play)}</div>${a.favorite ? h`<span class="fav">♥</span>` : ''}
    <div class="cap"><span>${secs(p.duration)} 秒${p.resolution ? ` · ${p.resolution}` : ''}</span><span>${a.cost_usd !== null && a.cost_usd !== undefined ? money(a.cost_usd) : '已退款'}</span></div>
    <div class="over"><div class="l1"><button data-act="again">${raw(ICON.move)}再做一段</button><span class="r"><button data-act="fav">${a.favorite ? '♥' : '♡'}</button><button data-act="menu">⋯</button></span></div></div></div>`;
}

function liveJobs() {
  return active().filter((j) => j.kind === 'video').sort((a, b) => (a.status === b.status ? a.created_at - b.created_at : a.status === 'running' ? -1 : 1));
}

function renderGrid() {
  if (!root) return;
  const live = liveJobs();
  const failed = recent(20).filter((j) => j.kind === 'video' && j.status === 'failed' && !dismissed.has(j.id));
  const grid = $('[data-grid]', root);
  if (!live.length && !failed.length && !feed.items.length && feed.done) {
    put(grid, h`<p class="note results-empty" style="grid-column:1/-1">做好的视频会出现在这里，也会存进图库。</p>`);
    return;
  }
  put(grid, h`${live.map(runTile)}${failed.map(failTile)}${feed.items.map(doneTile)}`);
}

function renderLive() {
  for (const j of liveJobs()) {
    const el = root.querySelector(`[data-job="${CSS.escape(j.id)}"]`);
    if (!el) return renderGrid();
    const html = String(runTile(j));
    if (el.outerHTML !== html) el.outerHTML = html;
  }
}

function onJob(job, prev) {
  if (job.kind === 'draft' && job.id === draftJob && ['done', 'failed', 'cancelled'].includes(job.status)) {
    draftJob = null;
    $('[data-draft-label]', root).textContent = '让 Rocinante 写';
    const prompt = $('[data-prompt]', root);
    if (job.status === 'done') prompt.value = job.progress?.text || draftText;
    else if (job.status === 'failed') { prompt.value = ''; const err = $('[data-err]', root); err.textContent = jobError(job); err.hidden = false; }
    autoGrow(prompt, 240);
    renderEnd();
  }
  if (job.kind !== 'video') return;
  if (!prev || prev.status !== job.status || prev.paid !== job.paid) renderGrid();
  else if (root.offsetParent) renderLive();
}

function modelMenu(anchor) {
  const list = models();
  const priv = list.filter((m) => m.privacy === 'private');
  const relayed = list.filter((m) => m.privacy === 'relayed');
  const anon = list.filter((m) => m.privacy !== 'private' && m.privacy !== 'relayed');
  const pv = provider();
  const frame = mode() === 'i2v' ? frames.find((f) => f.id === selected) : null;
  const tooSmall = (m) => frame && m.min_short_side && Math.min(frame.width, frame.height) < m.min_short_side;
  const item = (m) => ({ label: m.name, sub: `${secs(m.default_duration)} 秒 ${m.quote5 !== null ? money(m.quote5) : '—'}${m.default_resolution ? ` · ${m.default_resolution}` : ''}${tooSmall(m) ? ` · 这张首帧太小（短边要 ≥ ${m.min_short_side}）` : ''}`, on: model()?.id === m.id, tags: [String(privacyTag(m))], onClick: () => { choice[mode()] = m.id; renderModelPart(); renderEnd(); requote(); } });
  openMenu(anchor, [
    ...(priv.length ? [{ header: '不留存（Venice private）' }, ...priv.map(item)] : []),
    ...(anon.length ? [{ header: '匿名转发：上游厂商看得到内容并可能留存' }, ...anon.map(item)] : []),
    ...(relayed.length ? [{ header: `经 ${pv.name} 转给上游的模型服务${pv.retention_days ? `；成片在 ${pv.name} 留存 ${pv.retention_days} 天` : ''}` }, ...relayed.map(item)] : []),
  ], { width: Math.min(380, innerWidth - 16) });
}

async function onClick(e) {
  const t = e.target;
  const pick = (attr) => t.closest(`[${attr}]`)?.getAttribute(attr);
  const fr = pick('data-frame');
  if (fr) { selected = fr; renderFrames(); renderModelPart(); renderEnd(); requote(); return; }
  const dur = pick('data-dur');
  if (dur) { choice.duration = dur; renderModelPart(); requote(); return; }
  const res = pick('data-res');
  if (res) { choice.resolution = res; renderModelPart(); requote(); return; }
  const asp = pick('data-aspect');
  if (asp) { choice.aspect = asp; renderModelPart(); return; }
  const c = pick('data-cancel');
  if (c) { api('DELETE', `/api/jobs/${c}`).catch((er) => toast(er.message, true)); return; }
  const r = pick('data-retry');
  if (r) { api('POST', `/api/jobs/${r}/retry`, {}).catch((er) => toast(er.message, true)); return; }
  const d = pick('data-dismiss');
  if (d) { dismissed.add(d); localStorage.setItem('darkroom.dismissed-v', JSON.stringify([...dismissed].slice(-200))); renderGrid(); return; }
  const sg = pick('data-use-sugg');
  if (sg) { const j = S.jobs.get(sg); if (j?.progress?.suggested_prompt) { $('[data-prompt]', root).value = j.progress.suggested_prompt; renderEnd(); } return; }
  const tile = t.closest('[data-asset]');
  const act = t.closest('[data-act]')?.dataset.act;
  if (tile && !act && !tile.classList.contains('playing')) { playing.add(tile.dataset.asset); renderGrid(); return; }
  if (!act) return;
  if (act === 'models') { if (catalog) modelMenu(t.closest('[data-act]').tagName === 'BUTTON' && t.closest('.form') ? t.closest('[data-act]') : $('[data-act="models"]', root) || t); return; }
  if (act === 'more-durations') {
    const m = model();
    openMenu(t.closest('[data-act]'), m.durations.map((d) => ({ label: `${secs(d)} 秒`, on: d === choice.duration, onClick: () => { choice.duration = d; renderModelPart(); requote(); } })), { width: 140 });
    return;
  }
  if (act === 'audio') { choice.audio = !choice.audio; renderModelPart(); requote(); return; }
  if (act === 'draft') return startDraft();
  if (act === 'go') return submit();
  if (act === 'save-key') return saveKey();
  if (act === 'reload-catalog') { catalogError = null; renderModelPart(); await loadCatalog(); renderModelPart(); requote(); return; }
  const asset = tile ? feed.items.find((a) => a.id === tile.dataset.asset) : null;
  if (!asset) return;
  if (act === 'again') {
    go('video', asset.parent_asset_id || 'none');
    $('[data-prompt]', root).value = asset.prompt;
    autoGrow($('[data-prompt]', root), 240);
    root.querySelector('.form').scrollTop = 0;
  }
  if (act === 'fav') { const rr = await api('PATCH', `/api/assets/${asset.id}`, { favorite: !asset.favorite }); Object.assign(asset, rr.asset); renderGrid(); }
  if (act === 'menu') {
    openMenu(t.closest('[data-act]'), [
      { label: '下载', onClick: () => download(`${asset.url}?download=1`) },
      { label: '在图库里看', onClick: () => go('library', asset.id) },
      { label: '删除', danger: true, onClick: async () => { if (await confirmDelete(asset)) await api('DELETE', `/api/assets/${asset.id}`); } },
    ], { align: 'right' });
  }
}
