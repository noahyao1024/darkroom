// Files on disk: thumbnails, first-frame JPEGs, sizes, and serving /media with Range (design §7, §8).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { yyyymm } from './util.mjs';

const run = promisify(execFile);

export function mediaFile(mediaDir, id, ext, t = Date.now()) {
  const dir = path.join(mediaDir, yyyymm(t));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return path.join(dir, `${id}.${ext}`);
}

export const thumbPath = (dataDir, id) => path.join(dataDir, 'thumbs', `${id}.jpg`);

/** Long edge 512 JPEG via sips (design §7). */
export async function makeThumb(src, dest) {
  await fsp.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
  await run('/usr/bin/sips', ['-Z', '512', '-s', 'format', 'jpeg', '-s', 'formatOptions', '82', src, '--out', dest]);
  return dest;
}

// Quick Look can hang on a file it does not understand; these get killed on shutdown.
const pending = new Set();
export function killPendingThumbs() {
  for (const child of pending) child.kill('SIGKILL');
  pending.clear();
}

/** Cover for a text-to-video clip: Quick Look renders a frame, then sips makes the JPEG. */
export async function makeVideoThumb(src, dest, timeoutMs = 20000) {
  const tmp = await fsp.mkdtemp(path.join(path.dirname(dest), '.ql-'));
  try {
    await new Promise((resolve, reject) => {
      const child = execFile('/usr/bin/qlmanage', ['-t', '-s', '512', '-o', tmp, src], { timeout: timeoutMs, killSignal: 'SIGKILL' }, (err) => {
        pending.delete(child);
        if (err) reject(err); else resolve();
      });
      pending.add(child);
    });
    const png = path.join(tmp, `${path.basename(src)}.png`);
    await makeThumb(png, dest);
    return dest;
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}

/** First frame for a video provider: JPEG quality 90 as a data URL (design §5.3, §5.4). */
export async function jpegDataUrl(src, tmpDir) {
  await fsp.mkdir(tmpDir, { recursive: true, mode: 0o700 });
  const out = path.join(tmpDir, `frame-${process.pid}-${Date.now()}.jpg`);
  try {
    await run('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '90', src, '--out', out]);
    return `data:image/jpeg;base64,${(await fsp.readFile(out)).toString('base64')}`;
  } finally {
    await fsp.rm(out, { force: true });
  }
}

/** Width and height from a PNG header. */
export function pngSize(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const b = Buffer.alloc(24);
    fs.readSync(fd, b, 0, 24, 0);
    if (b.toString('ascii', 12, 16) !== 'IHDR') return null;
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  } finally {
    fs.closeSync(fd);
  }
}

/** Width and height of the first video track, read from the MP4 'tkhd' boxes. */
export function mp4Size(buf) {
  let i = buf.indexOf('tkhd');
  while (i > 4) {
    const version = buf[i + 4];
    // After the box header: version/flags (4), times and ids (v0: 20, v1: 32), reserved (8),
    // layer, group, volume, reserved (8), matrix (36), then width and height as 16.16.
    const off = i + 4 + 4 + (version === 1 ? 32 : 20) + 8 + 8 + 36;
    if (off + 8 <= buf.length) {
      const w = buf.readUInt32BE(off) >>> 16;
      const h = buf.readUInt32BE(off + 4) >>> 16;
      if (w && h) return { width: w, height: h };
    }
    i = buf.indexOf('tkhd', i + 4);
  }
  return null;
}

/** Whether these bytes start like an MP4 (an `ftyp` box first). */
export const isMp4 = (buf) => buf.length >= 8 && buf.toString('latin1', 4, 8) === 'ftyp';

/**
 * Whether an MP4 is all there, as far as its own structure says: its top-level boxes are walked, and the
 * media (`mdat`) or the index (`moov`, `moof`) must not claim more bytes than the file has, and an index
 * must be among them. Lenient on purpose about anything else, so that only a file that is plainly cut
 * short fails: bytes after the last box, or an unknown box that runs over, are not held against it.
 */
export function mp4Whole(buf) {
  let off = 0;
  let index = false;
  while (off + 8 <= buf.length) {
    let size = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    if (size === 1) {
      if (off + 16 > buf.length) break;
      size = Number(buf.readBigUInt64BE(off + 8));
    } else if (size === 0) size = buf.length - off; // "to the end of the file"
    const vital = type === 'mdat' || type === 'moov' || type === 'moof';
    if (size < 8 || off + size > buf.length) {
      if (vital) return false;
      break; // not a box we need: stop reading, do not judge
    }
    if (type === 'moov' || type === 'moof') index = true;
    off += size;
  }
  return index;
}

const TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.mp4': 'video/mp4' };

/** Stream a file with Range support and no caching (design §8). */
export async function serveFile(req, res, file, { download } = {}) {
  let stat;
  try { stat = await fsp.stat(file); } catch { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end('{"error":"not_found"}'); return; }
  const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' };
  if (download) headers['Content-Disposition'] = `attachment; filename="${download}"`;
  const range = req.headers.range && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : Math.max(0, stat.size - Number(range[2]));
    let end = range[1] && range[2] ? Math.min(Number(range[2]), stat.size - 1) : stat.size - 1;
    if (start > end || start >= stat.size) {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${stat.size}` });
      res.end();
      return;
    }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}
