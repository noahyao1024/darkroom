// One asset in full: player or picture, actions, source chain, posts it is in, info (design §3.3, §3.5, §13.3).
import { $, h, raw, api, money, spoken, when, secs, ICON, providerName } from './util.js';
import { confirmBox, toast, openDialog } from './ui.js';
import { go } from './nav.js';

export async function loadDetail(id) {
  return api('GET', `/api/assets/${id}`);
}

function params(a) {
  const p = a.params || {};
  if (a.kind === 'image') return `${a.width}×${a.height} · ${p.steps} 步 · 种子 ${p.seed}`;
  const priv = { private: '不留存', anonymized: '匿名转发' }[p.privacy] || '';
  return [`${secs(p.duration)} 秒`, p.resolution, p.model_name, priv].filter(Boolean).join(' · ');
}

export function chainHtml(chain, currentId) {
  return h`<div class="chain">${chain.map((c) => {
    const k = { text: '文字', image: '图片', video: '视频' }[c.level];
    if (c.deleted) return h`<div class="n gone"><span class="k">${k}</span>已删除</div>`;
    if (c.level === 'text') return h`<button class="n" data-chat="${c.chat_id}" data-msg="${c.message_id}"><span class="k">${k}</span>会话「${c.chat_title}」第 ${c.index} 段</button>`;
    const a = c.asset;
    const cur = a.id === currentId;
    const label = a.kind === 'image' ? `${a.width}×${a.height} · 种子 ${a.params?.seed ?? '—'}` : `${secs(a.params?.duration)} 秒${a.params?.resolution ? ` · ${a.params.resolution}` : ''} · ${a.params?.model_name || ''}`;
    return h`<button class="n${cur ? ' cur' : ''}" data-asset="${a.id}"><span class="k">${k}</span>${a.kind === 'image' && !cur ? h`<span class="th ph media"><img src="${a.thumb}" alt="" loading="lazy"></span>` : ''}${label}</button>`;
  })}</div>`;
}

export function infoHtml(a) {
  const p = a.params || {};
  const rows = [];
  rows.push(h`<dt>${a.kind === 'image' ? '提示词' : '动作'}</dt><dd class="mono">${a.prompt || '—'}</dd>`);
  rows.push(h`<dt>参数</dt><dd>${params(a)}</dd>`);
  if (a.kind === 'video') {
    const name = providerName(p.provider);
    rows.push(h`<dt>花费</dt><dd>${a.cost_usd !== null && a.cost_usd !== undefined ? `${money(a.cost_usd)} · ${name}` : `已退款 · ${name}`}</dd>`);
    // The provider kept its own copy of the clip (design §5.4): until when, or that it is gone by now.
    if (p.remote_expires_at) {
      const d = new Date(p.remote_expires_at);
      rows.push(h`<dt>云端副本</dt><dd>${p.remote_expires_at > Date.now() ? `${name} 上还有一份，${d.getMonth() + 1}月${d.getDate()}日到期后由它删除` : `${name} 上的那份已经到期删除`}</dd>`);
    }
  } else rows.push(h`<dt>花费</dt><dd>本机，不花钱</dd>`);
  rows.push(h`<dt>时间</dt><dd>${when(a.created_at)}${p.elapsed_ms ? ` · 用时 ${spoken(p.elapsed_ms)}` : ''}</dd>`);
  return h`<dl class="kv">${rows}</dl>`;
}

/** 「用在」: the posts this item is in (design §13.3). */
function usedInHtml(posts = []) {
  if (!posts.length) return h`<p class="note">还没用在帖子里。</p>`;
  const st = { draft: '草稿', scheduled: '已排期', posted: '已发布' };
  return h`<div class="chain used">${posts.map((p) => h`<button class="n" data-post="${p.id}"><span class="k">${st[p.status]}</span><span class="tt">${p.title || '（没有文案）'}</span></button>`)}</div>`;
}

/** Ask before deleting; says when posts not yet posted would lose it (design §13.2). Reads the counts fresh. */
export async function confirmDelete(a) {
  let n = a.unposted_count || 0;
  try { n = (await api('GET', `/api/assets/${a.id}`)).asset.unposted_count || 0; } catch { /* keep what we had */ }
  const base = a.kind === 'image' ? '图片文件会从这台 Mac 上删掉。用它做的视频会保留，来源里显示「已删除」。' : '视频文件会从这台 Mac 上删掉。';
  const posts = n ? `有 ${n} 条没发的帖子用了它，删除后会从这些帖子里移除。` : '';
  return confirmBox(a.kind === 'image' ? '删除这张图？' : '删除这段视频？', `${posts}${base}`, '删除', true);
}

