// 发布 (design §13): creator posts prepared from the library and published manually.
// Nothing here connects to any third-party publishing platform.
import { $, $$, h, raw, api, ICON, money, debounce, autoGrow, jobError } from './util.js';
import { S, on } from './store.js';
import { toast, confirmBox, promptBox, openDialog } from './ui.js';
import { go, handoff } from './nav.js';
import { openLightbox } from './detail.js';
import { createFeed } from './feed.js';

const MAX_ITEMS = 20;
const KINDS = [['free', '免费帖'], ['paid', '付费帖'], ['message', '群发消息']];
const KIND_SHORT = { free: '免费', paid: '付费', message: '群发' };
const WD = ['日', '一', '二', '三', '四', '五', '六'];
const DEFAULT_TIME = '21:00';
const desk = matchMedia('(min-width: 761px)');

let root;
let posts = [];            // GET /api/posts rows
let cur = null;            // the open post, in full
let day = null;            // week strip filter, 'YYYY-MM-DD'
let showPosted = false;
let exported = null;       // { id, text, files } for the open post, kept fresh for 「复制文案」
let captionDirty = false;  // typed but not saved yet
let justDragged = false;
const streams = new Map(); // caption job id → text so far
const deletedHere = new Set(); // posts this page deleted: their SSE echo needs no notice

export function init(section) {
  root = section;
  root.innerHTML = String(h`
    <div class="page">
      <div class="head"><h1>发布</h1><span class="sub" data-sub>排期 · 手动发布</span><span class="sp"></span>
        <span class="quiet hide-s" data-counts></span><button class="status" data-status data-sheet></button></div>
      <div class="body"><div class="pub">
        <div class="plist" data-list></div>
        <div class="ped" data-editor></div>
      </div></div>
    </div>
    <aside class="side" data-steps></aside>`);
  root.addEventListener('click', onClick);
  root.addEventListener('change', onChange);
  root.addEventListener('input', onInput);
  root.addEventListener('keydown', onKey);
  root.addEventListener('focusout', (e) => { if (e.target.matches('[data-caption]')) saveCaption.flush(); });

  on('post', onPostEvent);
  on('state', () => { if (root.offsetParent) renderHead(); });
  on('snapshot', () => { if (root.offsetParent) load(); });
  on('job', ({ job }) => onJob(job));
  on('token', (t) => {
    const job = S.jobs.get(t.job_id);
    if (job?.kind !== 'draft' || job.params?.kind !== 'caption') return;
    streams.set(t.job_id, (streams.get(t.job_id) || '') + t.delta);
    if (cur && job.params.post_id === cur.id) {
      const ta = $('[data-caption]', root);
      if (ta) { ta.value = streams.get(t.job_id); autoGrow(ta, 260); }
    }
  });
  let minute = 0;
  on('tick', () => {
    const m = Math.floor(Date.now() / 60000);
    if (m === minute || !root.offsetParent) return;
    minute = m;
    renderList(); // "该发了" appears on time
    if (cur) { renderPlan(); }
  });
}

export async function show(param) {
  await load();
  if (param) await select(param);
  else if (cur && !desk.matches) { cur = null; renderAll(); }
  else if (cur) await select(cur.id, { quiet: true });
  else if (desk.matches && posts.length) await select(firstPost().id, { quiet: true });
  else renderAll();
}

async function load() {
  try { posts = (await api('GET', '/api/posts')).posts; } catch (e) { toast(e.message, true); }
  renderHead();
  renderList();
}

function firstPost() {
  const g = groups(posts);
  return g.scheduled[0] || g.drafts[0] || g.posted[0];
}

async function select(id, { quiet } = {}) {
  if (cur && cur.id !== id) await saveCaption.flush();
  let p;
  try { p = (await api('GET', `/api/posts/${id}`)).post; } catch (e) {
    if (!quiet) toast(e.message, true);
    cur = null; renderAll(); return;
  }
  cur = p;
  captionDirty = false;
  renderAll();
  refreshExport();
}

// ── dates (browser local time; the server's own clock decides "该发了") ──
const pad = (n) => String(n).padStart(2, '0');
const dayKey = (t) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const hm = (t) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const day0 = (t = Date.now()) => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };
const mondayOf = (t = Date.now()) => { const d = new Date(day0(t)); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)).getTime(); };

