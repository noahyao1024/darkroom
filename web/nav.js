// Hash routes: #write[/<chat>[/<message>]]  #image  #video[/<asset>|none]  #library[/<asset>]  #publish[/<post>]  #settings
export const VIEWS = ['write', 'image', 'video', 'library', 'publish', 'settings'];

export function parseHash() {
  const [view, ...rest] = (location.hash || '#write').slice(1).split('/');
  return { view: VIEWS.includes(view) ? view : 'write', param: rest.join('/') || null };
}

export function go(view, param) {
  const next = `#${view}${param ? `/${param}` : ''}`;
  if (location.hash === next) window.dispatchEvent(new HashChangeEvent('hashchange'));
  else location.hash = next;
}

// Hand-offs between views that do not belong in the URL (e.g. "画成图" carries a message).
const handoffs = new Map();
export const handoff = (key, value) => handoffs.set(key, value);
export const takeHandoff = (key) => { const v = handoffs.get(key); handoffs.delete(key); return v; };
