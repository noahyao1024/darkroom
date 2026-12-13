#!/usr/bin/env node
// First run over the internet with a pairing code (docs/design.md §14.4). Run it on the server:
//   node scripts/setup.mjs open [--hours 72]   open first-run setup (only while no password is set)
//   node scripts/setup.mjs status              the window and the pending requests (nothing secret)
//   node scripts/setup.mjs confirm 123-456     make that request's password the password
//   node scripts/setup.mjs close               close the window and drop the pending requests
// With a private settings file: node --env-file=<file> scripts/setup.mjs …
// Not available when the server signs people in with Cloudflare Access (DARKROOM_AUTH=cloudflare-access).
import path from 'node:path';
import { loadConfig } from '../server/config.mjs';
import { openDb } from '../server/db.mjs';
import * as setup from '../server/setup.mjs';

const when = (t) => new Date(t).toLocaleString('zh-CN', { hour12: false });
const who = (r) => `${when(r.created_at)} · ${r.ip || '未知地址'} · ${r.ua ? r.ua.slice(0, 60) : '未知浏览器'}`;

function run(store, [cmd, ...args]) {
  if (cmd === 'open') {
    const i = args.indexOf('--hours');
    const hours = i >= 0 ? Number(args[i + 1]) : 72;
    if (!(hours > 0 && hours <= 168)) return [1, '--hours 要在 1 到 168 之间。'];
    const r = setup.openWindow(store, hours);
    if (r.error) return [1, '已经设了口令，不需要首次设置。忘了口令先运行 scripts/reset-password.mjs。'];
    return [0, `首次设置已开放，到 ${when(r.until)} 为止。对方设好口令后会看到一个配对码，用 confirm <配对码> 确认。`];
  }
  if (cmd === 'status') {
    const s = setup.status(store);
    const lines = [s.password_set ? '已经设了口令。' : s.open_until ? `首次设置开放中，到 ${when(s.open_until)} 为止。` : '首次设置没有开放。'];
    lines.push(s.pending.length ? `待确认 ${s.pending.length} 条：` : '没有待确认的请求。');
    for (const r of s.pending) lines.push(`  ${r.code}  ${who(r)}  （${when(r.expires_at)} 过期）`);
    return [0, lines.join('\n')];
  }
  if (cmd === 'confirm') {
    const r = setup.confirm(store, args[0]);
    if (r.error === 'bad_code') return [1, '配对码是 6 位数字，例如 123-456。'];
    if (r.error === 'password_set') return [1, '已经设了口令，没有确认任何请求。'];
    if (r.error === 'not_found') return [1, '找不到这个配对码：可能输错了、已经过期，或者首次设置已经关闭。用 status 看看。'];
    return [0, [
      `已确认 ${r.request.code}：${who(r.request)}`,
      '口令已设好，首次设置已关闭；那个浏览器会自动进入暗房。',
      r.dropped ? `同时丢弃了 ${r.dropped} 条其他待确认的请求。` : '没有其他待确认的请求。',
    ].join('\n')];
  }
  if (cmd === 'close') {
    const n = setup.closeWindow(store);
    return [0, `首次设置已关闭${n ? `，丢弃了 ${n} 条待确认的请求` : ''}。`];
  }
  return [2, '用法：node scripts/setup.mjs open [--hours 72] | status | confirm <配对码> | close'];
}

const cfg = loadConfig();
const store = openDb(path.join(cfg.dataDir, 'darkroom.db'));
// Cloudflare Access mode (design §14.8) has no password and so no first run. The server records its
// mode in the database, so this holds even when the script runs without the server's settings file.
const accessMode = !!cfg.access || store.getSetting('auth_mode') === 'cloudflare-access';
let result;
try {
  result = accessMode ? [1, '暗房用 Cloudflare Access 登录（DARKROOM_AUTH=cloudflare-access）：没有口令，也没有首次设置。'] : run(store, process.argv.slice(2));
} finally { store.close(); }
const [code, text] = result;
(code ? console.error : console.log)(text);
process.exitCode = code;
