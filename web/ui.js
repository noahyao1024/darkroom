// Dialogs, menus and toasts.
import { $, h, esc } from './util.js';

const overlays = () => document.getElementById('overlays');

export function toast(msg, bad = false, ms = 3600) {
  const el = document.createElement('div');
  el.className = `toast${bad ? ' bad' : ''}`;
  el.textContent = msg;
  document.getElementById('toasts').append(el);
  setTimeout(() => el.remove(), ms);
}

/**
 * openDialog({ title, body (html), actions: [{ label, kind, onClick }], wide, cls, onMount, dismiss })
 * onClick may return false (or a promise of false) to keep the dialog open.
 */
export function openDialog({ title, body = '', actions = [], wide = false, cls = '', onMount, dismiss = true }) {
  const wrap = document.createElement('div');
  wrap.className = `overlay ${cls}`;
  wrap.innerHTML = String(h`<div class="dialog${wide ? ' wide' : ''}" role="dialog" aria-modal="true">
    ${title ? h`<h3>${title}</h3>` : ''}<div class="db"></div><div class="acts"></div></div>`);
  $('.db', wrap).innerHTML = String(body);
  const acts = $('.acts', wrap);
  if (!actions.length) acts.remove();
  const close = () => { wrap.remove(); document.removeEventListener('keydown', onKey); };
  for (const a of actions) {
    const b = document.createElement('button');
    b.className = `btn${a.kind ? ` ${a.kind}` : ''}`;
    b.textContent = a.label;
    b.onclick = async () => {
      b.disabled = true;
      try {
        const keep = a.onClick ? await a.onClick({ close, el: wrap }) : undefined;
        if (keep !== false) close();
      } finally { b.disabled = false; }
    };
    acts.append(b);
  }
  const onKey = (e) => {
    if (e.key === 'Escape' && dismiss) close();
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || e.target.tagName === 'INPUT')) {
      const primary = [...acts.querySelectorAll('.btn.primary')].pop();
      if (primary) { e.preventDefault(); primary.click(); }
    }
  };
  document.addEventListener('keydown', onKey);
  if (dismiss) wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) close(); });
  overlays().append(wrap);
  onMount?.(wrap, close);
  setTimeout(() => $('input, textarea, select', wrap)?.focus(), 30);
  return { el: wrap, close };
}

export function confirmBox(title, text, okLabel = '确定', danger = false) {
  return new Promise((resolve) => {
    let done = false;
    const d = openDialog({
      title, body: h`<p>${text}</p>`,
      actions: [
        { label: '取消', onClick: () => { done = true; resolve(false); } },
        { label: okLabel, kind: danger ? 'danger' : 'primary', onClick: () => { done = true; resolve(true); } },
      ],
    });
    new MutationObserver((_, obs) => { if (!d.el.isConnected) { obs.disconnect(); if (!done) resolve(false); } }).observe(overlays(), { childList: true });
  });
}

/** promptBox({ title, text, value, placeholder, type, multiline, okLabel, validate }) → string | null */
export function promptBox({ title, text = '', value = '', placeholder = '', type = 'text', multiline = false, okLabel = '确定', validate }) {
  return new Promise((resolve) => {
    let done = false;
    const input = multiline
      ? h`<textarea class="field" rows="8" placeholder="${placeholder}">${value}</textarea>`
      : h`<input class="field small" type="${type}" value="${value}" placeholder="${placeholder}" autocomplete="off">`;
    const d = openDialog({
      title,
      body: h`${text ? h`<p>${text}</p>` : ''}${input}<p class="err" hidden></p>`,
      actions: [
        { label: '取消', onClick: () => { done = true; resolve(null); } },
        {
          label: okLabel, kind: 'primary',
          onClick: async ({ el }) => {
            const v = $('input, textarea', el).value;
            const problem = validate ? await validate(v) : null;
            if (problem) { const e = $('.err', el); e.textContent = problem; e.hidden = false; return false; }
            done = true; resolve(v); return true;
          },
        },
      ],
    });
    new MutationObserver((_, obs) => { if (!d.el.isConnected) { obs.disconnect(); if (!done) resolve(null); } }).observe(overlays(), { childList: true });
  });
}

let menuEl = null;
export function closeMenu() { menuEl?.remove(); menuEl = null; }

/** items: [{ label, sub, on, danger, tags: [html], onClick } | { header }] */
export function openMenu(anchor, items, { align = 'left', width } = {}) {
  closeMenu();
  const m = document.createElement('div');
  m.className = 'menu';
  if (width) m.style.width = `${width}px`;
  for (const it of items) {
    if (it.header) { const hd = document.createElement('h4'); hd.textContent = it.header; m.append(hd); continue; }
    const b = document.createElement('button');
    b.className = `${it.danger ? 'danger' : ''}${it.on ? ' on' : ''}`;
    b.innerHTML = it.sub || it.tags
      ? `<span class="mi"><span>${esc(it.label)}</span>${it.sub ? `<small>${esc(it.sub)}</small>` : ''}</span>${it.tags ? `<span class="tags">${it.tags.join('')}</span>` : ''}`
      : esc(it.label);
    b.onclick = (e) => { e.stopPropagation(); closeMenu(); it.onClick?.(); };
    m.append(b);
  }
  document.body.append(m);
  const r = anchor.getBoundingClientRect();
  const mw = m.offsetWidth;
  const mh = m.offsetHeight;
  let left = align === 'right' ? r.right - mw : r.left;
  left = Math.max(8, Math.min(left, innerWidth - mw - 8));
  let top = r.bottom + 6;
  if (top + mh > innerHeight - 8) top = Math.max(8, r.top - mh - 6);
  m.style.left = `${left}px`;
  m.style.top = `${top}px`;
  menuEl = m;
  setTimeout(() => document.addEventListener('mousedown', function off(e) {
    if (!m.contains(e.target)) { closeMenu(); document.removeEventListener('mousedown', off); }
  }), 0);
  return m;
}
