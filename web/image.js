// 图片 (design §3.3): prompt, prompt writer, sizes, count, advanced, results grid.
import { $, h, raw, api, ICON, ring, about, spoken, clock, leftText, jobError, autoGrow } from './util.js';
import { on, active, recent, localQueue, queueEtas, imageRemaining, imageFraction, startsIn, isRemote } from './store.js';
import { toast, openMenu } from './ui.js';
import { go, takeHandoff } from './nav.js';
import { createFeed } from './feed.js';
import { openLightbox, confirmDelete } from './detail.js';

const SIZES = [
  { key: 'portrait', label: '竖', w: 832, h: 1216, small: '832×1216' },
  { key: 'square', label: '方', w: 1024, h: 1024, small: '1024²' },
  { key: 'landscape', label: '横', w: 1216, h: 832, small: '1216×832' },
  { key: 'draft', label: '草稿', w: 512, h: 768 },
];
const form = { size: 'portrait', count: 1, steps: 9, seedMode: 'random', seed: '', source: null };
const estimates = new Map();
let root;
let draftJob = null;
let draftText = '';
let feed;
const dismissed = new Set(JSON.parse(localStorage.getItem('darkroom.dismissed') || '[]'));
const hoverNone = matchMedia('(hover: none)');

export function init(section) {
  root = section;
  root.innerHTML = String(h`
    <div class="page">
      <div class="head"><h1>图片</h1><span class="sub">CyberRealistic Z-Image Turbo v4</span><span class="sp"></span><button class="status" data-status data-sheet></button></div>
      <div class="body"><div class="maker">
        <div class="form">
          <div class="label">画面描述（英文）</div>
          <div data-src></div>
          <textarea class="field mono" rows="5" data-prompt placeholder="an adult woman, 30 years old, sitting by a cafe window on a rainy night, warm tungsten light, 35mm film photo"></textarea>
          <div class="row" style="margin-top:8px;flex-wrap:nowrap">
            <input class="field small" style="flex:1;min-width:0" data-zh placeholder="用中文说想要的画面…">
            <button class="btn" data-act="draft"><span class="dot"></span><span data-draft-label>写成提示词</span></button>
          </div>
          <p class="err" data-err hidden style="margin-top:8px"></p>
          <div class="label">尺寸</div>
          <div class="row" data-sizes></div>
          <div class="label">张数<span class="sp"></span><button data-act="adv" data-adv-label></button></div>
          <div class="row" data-counts></div>
          <div class="adv" data-adv hidden>
            <span>步数</span><div class="row" style="flex-wrap:nowrap"><input type="range" min="4" max="12" step="1" data-steps><b data-steps-v style="min-width:22px;text-align:right"></b></div>
            <span>种子</span><div class="row" style="flex-wrap:nowrap"><button class="chip" data-seed="random">随机</button><button class="chip" data-seed="fixed">指定</button><input class="field" data-seed-v inputmode="numeric" placeholder="例如 418205" style="flex:1;min-width:0"></div>
          </div>
          <div class="end">
            <button class="btn go" data-act="go"><span class="dot"></span>出图 <span data-eta></span></button>
            <p class="note" style="margin-top:10px" data-where></p>
          </div>
        </div>
        <div class="results"><div class="grid" data-grid></div><div class="more-sentinel" data-more></div></div>
      </div></div>
    </div>
    <aside class="side" data-panel></aside>`);

  const prompt = $('[data-prompt]', root);
  prompt.addEventListener('input', () => { autoGrow(prompt, 320); hideErr(); });
  $('[data-zh]', root).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); startDraft(); } });
  $('[data-steps]', root).addEventListener('input', (e) => { form.steps = Number(e.target.value); renderForm(); });
  $('[data-seed-v]', root).addEventListener('input', (e) => { form.seed = e.target.value.replace(/\D/g, ''); e.target.value = form.seed; if (form.seed) form.seedMode = 'fixed'; renderForm(); });
  root.addEventListener('click', onClick);

  feed = createFeed({ kind: 'image', onChange: renderGrid });
  feed.observe($('[data-more]', root));
  on('job', ({ job, prev }) => onJob(job, prev));
  on('token', (t) => {
    if (t.job_id !== draftJob) return;
    draftText += t.delta;
    prompt.value = draftText;
    autoGrow(prompt, 320);
  });
  on('tick', () => { if (root.offsetParent) renderRunning(); });
  on('snapshot', () => { renderGrid(); renderWhere(); });
  renderForm();
  renderWhere();
}

