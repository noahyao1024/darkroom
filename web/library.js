// 图库 (design §3.5, §13.3): mixed grid, filters, multi-select delete or post, detail with source chain.
import { $, h, raw, api, ICON, secs } from './util.js';
import { on } from './store.js';
import { confirmBox, toast } from './ui.js';
import { createFeed } from './feed.js';
import { takeHandoff } from './nav.js';
import { loadDetail, renderDetail, makePost } from './detail.js';

let root;
let feed;
let filter = 'all';
let current = null;
let selecting = false;
const picked = new Set();

export function init(section) {
  root = section;
  root.innerHTML = String(h`
    <div class="page">
      <div class="head"><h1>图库</h1><span class="sub">只存在这台 Mac 上</span><span class="sp"></span><button class="status" data-status data-sheet></button></div>
      <div class="body"><div class="lib">
        <div class="row" data-filters></div>
        <div class="grid" data-grid></div>
        <div class="more-sentinel" data-more></div>
        <div class="bulk" data-bulk hidden></div>
      </div></div>
    </div>
    <aside class="detail" data-detail><div class="empty">选一张图或一段视频，在这里看详情和来源。</div></aside>`);
  feed = createFeed({ onChange: () => { renderFilters(); renderGrid(); } });
  feed.observe($('[data-more]', root));
  root.addEventListener('click', onClick);
  on('asset', (d) => { if (d.deleted && current?.asset.id === d.deleted) clearDetail(); });
}

export async function show(param) {
  if (takeHandoff('library-filter') === 'unused' && filter !== 'unused') {
    filter = 'unused';
    await feed.reset({ kind: '', favorite: false, unused: true });
  }
  if (!feed.items.length && !feed.done) await feed.loadMore();
  renderFilters();
  renderGrid();
  if (param) select(param);
  else if (!current && feed.items[0] && matchMedia('(min-width: 761px)').matches) select(feed.items[0].id, { quiet: true });
}

function renderFilters() {
  const c = feed.counts || { all: 0, image: 0, video: 0 };
  const chip = (key, label, n) => h`<button class="chip${filter === key ? ' on' : ''}" data-filter="${key}">${label}${n !== undefined ? h` <small>${n}</small>` : ''}</button>`;
  $('[data-filters]', root).innerHTML = String(h`${chip('all', '全部', c.all)}${chip('image', '图片', c.image)}${chip('video', '视频', c.video)}${chip('unused', '还没用', c.unused)}${chip('fav', '♡ 收藏')}
    <span style="flex:1"></span><button class="chip${selecting ? ' on' : ''}" data-act="select">${selecting ? '完成' : '选择'}</button>`);
}

function tile(a) {
  const sel = selecting ? picked.has(a.id) : current?.asset.id === a.id;
  return h`<button class="tile ph media${sel ? ' sel' : ''}" data-asset="${a.id}" style="aspect-ratio:${a.width && a.height ? `${a.width}/${a.height}` : '832/1216'}">
    <img src="${a.thumb}" alt="" loading="lazy" data-fallback="${a.kind === 'video' ? 'video' : ''}" data-src="${a.url}"><div class="shade"></div>
    ${a.kind === 'video' ? h`<div class="play">${raw(ICON.play)}</div><div class="cap"><span>${secs(a.params?.duration)} 秒</span><span></span></div>` : ''}
    ${a.favorite ? h`<span class="fav">♥</span>` : ''}
    ${selecting ? h`<span class="check">${picked.has(a.id) ? '✓' : ''}</span>` : ''}</button>`;
}

function renderGrid() {
  const grid = $('[data-grid]', root);
  if (!feed.items.length && feed.done) {
    grid.innerHTML = String(h`<p class="note" style="grid-column:1/-1;padding:80px 0;text-align:center">${filter === 'fav' ? '还没有收藏。' : filter === 'unused' ? '都用在帖子里了。' : '这里还是空的。写作区的「画成图」、图片区的「出图」做出来的东西都会存在这里。'}</p>`);
  } else grid.innerHTML = String(h`${feed.items.map(tile)}`);
  const bulk = $('[data-bulk]', root);
  bulk.hidden = !selecting;
  if (selecting) bulk.innerHTML = String(h`<span>已选 ${picked.size} 项</span><span style="flex:1"></span><button class="btn" data-act="cancel-select">取消</button><button class="btn" data-act="bulk-post" ${picked.size && picked.size <= 20 ? '' : 'disabled'} title="${picked.size > 20 ? '一条帖子最多 20 个素材' : ''}">做成一条帖子</button><button class="btn danger" data-act="bulk-delete" ${picked.size ? '' : 'disabled'}>删除</button>`);
}

function clearDetail() {
  current = null;
  const el = $('[data-detail]', root);
  el.classList.remove('open');
  el.innerHTML = String(h`<div class="empty">选一张图或一段视频，在这里看详情和来源。</div>`);
  renderGrid();
}

async function select(id, { quiet } = {}) {
  let d;
  try { d = await loadDetail(id); } catch (e) { if (!quiet) toast(e.message, true); return; }
  current = d;
  const el = $('[data-detail]', root);
  el.classList.add('open');
  renderDetail(el, d, {
    onClose: () => { el.classList.remove('open'); history.replaceState(null, '', '#library'); },
    onDeleted: () => { clearDetail(); history.replaceState(null, '', '#library'); },
    onChanged: (a) => { const i = feed.items.findIndex((x) => x.id === a.id); if (i >= 0) feed.items[i] = a; renderGrid(); },
  });
  renderGrid();
}

async function onClick(e) {
  const t = e.target;
  const f = t.closest('[data-filter]');
  if (f) {
    filter = f.dataset.filter;
    await feed.reset({ kind: filter === 'image' || filter === 'video' ? filter : '', favorite: filter === 'fav', unused: filter === 'unused' });
    return;
  }
  const tl = t.closest('[data-asset]');
  if (tl) {
    if (selecting) {
      if (picked.has(tl.dataset.asset)) picked.delete(tl.dataset.asset); else picked.add(tl.dataset.asset);
      renderGrid();
    } else {
      history.replaceState(null, '', `#library/${tl.dataset.asset}`);
      select(tl.dataset.asset);
    }
    return;
  }
  const act = t.closest('[data-act]')?.dataset.act;
  if (act === 'select') { selecting = !selecting; picked.clear(); renderFilters(); renderGrid(); }
  if (act === 'cancel-select') { selecting = false; picked.clear(); renderFilters(); renderGrid(); }
  if (act === 'bulk-post') {
    const ids = [...picked]; // in the order they were picked
    selecting = false;
    picked.clear();
    renderFilters();
    renderGrid();
    return makePost(ids);
  }
  if (act === 'bulk-delete') {
    const n = picked.size;
    const inPosts = feed.items.filter((a) => picked.has(a.id) && a.unposted_count).length;
    const note = inPosts ? `其中 ${inPosts} 项用在还没发的帖子里，删除后会从那些帖子里移除。` : '';
    if (!await confirmBox(`删除 ${n} 项？`, `${note}文件会从这台 Mac 上删掉。删图片不连带删它做的视频。`, '删除', true)) return;
    try {
      const r = await api('DELETE', '/api/assets', { confirm: true, ids: [...picked] });
      toast(`已删除 ${r.deleted} 项`);
    } catch (er) { toast(er.message, true); }
    picked.clear();
    selecting = false;
    renderFilters();
    renderGrid();
  }
}
