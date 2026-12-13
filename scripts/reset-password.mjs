#!/usr/bin/env node
// Forgot the password: clear it and turn LAN access off. Run it on this Mac, then open
// the page here and set a new one. Works while the service is running.
import path from 'node:path';
import { loadConfig } from '../server/config.mjs';
import { openDb } from '../server/db.mjs';

const cfg = loadConfig();
const store = openDb(path.join(cfg.dataDir, 'darkroom.db'));
store.setSetting('password_hash', undefined);
store.setSetting('lan_access', false);
store.setSetting('auth_epoch', Date.now());
store.close();
console.log('口令已清除，局域网访问已关闭。在这台 Mac 上打开暗房，重新设一个口令。');