// Remote model mode (design §14.3): the pictures are made on the model machine, not here.
function renderWhere() {
  $('[data-where]', root).textContent = isRemote()
    ? '出图在你自己的模型机上完成。出图期间那台机器的文字模型会卸载，对话回复排在后面。'
    : '出图在本机完成，不联网。出图期间文字模型会卸载，对话回复排在后面。';
}

export async function show() {
  if (!feed.items.length && !feed.done) feed.loadMore();
  renderGrid();
  loadEstimates();
  const draw = takeHandoff('draw');
  if (draw) {
    form.source = draw;
    $('[data-zh]', root).value = draw.text.slice(0, 4000);
    renderSource();
    startDraft();
  }
  const reuse = takeHandoff('reuse-image');
  if (reuse) applyParams(reuse);
}

const size = () => SIZES.find((s) => s.key === form.size);
const estKey = (w, hh, st) => `${w}x${hh}x${st}`;

async function loadEstimates() {
  await Promise.all(SIZES.map(async (s) => {
    for (const st of new Set([9, form.steps])) {
      try { estimates.set(estKey(s.w, s.h, st), (await api('GET', `/api/images/estimate?width=${s.w}&height=${s.h}&steps=${st}`)).ms); } catch { /* keep the old one */ }
    }
  }));
  renderForm();
}

function estFor(s, steps) {
  return estimates.get(estKey(s.w, s.h, steps)) ?? (s.key === 'draft' ? 75000 : 180000);
}

function renderForm() {
  $('[data-sizes]', root).innerHTML = String(h`${SIZES.map((s) => h`<button class="chip${form.size === s.key ? ' on' : ''}" data-size="${s.key}">${s.label} <small>${s.small || `约 ${about(estFor(s, 9))}`}</small></button>`)}`);
  $('[data-counts]', root).innerHTML = String(h`${[1, 2, 3, 4].map((n) => h`<button class="chip${form.count === n ? ' on' : ''}" data-count="${n}">${n}</button>`)}`);
  $('[data-adv-label]', root).textContent = `高级 · ${form.steps} 步 · ${form.seedMode === 'fixed' && form.seed ? `种子 ${form.seed}` : '随机种子'} ›`;
  $('[data-steps]', root).value = String(form.steps);
  $('[data-steps-v]', root).textContent = String(form.steps);
  for (const b of root.querySelectorAll('[data-seed]')) b.classList.toggle('on', b.dataset.seed === form.seedMode);
  $('[data-seed-v]', root).disabled = form.seedMode !== 'fixed';
  const total = estFor(size(), form.steps) * form.count;
  $('[data-eta]', root).textContent = `· ${form.count} 张约 ${about(total)}`;
}

function renderSource() {
  const el = $('[data-src]', root);
  el.innerHTML = form.source ? String(h`<div class="src-chip"><span>来自会话「${form.source.chat_title}」第 ${form.source.index} 段</span><button data-act="unsource" title="不记来源">×</button></div>`) : '';
}

function showErr(msg) { const e = $('[data-err]', root); e.textContent = msg; e.hidden = false; }
function hideErr() { $('[data-err]', root).hidden = true; }

async function startDraft() {
  const text = $('[data-zh]', root).value.trim();
  if (!text) { $('[data-zh]', root).focus(); return; }
  if (draftJob) return;
  hideErr();
  try {
    const r = await api('POST', '/api/drafts', { kind: 'image', text });
    draftJob = r.job.id;
    draftText = '';
    $('[data-draft-label]', root).textContent = '写提示词中…';
    $('[data-prompt]', root).value = '';
    $('[data-prompt]', root).placeholder = 'Rocinante 正在写提示词…';
  } catch (e) {
    showErr(e.message);
  }
}

function finishDraft(job) {
  draftJob = null;
  $('[data-draft-label]', root).textContent = '写成提示词';
  const prompt = $('[data-prompt]', root);
  prompt.placeholder = 'an adult woman, 30 years old, sitting by a cafe window on a rainy night, warm tungsten light, 35mm film photo';
  if (job.status === 'done') prompt.value = job.progress?.text || draftText;
  else if (job.status === 'failed') { prompt.value = ''; showErr(jobError(job)); }
  autoGrow(prompt, 320);
}