/** 「做成帖子」: a new draft with these items, opened in 发布. */
export async function makePost(assetIds) {
  try {
    const r = await api('POST', '/api/posts', { asset_ids: assetIds });
    go('publish', r.post.id);
  } catch (e) { toast(e.message, true); }
}

export function mediaHtml(a, { autoplay = false } = {}) {
  if (a.kind === 'video') return h`<video class="player" src="${a.url}" poster="${a.thumb}" controls loop playsinline ${autoplay ? 'autoplay' : ''} preload="metadata"></video>`;
  return h`<img src="${a.url}" alt="">`;
}

/** Fill `el` with the detail of one asset and wire its buttons. */
export function renderDetail(el, { asset: a, chain, posts }, { onDeleted, onChanged, onClose, compact, noMedia } = {}) {
  el.innerHTML = String(h`
    ${onClose ? h`<button class="btn close" data-act="close">${raw(ICON.back)}返回</button>` : ''}
    ${noMedia ? '' : h`<div class="big" style="aspect-ratio:${a.width && a.height ? `${a.width}/${a.height}` : '832/1216'}">${mediaHtml(a)}</div>`}
    <div class="row" style="margin:14px 0 4px">
      <a class="btn" href="${a.url}?download=1" download>下载</a>
      <button class="btn" data-act="fav">${a.favorite ? '♥ 已收藏' : '♡ 收藏'}</button>
      <button class="btn" data-act="next">${a.kind === 'image' ? '让它动起来' : '再做一段'}</button>
      <button class="btn" data-act="post">做成帖子</button>
      <button class="btn danger" data-act="del" style="margin-left:auto">删除</button>
    </div>
    ${compact ? '' : h`<div class="label">来源</div>${chainHtml(chain, a.id)}`}
    <div class="label">用在</div>${usedInHtml(posts)}
    <div class="label">信息</div>${infoHtml(a)}`);

  el.onclick = async (e) => {
    const t = e.target.closest('[data-act], [data-chat], [data-asset], [data-post]');
    if (!t) return;
    if (t.dataset.chat) return go('write', `${t.dataset.chat}/${t.dataset.msg}`);
    if (t.dataset.post) return go('publish', t.dataset.post);
    if (t.dataset.asset) { if (t.dataset.asset !== a.id) go('library', t.dataset.asset); return; }
    const act = t.dataset.act;
    if (act === 'close') return onClose?.();
    if (act === 'fav') {
      const r = await api('PATCH', `/api/assets/${a.id}`, { favorite: !a.favorite });
      a.favorite = r.asset.favorite;
      t.textContent = a.favorite ? '♥ 已收藏' : '♡ 收藏';
      onChanged?.(r.asset);
    }
    if (act === 'next') {
      if (a.kind === 'image') go('video', a.id);
      else go('video', a.parent_asset_id || 'none');
    }
    if (act === 'post') return makePost([a.id]);
    if (act === 'del') {
      if (!await confirmDelete(a)) return;
      await api('DELETE', `/api/assets/${a.id}`);
      toast('已删除');
      onDeleted?.(a.id);
    }
  };
}

/** Big picture or player with its info, over the current page (图片区 and 视频区 "点开"). */
export async function openLightbox(id, hooks = {}) {
  let d;
  try { d = await loadDetail(id); } catch (e) { toast(e.message, true); return; }
  const dlg = openDialog({ cls: 'lightbox', body: '' });
  const box = $('.dialog', dlg.el);
  box.innerHTML = String(h`<div class="pic">${mediaHtml(d.asset, { autoplay: d.asset.kind === 'video' })}</div><div class="info"></div>`);
  renderDetail($('.info', box), d, {
    ...hooks,
    noMedia: true,
    onDeleted: (x) => { dlg.close(); hooks.onDeleted?.(x); },
  });
  $('.info', box).addEventListener('click', (e) => { if (e.target.closest('[data-act="next"], [data-act="post"], [data-chat], [data-asset], [data-post]')) dlg.close(); });
}
