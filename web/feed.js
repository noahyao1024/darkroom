// A paged list of assets (newest first) with live inserts and deletes.
import { api } from './util.js';
import { on } from './store.js';

export function createFeed({ kind = '', favorite = false, unused = false, pageSize = 60, onChange = () => {} } = {}) {
  const f = {
    items: [], counts: null, next: null, done: false, loading: false, kind, favorite, unused,
    async reset(opts = {}) {
      Object.assign(f, opts, { items: [], next: null, done: false });
      await f.loadMore();
    },
    async loadMore() {
      if (f.loading || f.done) return;
      f.loading = true;
      try {
        const q = new URLSearchParams({ limit: String(pageSize) });
        if (f.kind) q.set('kind', f.kind);
        if (f.favorite) q.set('favorite', '1');
        if (f.unused) q.set('unused', '1');
        if (f.next) q.set('before', f.next);
        const r = await api('GET', `/api/assets?${q}`);
        const seen = new Set(f.items.map((a) => a.id));
        f.items.push(...r.items.filter((a) => !seen.has(a.id)));
        f.counts = r.counts;
        f.next = r.next;
        f.done = !r.next;
      } catch { f.done = true; } finally { f.loading = false; }
      onChange();
    },
    matches(a) { return (!f.kind || a.kind === f.kind) && (!f.favorite || a.favorite) && (!f.unused || !a.post_count); },
    observe(sentinel) {
      const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) f.loadMore(); }, { rootMargin: '600px' });
      io.observe(sentinel);
      f.io = io;
      return io;
    },
    /** Stop listening (feeds that live in a dialog). */
    dispose() { off(); f.io?.disconnect(); },
  };
  const off = on('asset', (d) => {
    if (d.deleted) {
      const before = f.items.length;
      f.items = f.items.filter((a) => a.id !== d.deleted);
      if (f.counts && before !== f.items.length) f.counts.all = Math.max(0, f.counts.all - 1);
      onChange();
    } else if (d.asset) {
      const i = f.items.findIndex((a) => a.id === d.asset.id);
      if (i >= 0) f.items[i] = d.asset;
      else if (f.matches(d.asset)) {
        f.items.unshift(d.asset);
        if (f.counts) { f.counts.all++; f.counts[d.asset.kind]++; }
      }
      onChange();
    }
  });
  return f;
}