function applyParams(a) {
  $('[data-prompt]', root).value = a.prompt;
  autoGrow($('[data-prompt]', root), 320);
  const s = SIZES.find((x) => x.w === a.width && x.h === a.height);
  if (s) form.size = s.key;
  form.steps = a.params?.steps || 9;
  form.seed = String(a.params?.seed ?? '');
  form.seedMode = form.seed ? 'fixed' : 'random';
  form.count = 1;
  $('[data-seed-v]', root).value = form.seed;
  $('[data-adv]', root).hidden = false;
  renderForm();
  root.querySelector('.form').scrollTop = 0;
  toast('参数已填回表单');
}

async function submit(params) {
  hideErr();
  try {
    await api('POST', '/api/images', params);
    root.querySelector('.results').scrollTop = 0;
  } catch (e) {
    if (e.code === 'guard') showErr(e.message);
    else toast(e.message, true);
  }
}

function go_() {
  const prompt = $('[data-prompt]', root).value.trim();
  if (!prompt) { showErr('先写画面描述，或者用中文说想要的画面，让 Rocinante 写成提示词。'); return; }
  const s = size();
  submit({
    prompt, width: s.w, height: s.h, steps: form.steps, count: form.count,
    seed: form.seedMode === 'fixed' && form.seed !== '' ? Number(form.seed) : undefined,
    source_message_id: form.source?.message_id,
  });
}

// ── grid ────────────────────────────────────────────────────────────────
function runTile(j, etas) {
  const ar = `${j.params.width}/${j.params.height}`;
  if (j.status === 'running') {
    const p = j.progress || {};
    if (p.phase === 'generating') {
      return h`<div class="tile run" data-job="${j.id}" style="aspect-ratio:${ar}">${raw(ring(imageFraction(j)))}<b>第 ${p.step} / ${p.total} 步</b>${leftText(imageRemaining(j), spoken)}<button data-cancel="${j.id}">取消</button></div>`;
    }
    return h`<div class="tile run" data-job="${j.id}" style="aspect-ratio:${ar}">${raw(ring(0.25, false, true))}<b>${p.phase === 'remote_queued' ? '排队中（模型机忙）' : p.phase === 'unloading' ? '正在卸载文字模型…' : '正在加载图片模型…'}</b>约 ${spoken(imageRemaining(j))}<button data-cancel="${j.id}">取消</button></div>`;
  }
  const eta = etas.get(j.id) || 0;
  const nth = j.params.count > 1 ? `第 ${j.params.index} 张 · ` : '';
  return h`<div class="tile run" data-job="${j.id}" style="aspect-ratio:${ar}"><b style="font-weight:500;color:var(--text-2)">排队中</b>${nth}${startsIn(eta)}<button data-cancel="${j.id}">取消</button></div>`;
}

function failTile(j) {
  return h`<div class="tile fail" data-job="${j.id}" style="aspect-ratio:${j.params.width}/${j.params.height}"><b>没有出图</b><span>${jobError(j)}</span>
    <div class="acts"><button data-retry="${j.id}">重试</button><button data-dismiss="${j.id}">关闭</button></div></div>`;
}

function doneTile(a) {
  const el = a.params?.elapsed_ms;
  return h`<div class="tile ph media" data-asset="${a.id}" style="aspect-ratio:${a.width}/${a.height}" tabindex="0">
    <img src="${a.thumb}" alt="" loading="lazy"><div class="shade"></div>
    ${a.favorite ? h`<span class="fav">♥</span>` : ''}
    <div class="cap"><span>${a.width}×${a.height}</span><span>${el ? clock(el) : ''}</span></div>
    <div class="over"><div class="l1"><button data-act="animate">${raw(ICON.move)}让它动起来</button><span class="r"><button data-act="fav" title="收藏">${a.favorite ? '♥' : '♡'}</button><button data-act="menu" title="更多">⋯</button></span></div>
      <div class="l2"><button data-act="again">再来一张</button>·<button data-act="reuse">复用参数</button></div></div></div>`;
}

function liveImageJobs() {
  const running = active().filter((j) => j.kind === 'image' && j.status === 'running');
  const queued = localQueue().filter((j) => j.kind === 'image');
  return [...running, ...queued];
}