/** "今天 21:00" · "明天 09:00" · "周四 09:00" (this week) · "12月22日 21:00" */
function planLabel(t) {
  const today = day0();
  const d = day0(t);
  const diff = Math.round((d - today) / 86400_000);
  const date = new Date(t);
  let dd;
  if (diff === 0) dd = '今天';
  else if (diff === 1) dd = '明天';
  else if (diff === -1) dd = '昨天';
  else if (d >= mondayOf() && d < mondayOf() + 7 * 86400_000) dd = `周${WD[date.getDay()]}`;
  else dd = `${date.getFullYear() === new Date().getFullYear() ? '' : `${date.getFullYear()}年`}${date.getMonth() + 1}月${date.getDate()}日`;
  return `${dd} ${hm(t)}`;
}
const longDate = (t) => { const d = new Date(t); return `${d.getMonth() + 1} 月 ${d.getDate()} 日 周${WD[d.getDay()]}`; };
const isDue = (p) => p.status === 'scheduled' && p.planned_at && p.planned_at <= Date.now() + S.skew;

function captionTitle(c) {
  const s = String(c || '').trim().split(/\n|(?<=[。！？!?])|(?<=\.)\s/)[0] || '';
  return s.replace(/[。.]$/, '');
}
const priceText = (v) => (v === null || v === undefined ? '' : `$${Number.isInteger(v) ? v : Number(v).toFixed(2)}`);
const kindText = (p) => (p.kind === 'free' ? '免费' : `${KIND_SHORT[p.kind]}${p.price_usd ? ` ${priceText(p.price_usd)}` : ''}`);

function groups(list) {
  return {
    scheduled: list.filter((p) => p.status === 'scheduled').sort((a, b) => a.planned_at - b.planned_at),
    drafts: list.filter((p) => p.status === 'draft').sort((a, b) => b.updated_at - a.updated_at),
    posted: list.filter((p) => p.status === 'posted').sort((a, b) => (b.posted_at || 0) - (a.posted_at || 0)),
  };
}

// ── head ────────────────────────────────────────────────────────────────
function renderHead() {
  const c = S.state?.posts || { scheduled: 0, drafts: 0, unused_assets: 0 };
  $('[data-counts]', root).innerHTML = String(h`<span><b>${c.scheduled}</b> 条已排期</span><span><b>${c.drafts}</b> 条草稿</span>
    <button data-act="unused"><b>${c.unused_assets}</b> 个素材还没用</button>`);
  const name = S.settings?.account_name;
  $('[data-sub]', root).textContent = name ? `${name} · 手动发布` : '排期 · 手动发布';
}

// ── list ────────────────────────────────────────────────────────────────
function renderList() {
  const el = $('[data-list]', root);
  if (!el) return;
  const mon = mondayOf();
  const today = dayKey(Date.now());
  const has = new Set(posts.filter((p) => p.status === 'scheduled').map((p) => dayKey(p.planned_at)));
  const week = Array.from({ length: 7 }, (_, i) => {
    const t = new Date(mon); t.setDate(t.getDate() + i);
    const k = dayKey(t.getTime());
    return h`<button class="${[k === today && 'today', has.has(k) && 'has', k === day && 'sel'].filter(Boolean).join(' ')}" data-day="${k}">${WD[t.getDay()]}<b>${t.getDate()}</b><i></i></button>`;
  });
  const shown = day ? posts.filter((p) => p.planned_at && dayKey(p.planned_at) === day) : posts;
  const g = groups(shown);
  const grp = (label, list, extra = '') => h`<div class="grp"><span>${label} · ${list.length}</span>${raw(extra)}</div>`;
  el.innerHTML = String(h`
    <div class="week">${week}</div>
    <button class="btn new" data-act="new">＋ 新帖子</button>
    ${day ? h`<div class="grp only"><span>只看 ${longDate(new Date(`${day}T00:00`).getTime())}</span><button data-act="all-days">看全部</button></div>` : ''}
    ${g.scheduled.length || !day ? h`${grp('已排期', g.scheduled)}${g.scheduled.map(row)}` : ''}
    ${g.drafts.length || !day ? h`${grp('草稿', g.drafts)}${g.drafts.map(row)}` : ''}
    ${g.posted.length ? h`${grp('已发布', g.posted, String(h`<button data-act="toggle-posted">${showPosted ? '收起' : '展开 ›'}</button>`))}${showPosted ? g.posted.map(row) : ''}` : ''}
    ${!posts.length ? h`<p class="note" style="padding:28px 6px">还没有帖子。在图库里选几张图「做成一条帖子」，或者点上面的「新帖子」。</p>` : ''}`);
}

function thumb(a) {
  if (!a) return '';
  return h`<img src="${a.thumb}" alt="" loading="lazy" data-fallback="${a.kind === 'video' ? 'video' : 'remove'}" data-src="${a.url}">`;
}

