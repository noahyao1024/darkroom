#!/usr/bin/env node
// Forgot the password: clear it and turn LAN access off. Run it on this Mac, then open
// the page here and set a new one. Works while the service is running.
import path from 'node:path';
import { loadConfig } from '../server/config.mjs';
import { openDb } from '../server/db.mjs';

const cfg = loadConfig();
const store = openDb(path.join(cfg.dataDir, 'darkroom.db'));
store.setSetting('password_hash', undefined);
store.setSetting('password_remote_ok', undefined);
store.setSetting('setup_open_until', undefined);
store.deleteAllSetup();
store.setSetting('lan_access', false);
store.setSetting('auth_epoch', Date.now());
const accessMode = !!cfg.access || store.getSetting('auth_mode') === 'cloudflare-access';
store.close();
if (accessMode) {
  console.log('口令已清除。这台服务器用 Cloudflare Access 登录（DARKROOM_AUTH=cloudflare-access），口令本来就不用；能登录的账号在 DARKROOM_OWNER_EMAILS 里。');
} else {
  console.log('口令已清除，局域网访问已关闭。在这台 Mac 上打开暗房，重新设一个口令。');
  if (cfg.publicUrl) console.log('公网模式：在这之前所有远程请求都会被拒绝（403）。要从外网设口令，运行 node scripts/setup.mjs open。');
}