function renderGrid() {
  if (!root) return;
  const etas = queueEtas();
  const live = liveImageJobs();
  const failed = recent(20).filter((j) => j.kind === 'image' && j.status === 'failed' && !dismissed.has(j.id));
  const grid = $('[data-grid]', root);
  if (!live.length && !failed.length && !feed.items.length && feed.done) {
    grid.innerHTML = String(h`<p class="note results-empty" style="grid-column:1/-1">出好的图会出现在这里，也会存进图库。</p>`);
    return;
  }
  grid.innerHTML = String(h`${live.map((j) => runTile(j, etas))}${failed.map(failTile)}${feed.items.map(doneTile)}`);
}

/** Every second: only the running/queued tiles change. */
function renderRunning() {
  const etas = queueEtas();
  for (const j of liveImageJobs()) {
    const el = root.querySelector(`[data-job="${CSS.escape(j.id)}"]`);
    if (!el) return renderGrid();
    const html = String(runTile(j, etas));
    if (el.outerHTML !== html) el.outerHTML = html;
  }
}

function onJob(job, prev) {
  if (job.kind === 'draft' && job.id === draftJob && ['done', 'failed', 'cancelled'].includes(job.status)) finishDraft(job);
  if (job.kind !== 'image') return;
  if (job.status === 'done' && prev?.status !== 'done') {
    estimates.clear();
    loadEstimates();
  }
  if (!prev || prev.status !== job.status) renderGrid();
  else if (root.offsetParent) renderRunning();
}

async function onClick(e) {
  const t = e.target;
  const c = t.closest('[data-cancel]');
  if (c) { api('DELETE', `/api/jobs/${c.dataset.cancel}`).catch((er) => toast(er.message, true)); return; }
  const r = t.closest('[data-retry]');
  if (r) { api('POST', `/api/jobs/${r.dataset.retry}/retry`, {}).catch((er) => toast(er.message, true)); return; }
  const d = t.closest('[data-dismiss]');
  if (d) {
    dismissed.add(d.dataset.dismiss);
    localStorage.setItem('darkroom.dismissed', JSON.stringify([...dismissed].slice(-200)));
    renderGrid();
    return;
  }
  const sz = t.closest('[data-size]');
  if (sz) { form.size = sz.dataset.size; renderForm(); return; }
  const ct = t.closest('[data-count]');
  if (ct) { form.count = Number(ct.dataset.count); renderForm(); return; }
  const sd = t.closest('[data-seed]');
  if (sd) {
    form.seedMode = sd.dataset.seed;
    if (form.seedMode === 'fixed' && !form.seed) { form.seed = String(Math.floor(Math.random() * 2 ** 31)); $('[data-seed-v]', root).value = form.seed; }
    renderForm();
    return;
  }
  const tile = t.closest('[data-asset]');
  const act = t.closest('[data-act]')?.dataset.act;
  if (tile && !act) {
    if (hoverNone.matches && !tile.classList.contains('reveal')) {
      root.querySelectorAll('.tile.reveal').forEach((x) => x.classList.remove('reveal'));
      tile.classList.add('reveal');
      return;
    }
    openLightbox(tile.dataset.asset);
    return;
  }
  if (!act) return;
  const asset = tile ? feed.items.find((a) => a.id === tile.dataset.asset) : null;
  if (act === 'draft') startDraft();
  if (act === 'go') go_();
  if (act === 'adv') { const a = $('[data-adv]', root); a.hidden = !a.hidden; }
  if (act === 'unsource') { form.source = null; renderSource(); }
  if (!asset) return;
  if (act === 'animate') go('video', asset.id);
  if (act === 'fav') {
    const res = await api('PATCH', `/api/assets/${asset.id}`, { favorite: !asset.favorite });
    Object.assign(asset, res.asset);
    renderGrid();
  }
  if (act === 'again') submit({ prompt: asset.prompt, width: asset.width, height: asset.height, steps: asset.params?.steps || 9, count: 1, source_message_id: asset.source_message_id || undefined });
  if (act === 'reuse') applyParams(asset);
  if (act === 'menu') {
    openMenu(t.closest('[data-act]'), [
      { label: '下载', onClick: () => { const a = document.createElement('a'); a.href = `${asset.url}?download=1`; a.download = ''; a.click(); } },
      { label: '删除', danger: true, onClick: async () => {
        if (!await confirmDelete(asset)) return;
        await api('DELETE', `/api/assets/${asset.id}`);
      } },
    ], { align: 'right' });
  }
}