function row(p) {
  const title = p.caption.trim() ? captionTitle(p.caption) : '（没有文案）';
  let d;
  if (p.status === 'scheduled') d = h`${isDue(p) ? h`<span class="due">${planLabel(p.planned_at)} · 该发了</span>` : planLabel(p.planned_at)} · ${kindText(p)}`;
  else if (p.status === 'posted') d = h`已发布 · ${planLabel(p.posted_at)} · ${kindText(p)}`;
  else {
    const parts = [p.asset_count ? `${p.asset_count} 个素材` : '还没有素材'];
    if (!p.caption.trim()) parts.push('还没写文案');
    else if (!p.planned_at) parts.push('还没定时间');
    d = parts.join(' · ');
  }
  return h`<button class="prow${cur?.id === p.id ? ' on' : ''}" data-post="${p.id}"><div class="th ph media">${thumb(p.first_asset)}</div>
    <div class="tx"><div class="t">${title}</div><div class="d">${d}</div></div></button>`;
}

// ── editor ──────────────────────────────────────────────────────────────
function renderAll() {
  root.classList.toggle('editing', !!cur);
  renderList();
  renderEditor();
  renderSteps();
}

function renderEditor() {
  const el = $('[data-editor]', root);
  if (!cur) {
    el.innerHTML = String(h`<div class="empty">${posts.length ? '选一条帖子。' : '还没有帖子。'}</div>`);
    return;
  }
  el.innerHTML = String(h`
    <button class="btn back phone-only" data-act="back">${raw(ICON.back)}帖子</button>
    <div class="label">素材（按这个顺序发）<span class="sp"></span><span data-count></span></div>
    <div class="pmedia" data-media></div>
    <div class="label">文案<span class="sp"></span><button data-act="write"><span class="dot"></span><span data-write-label>让 Rocinante 写</span></button></div>
    <textarea class="field caption" rows="3" data-caption placeholder="写几句给订阅的人看的话。也可以让 Rocinante 照着素材写。"></textarea>
    <p class="err" data-cap-err hidden></p>
    <div class="tagrow" data-tags></div>
    <div class="label">类型</div>
    <div class="row" data-kind></div>
    <div class="label">计划时间</div>
    <div class="row" data-plan></div>
    <div class="phone-only steps-phone" data-steps-phone></div>
    <div class="foot"><button data-act="delete">删除这条帖子</button></div>`);
  const ta = $('[data-caption]', el);
  ta.value = cur.caption;
  renderMedia();
  renderWriting();
  renderTags();
  renderKind();
  renderPlan();
  setTimeout(() => autoGrow(ta, 260), 0);
  sortable($('[data-media]', el));
}

function renderMedia() {
  const el = $('[data-media]', root);
  if (!el) return;
  $('[data-count]', root).textContent = `${cur.assets.length} / ${MAX_ITEMS}`;
  el.innerHTML = String(h`${cur.assets.map((a, i) => h`<div class="tile ph media" data-item="${a.id}" title="拖动换顺序">
      ${thumb(a)}<div class="shade"></div><span class="n">${i + 1}</span>
      ${a.kind === 'video' ? h`<div class="play">${raw(ICON.play)}</div>` : ''}
      <button class="rm" data-rm="${a.id}" title="从这条帖子里移除">×</button></div>`)}
    ${cur.assets.length < MAX_ITEMS ? h`<button class="add" data-act="add">＋ 从图库<br>添加</button>` : ''}`);
}

function writingJob() {
  if (!cur) return null;
  return [...S.jobs.values()].find((j) => j.kind === 'draft' && j.params?.kind === 'caption' && j.params.post_id === cur.id && ['queued', 'running'].includes(j.status)) || null;
}

function renderWriting() {
  const ta = $('[data-caption]', root);
  if (!ta) return;
  const job = writingJob();
  ta.readOnly = !!job;
  ta.classList.toggle('writing', !!job);
  $('[data-write-label]', root).textContent = job ? (job.status === 'queued' ? '排队中…' : '写文案中…') : '让 Rocinante 写';
  if (job && streams.has(job.id)) ta.value = streams.get(job.id);
}

