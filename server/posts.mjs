// 发布 (design §13): creator posts prepared locally and published manually.
//
// The server never signs in to or communicates with any publishing platform: no login, no automated
// posting, no remote scheduling, and no scraping of subscriber or revenue data.

export const POST_KINDS = ['free', 'paid', 'message'];
export const MAX_POST_ASSETS = 20;
export const MAX_TAGS = 30;

// The AI label. Always the last tag of an exported caption; there is no switch and it is not a
// configurable default tag (design §13.1).
export const AI_TAG = 'ai';

const TAG_RE = /^[\p{L}\p{N}_]{1,40}$/u;
const HASHTAG = /#([\p{L}\p{N}_]+)/gu;
const TRAILING_HASHTAGS = /(?:\s*#[\p{L}\p{N}_]+)+\s*$/u;
const INLINE_AI = /#(ai)(?![\p{L}\p{N}_])/giu;

/**
 * Tags as typed ("#rainy night, cafe" or an array) → { tags, bad }.
 * Drops the leading #, duplicates (any case) and `ai`, which is added on export anyway.
 */
export function normalizeTags(input) {
  const parts = Array.isArray(input) ? input.map(String) : String(input ?? '').split(/[\s,，、#]+/);
  const tags = [];
  const seen = new Set([AI_TAG]);
  let bad = null;
  for (const p of parts) {
    const t = p.trim().replace(/^#+/, '');
    if (!t) continue;
    if (!TAG_RE.test(t)) { bad = bad || t; continue; }
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    tags.push(t);
  }
  return { tags: tags.slice(0, MAX_TAGS), bad };
}

/**
 * The text "复制文案" copies: caption, a blank line, then the tags with `#ai` last, exactly once.
 * A run of hashtags at the end of the caption joins the tag line. A `#ai` inside a sentence keeps
 * its word and gives up the `#`, so the text still ends with the one `#ai`.
 */
export function exportText(caption = '', tags = []) {
  let body = String(caption ?? '').trim();
  const own = [];
  const tail = TRAILING_HASHTAGS.exec(body);
  if (tail) {
    own.push(...[...tail[0].matchAll(HASHTAG)].map((m) => m[1]));
    body = body.slice(0, tail.index).trim();
  }
  body = body.replace(INLINE_AI, '$1');
  const seen = new Set([...body.matchAll(HASHTAG)].map((m) => m[1].toLowerCase()));
  seen.add(AI_TAG);
  const line = [];
  for (const t of [...own, ...tags]) {
    const k = t.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    line.push(`#${t}`);
  }
  line.push(`#${AI_TAG}`);
  return body ? `${body}\n\n${line.join(' ')}` : line.join(' ');
}

/** 草稿 → 已排期 by itself once a post has items, a caption and a time; 已发布 only by hand. */
export function postStatus({ status, caption, planned_at }, assetCount) {
  if (status === 'posted') return 'posted';
  return assetCount > 0 && String(caption || '').trim() && planned_at ? 'scheduled' : 'draft';
}

/** Scheduled and its time has come (server clock). */
export const isDue = (post, t = Date.now()) => post.status === 'scheduled' && !!post.planned_at && post.planned_at <= t;

/** "2026-12-15" → [start, end) of that day in the server's local time zone, or null. */
export function dayRange(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day || ''));
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  const start = new Date(y, mo, d);
  if (start.getMonth() !== mo || start.getDate() !== d) return null;
  return [start.getTime(), new Date(y, mo, d + 1).getTime()];
}

/** A clean https:// web URL (for a published post link or a publishing platform home page). */
export function postedUrl(input) {
  const s = String(input ?? '').trim();
  if (!s || s.length > 500 || !/^https:\/\//i.test(s) || /[\s\x00-\x1f\x7f]/.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' || u.port || u.username || u.password) return null;
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/i.test(u.hostname)) return null;
    return u.href;
  } catch { return null; }
}

/** First sentence of the caption, for lists. */
export function captionTitle(caption) {
  const s = String(caption || '').trim().split(/\n|(?<=[。！？!?])|(?<=\.)\s/)[0] || '';
  return s.replace(/[。.]$/, '').slice(0, 80);
}