function renderTags() {
  const el = $('[data-tags]', root);
  if (!el) return;
  const own = new Set(cur.tags.map((t) => t.toLowerCase()));
  const defs = (S.settings?.account_tags || []).filter((t) => !own.has(t.toLowerCase()));
  el.innerHTML = String(h`${cur.tags.map((t) => h`<span class="tag own">#${t}<button data-untag="${t}" title="去掉">×</button></span>`)}
    ${defs.map((t) => h`<span class="tag def" title="账号的默认标签，在设置里改">#${t}</span>`)}
    <span class="tag lock">#ai · 固定</span>
    <input class="tag-in" data-tag-in placeholder="＋ 标签" maxlength="41" autocomplete="off">
    <span class="note">AI 生成的内容要在文案里标明，这个标签去不掉。</span>`);
}

function renderKind() {
  const el = $('[data-kind]', root);
  if (!el) return;
  el.innerHTML = String(h`${KINDS.map(([k, label]) => h`<button class="chip${cur.kind === k ? ' on' : ''}" data-kind-v="${k}">${label}</button>`)}
    ${cur.kind !== 'free' ? h`<span style="width:8px"></span><button class="chip" data-act="price">价格 <small>${cur.price_usd ? priceText(cur.price_usd) : '未设'}</small></button>` : ''}`);
}

function renderPlan() {
  const el = $('[data-plan]', root);
  if (!el) return;
  const t = cur.planned_at;
  el.innerHTML = String(h`<label class="chip picker">${t ? longDate(t) : '选日期'}<input type="date" data-date value="${t ? dayKey(t) : ''}"></label>
    ${t ? h`<label class="chip picker">${hm(t)}<input type="time" data-time value="${hm(t)}"></label><button class="chip ghost" data-act="clear-plan">不定时间</button>` : ''}
    ${t && isDue(cur) ? h`<span class="note due">该发了</span>` : ''}`);
}

function renderSteps() {
  const html = stepsHtml();
  $('[data-steps]', root).innerHTML = String(html);
  const ph = $('[data-steps-phone]', root);
  if (ph) ph.innerHTML = String(html);
}

function stepsHtml() {
  const note = h`<p class="note">暗房不连接第三方平台账号，也不替你自动发帖。素材和文案在这里备好，由你手动发出。</p>`;
  if (!cur) return h`<h2>发布步骤</h2><div class="card"><div class="d">选一条帖子，这里会列出发出去要做的四步。</div></div>${note}`;
  const s = cur.steps || {};
  const posted = cur.status === 'posted';
  const n = cur.assets.length;
  const platformUrl = S.settings?.account_url || '';
  const step = (k, key, label, action, done = !!s[key]) => h`<div class="step${done ? ' done' : ''}">
    ${key === 'posted' ? h`<span class="k">${k}</span>` : h`<button class="k" data-tick="${key}" title="${done ? '去掉记号' : '打上记号'}">${k}</button>`}
    <span class="tx">${label}</span><span class="sp"></span>${action}</div>`;
  const c = cur.counts || { image: 0, video: 0 };
  const what = [c.image && `${c.image} 张图`, c.video && `${c.video} 段视频`].filter(Boolean).join(' · ') || '还没有素材';
  const chats = cur.chats || [];
  return h`<h2>发布步骤</h2>
    <div class="steps">
      ${step(1, 'download', `下载素材（${n} 个）`, h`<button class="btn" data-act="download" ${n ? '' : 'disabled'}>下载</button>`)}
      ${step(2, 'copy', '复制文案', h`<button class="btn" data-act="copy">复制</button>`)}
      ${step(3, 'open', '去发布页发出去', platformUrl ? h`<a class="btn" href="${platformUrl}" target="_blank" rel="noreferrer noopener" data-act="open">打开 ↗</a>` : h`<button class="btn" data-act="set-url">设网址</button>`)}
      ${step(4, 'posted', posted ? `已发布 · ${planLabel(cur.posted_at)}` : '标为已发布', posted ? h`<button class="btn" data-act="unpost">退回</button>` : h`<button class="btn" data-act="posted" ${n ? '' : 'disabled'}>完成</button>`, posted)}
    </div>
    ${posted && cur.posted_url ? h`<a class="posted-link" href="${cur.posted_url}" target="_blank" rel="noreferrer noopener">${cur.posted_url}</a>` : ''}
    ${note}
    <h2>这条帖子</h2>
    <div class="card"><div class="t">${what}</div>
      <div class="d">制作花费 ${money(cur.cost_usd)}${chats.length ? h` · 来自会话<button class="lnk" data-chat="${chats[0].chat_id}">「${chats[0].title}」</button>${chats.length > 1 ? ` 等 ${chats.length} 个` : ''}` : ''}</div></div>`;
}

// ── saving ("改动即存") ───────────────────────────────────────────────────
async function save(fields, { quiet } = {}) {
  if (!cur) return null;
  const id = cur.id;
  try {
    const r = await api('PATCH', `/api/posts/${id}`, fields);
    if (cur?.id === id) {
      const caption = $('[data-caption]', root)?.value;
      cur = r.post;
      if ('caption' in fields && caption === fields.caption) captionDirty = false;
      upsertRow(cur);
      renderList();
      renderSteps();
      refreshExport();
    }
    return r.post;
  } catch (e) {
    if ('caption' in fields && e.code === 'guard') showCapErr(e.message);
    else if (!quiet) toast(e.message, true);
    return null;
  }
}

const saveCaption = debounce(async () => {
  const ta = $('[data-caption]', root);
  if (!ta || !cur || ta.readOnly || ta.value === cur.caption) return;
  await save({ caption: ta.value });
}, 600);
// flush: run a pending caption save now
saveCaption.flush = async () => {
  const ta = $('[data-caption]', root);
  if (cur && ta && !ta.readOnly && captionDirty && ta.value !== cur.caption) await save({ caption: ta.value });
};

function showCapErr(msg) { const e = $('[data-cap-err]', root); if (e) { e.textContent = msg; e.hidden = false; } }
function hideCapErr() { const e = $('[data-cap-err]', root); if (e) e.hidden = true; }

function upsertRow(p) {
  const { assets, counts, cost_usd, chats, ...rowPart } = p;
  const i = posts.findIndex((x) => x.id === p.id);
  if (i >= 0) posts[i] = rowPart; else posts.unshift(rowPart);
}

async function refreshExport() {
  if (!cur) return;
  const id = cur.id;
  try {
    const r = await api('GET', `/api/posts/${id}/export`);
    if (cur?.id === id) exported = { id, ...r };
  } catch { /* copy will fetch again */ }
}

/** Another device, the caption writer or a deleted library item changed a post. */
async function onPostEvent({ id, post }) {
  const i = posts.findIndex((x) => x.id === id);
  if (!post) { if (i >= 0) posts.splice(i, 1); }
  else if (i >= 0) posts[i] = post; else posts.unshift(post);
  if (!root.offsetParent) return;
  if (cur?.id === id) {
    if (!post) { cur = null; if (!deletedHere.has(id)) toast('这条帖子已经删除了。'); renderAll(); return; }
    let full;
    try { full = (await api('GET', `/api/posts/${id}`)).post; } catch { return; }
    if (cur?.id !== id) return;
    const ta = $('[data-caption]', root);
    const keepTyping = ta && (captionDirty || document.activeElement === ta) && !writingJob();
    cur = full;
    if (ta && !keepTyping && ta.value !== full.caption) { ta.value = full.caption; autoGrow(ta, 260); }
    renderMedia(); renderTags(); renderKind(); renderPlan(); renderSteps(); renderWriting();
    refreshExport();
  }
  renderList();
}

function onJob(job) {
  if (job.kind !== 'draft' || job.params?.kind !== 'caption') return;
  if (!['done', 'failed', 'cancelled'].includes(job.status)) { if (cur?.id === job.params.post_id) renderWriting(); return; }
  streams.delete(job.id);
  if (cur?.id !== job.params.post_id || !root.offsetParent) return;
  renderWriting();
  const ta = $('[data-caption]', root);
  if (job.status === 'failed') { showCapErr(jobError(job)); if (ta) ta.value = cur.caption; }
  // done: the server saved the caption; its `post` event brings it here
}

// ── actions ─────────────────────────────────────────────────────────────
async function onClick(e) {
  const t = e.target;
  const dayBtn = t.closest('[data-day]');
  if (dayBtn) { day = day === dayBtn.dataset.day ? null : dayBtn.dataset.day; renderList(); return; }
  const prow = t.closest('[data-post]');
  if (prow) { go('publish', prow.dataset.post); return; }
  const rm = t.closest('[data-rm]');
  if (rm) { e.stopPropagation(); await save({ asset_ids: cur.assets.map((a) => a.id).filter((x) => x !== rm.dataset.rm) }); renderEditorParts(); return; }
  const item = t.closest('[data-item]');
  if (item) { if (!justDragged) openLightbox(item.dataset.item); return; }
  const untag = t.closest('[data-untag]');
  if (untag) { await save({ tags: cur.tags.filter((x) => x !== untag.dataset.untag) }); renderTags(); return; }
  const kindBtn = t.closest('[data-kind-v]');
  if (kindBtn) { await save({ kind: kindBtn.dataset.kindV }); renderKind(); return; }
  const tick = t.closest('[data-tick]');
  if (tick) { await save({ steps: { [tick.dataset.tick]: !cur.steps?.[tick.dataset.tick] } }); return; }
  const chat = t.closest('[data-chat]');
  if (chat) { go('write', chat.dataset.chat); return; }
  const picker = t.closest('.picker input');
  if (picker) { try { picker.showPicker(); } catch { /* the native control opens itself */ } return; }

  const act = t.closest('[data-act]')?.dataset.act;
  if (!act) return;
  if (act === 'new') return newPost();
  if (act === 'all-days') { day = null; renderList(); }
  if (act === 'toggle-posted') { showPosted = !showPosted; renderList(); }
  if (act === 'unused') { handoff('library-filter', 'unused'); go('library'); }
  if (!cur) return;
  if (act === 'back') { await saveCaption.flush(); go('publish'); }
  if (act === 'add') openPicker();
  if (act === 'write') startWriter();
  if (act === 'price') {
    const v = await promptBox({ title: '价格（美元）', value: cur.price_usd ? String(cur.price_usd) : '', type: 'number', okLabel: '保存', placeholder: '例如 8', validate: (x) => (x === '' || (Number(x) > 0 && Number(x) <= 1000) ? null : '要在 0 到 1000 之间。') });
    if (v !== null) { await save({ price_usd: v === '' ? null : Number(v) }); renderKind(); }
  }
  if (act === 'clear-plan') { await save({ planned_at: null }); renderPlan(); }
  if (act === 'download') download();
  if (act === 'copy') copyCaption();
  if (act === 'open') { if (!cur.steps?.open) save({ steps: { open: true } }, { quiet: true }); } // the link itself opens the publishing page
  if (act === 'set-url') {
    const v = await promptBox({ title: '发布页网址', text: '设好后第 3 步会直接打开它（在设置 → 账号里也能改）。', value: S.settings?.account_url || '', placeholder: 'https://…', okLabel: '保存', validate: (x) => (!x.trim() || /^https:\/\/[^\s]+$/i.test(x.trim()) ? null : '只接受 https:// 开头的有效网址。') });
    if (v !== null) {
      try {
        const r = await api('PUT', '/api/settings', { account_url: v.trim() });
        S.settings = r.settings;
        renderSteps();
      } catch (er) { toast(er.message, true); }
    }
  }
  if (act === 'posted') markPosted();
  if (act === 'unpost') {
    if (!await confirmBox('退回？', '这条帖子会回到草稿或已排期。已发到外部平台的内容不会受影响。', '退回')) return;
    try { cur = (await api('POST', `/api/posts/${cur.id}/unpost`, {})).post; upsertRow(cur); renderAll(); } catch (er) { toast(er.message, true); }
  }
  if (act === 'delete') {
    if (!await confirmBox('删除这条帖子？', '图库里的素材会保留。', '删除', true)) return;
    const id = cur.id;
    deletedHere.add(id);
    try { await api('DELETE', `/api/posts/${id}`); posts = posts.filter((p) => p.id !== id); cur = null; go('publish'); } catch (er) { deletedHere.delete(id); toast(er.message, true); }
  }
}

function renderEditorParts() { renderMedia(); renderSteps(); }

function onInput(e) {
  if (e.target.matches('[data-caption]')) {
    captionDirty = true;
    hideCapErr();
    autoGrow(e.target, 260);
    saveCaption();
  }
}

async function onKey(e) {
  if (!e.target.matches('[data-tag-in]') || e.isComposing) return;
  if (e.key === 'Enter' || e.key === ' ' || e.key === ',') {
    e.preventDefault();
    const v = e.target.value.trim().replace(/^#+/, '');
    if (!v) return;
    if (v.toLowerCase() === 'ai') { e.target.value = ''; toast('#ai 已经固定在最后了。'); return; }
    if (await save({ tags: [...cur.tags, v] })) { renderTags(); $('[data-tag-in]', root)?.focus(); }
  } else if (e.key === 'Backspace' && !e.target.value && cur.tags.length) {
    await save({ tags: cur.tags.slice(0, -1) });
    renderTags();
    $('[data-tag-in]', root)?.focus();
  }
}

async function onChange(e) {
  const t = e.target;
  if (!cur) return;
  if (t.matches('[data-date]')) {
    if (!t.value) return;
    const time = cur.planned_at ? hm(cur.planned_at) : DEFAULT_TIME;
    await save({ planned_at: new Date(`${t.value}T${time}`).getTime() });
    renderPlan();
  }
  if (t.matches('[data-time]') && t.value && cur.planned_at) {
    await save({ planned_at: new Date(`${dayKey(cur.planned_at)}T${t.value}`).getTime() });
    renderPlan();
  }
}

async function newPost(assetIds = []) {
  try {
    const r = await api('POST', '/api/posts', { asset_ids: assetIds });
    upsertRow(r.post);
    go('publish', r.post.id);
  } catch (e) { toast(e.message, true); }
}

async function startWriter() {
  if (writingJob()) return;
  await saveCaption.flush();
  hideCapErr();
  try {
    const r = await api('POST', '/api/drafts', { kind: 'caption', post_id: cur.id });
    S.jobs.set(r.job.id, r.job);
    streams.set(r.job.id, '');
    renderWriting();
    const ta = $('[data-caption]', root);
    if (ta) ta.value = '';
  } catch (e) { showCapErr(e.message); }
}

async function fresh() {
  await saveCaption.flush();
  if (exported?.id === cur.id) return exported;
  const r = await api('GET', `/api/posts/${cur.id}/export`);
  exported = { id: cur.id, ...r };
  return exported;
}

// ① one file at a time, named 01-<id>.png in posting order
async function download() {
  let ex;
  try { ex = await fresh(); } catch (e) { toast(e.message, true); return; }
  for (const f of ex.files) {
    const a = document.createElement('a');
    a.href = f.url;
    a.download = f.filename;
    document.body.append(a);
    a.click();
    a.remove();
    await new Promise((r) => setTimeout(r, 450));
  }
  toast(`开始下载 ${ex.files.length} 个文件`);
  if (!cur.steps?.download) save({ steps: { download: true } }, { quiet: true });
}

// ② the caption with every tag and #ai last. navigator.clipboard needs a secure context (this Mac);
// over the LAN the old execCommand path is the one that works.
async function copyCaption() {
  const synced = !captionDirty && exported?.id === cur.id;
  let text;
  try { text = synced ? exported.text : (await fresh()).text; } catch (e) { toast(e.message, true); return; }
  let ok = false;
  try { if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); ok = true; } } catch { /* fall through */ }
  if (!ok) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-1000px;opacity:0';
    document.body.append(ta);
    ta.select();
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
  }
  if (ok) toast('已复制文案（带标签和 #ai）');
  else {
    openDialog({ title: '复制文案', body: h`<p>浏览器没让暗房直接复制，选中下面的文字自己复制。</p><textarea class="field" rows="6" readonly>${text}</textarea>`, actions: [{ label: '好', kind: 'primary' }], onMount: (el) => $('textarea', el).select() });
  }
  if (!cur.steps?.copy) save({ steps: { copy: true } }, { quiet: true });
}

// ④ a person says it went out; the address is optional and must be a valid https:// URL
function markPosted() {
  openDialog({
    title: '标为已发布',
    body: h`<p>在平台发出之后再点。可以顺手贴上帖子的网址，以后从这里点回去。</p>
      <input class="field small" data-url placeholder="https://…（可以不填）" autocomplete="off" inputmode="url">
      <p class="err" hidden></p>`,
    actions: [
      { label: '取消' },
      { label: '标为已发布', kind: 'primary', onClick: async ({ el }) => {
        const url = $('[data-url]', el).value.trim();
        const err = $('.err', el);
        if (url && !/^https:\/\/[^\s]+$/i.test(url)) { err.textContent = '只接受 https:// 开头的有效网址。'; err.hidden = false; return false; }
        try {
          await saveCaption.flush();
          cur = (await api('POST', `/api/posts/${cur.id}/posted`, { url })).post;
          upsertRow(cur);
          renderAll();
          return true;
        } catch (er) { err.textContent = er.message; err.hidden = false; return false; }
      } },
    ],
  });
}

// ＋ 从图库添加: 还没用 first, multi-select in click order
function openPicker() {
  const inPost = new Set(cur.assets.map((a) => a.id));
  const room = MAX_ITEMS - inPost.size;
  const chosen = [];
  let filter = 'unused';
  let feed = null;
  const dlg = openDialog({
    title: '从图库添加', wide: true, cls: 'picker-dlg',
    body: h`<div class="row" data-pf></div><div class="pick-grid" data-pg></div><div class="more-sentinel" data-pm></div>`,
    actions: [{ label: '取消' }, { label: '添加', kind: 'primary', onClick: async () => {
      if (!chosen.length) return true;
      await save({ asset_ids: [...cur.assets.map((a) => a.id), ...chosen] });
      renderEditorParts();
      return true;
    } }],
  });
  const el = dlg.el;
  const addBtn = [...$$('.acts .btn', el)].pop();
  const render = () => {
    const c = feed?.counts || {};
    $('[data-pf]', el).innerHTML = String(h`${[['unused', '还没用', c.unused], ['all', '全部', c.all], ['image', '图片', c.image], ['video', '视频', c.video]].map(([k, label, n]) => h`<button class="chip${filter === k ? ' on' : ''}" data-pf-v="${k}">${label}${n !== undefined ? h` <small>${n}</small>` : ''}</button>`)}`);
    const items = feed?.items || [];
    $('[data-pg]', el).innerHTML = String(items.length || !feed?.done ? h`${items.map((a) => {
      const i = chosen.indexOf(a.id);
      const there = inPost.has(a.id);
      return h`<button class="tile ph media${i >= 0 ? ' sel' : ''}${there ? ' in' : ''}" data-pick="${a.id}" ${there ? 'disabled' : ''}>${thumb(a)}<div class="shade"></div>
        ${a.kind === 'video' ? h`<div class="play">${raw(ICON.play)}</div>` : ''}${i >= 0 ? h`<span class="check">${i + 1}</span>` : ''}${there ? h`<span class="cap"><span>已在帖子里</span></span>` : ''}</button>`;
    })}` : h`<p class="note" style="grid-column:1/-1;padding:40px 0;text-align:center">${filter === 'unused' ? '图库里的东西都用过了。看看「全部」。' : '图库还是空的。'}</p>`);
    addBtn.textContent = chosen.length ? `添加 ${chosen.length} 个` : '添加';
  };
  const reset = async () => {
    feed?.dispose();
    feed = createFeed({ kind: filter === 'image' || filter === 'video' ? filter : '', unused: filter === 'unused', pageSize: 60, onChange: render });
    feed.observe($('[data-pm]', el));
    await feed.loadMore();
  };
  el.addEventListener('click', (e) => {
    const f = e.target.closest('[data-pf-v]');
    if (f) { filter = f.dataset.pfV; reset(); return; }
    const p = e.target.closest('[data-pick]');
    if (!p) return;
    const i = chosen.indexOf(p.dataset.pick);
    if (i >= 0) chosen.splice(i, 1);
    else if (chosen.length >= room) toast(`一条帖子最多 ${MAX_ITEMS} 个素材。`, true);
    else chosen.push(p.dataset.pick);
    render();
  });
  new MutationObserver((_, obs) => { if (!el.isConnected) { obs.disconnect(); feed?.dispose(); } }).observe(el.parentNode, { childList: true });
  reset();
}

// Drag to reorder: mouse drags after a few pixels; touch after a short press (a quick swipe still scrolls).
function sortable(box) {
  let d = null;
  const end = async (commit) => {
    if (!d) return;
    clearTimeout(d.timer);
    const was = d;
    d = null;
    box.classList.remove('sorting');
    was.item.classList.remove('dragging');
    if (!was.started) return;
    justDragged = true;
    setTimeout(() => { justDragged = false; }, 0);
    const order = $$('[data-item]', box).map((x) => x.dataset.item);
    if (commit && order.join() !== cur.assets.map((a) => a.id).join()) await save({ asset_ids: order });
    renderMedia();
  };
  const begin = () => {
    d.started = true;
    d.item.classList.add('dragging');
    box.classList.add('sorting');
    try { box.setPointerCapture(d.pointerId); } catch { /* already released */ }
  };
  box.addEventListener('pointerdown', (e) => {
    const item = e.target.closest('[data-item]');
    if (!item || e.target.closest('[data-rm]') || e.button > 0) return;
    d = { item, x: e.clientX, y: e.clientY, pointerId: e.pointerId, touch: e.pointerType !== 'mouse', started: false, timer: null };
    if (d.touch) d.timer = setTimeout(() => { if (d && !d.started) begin(); }, 260);
  });
  box.addEventListener('pointermove', (e) => {
    if (!d || e.pointerId !== d.pointerId) return;
    const moved = Math.hypot(e.clientX - d.x, e.clientY - d.y);
    if (!d.started) {
      if (d.touch) { if (moved > 8) end(false); return; }
      if (moved < 5) return;
      begin();
    }
    const over = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-item]');
    if (over && over !== d.item && box.contains(over)) {
      const items = $$('[data-item]', box);
      over[items.indexOf(d.item) < items.indexOf(over) ? 'after' : 'before'](d.item);
    }
  });
  box.addEventListener('pointerup', () => end(true));
  box.addEventListener('pointercancel', () => end(false));
  box.addEventListener('touchmove', (e) => { if (d?.started) e.preventDefault(); }, { passive: false });
  box.addEventListener('contextmenu', (e) => { if (d) e.preventDefault(); });
}
