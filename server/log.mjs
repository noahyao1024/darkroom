// Operational log. Only whitelisted, non-content fields are ever written:
// no prompts, no chat text, no keys (design §7). Unknown fields are dropped.
import fs from 'node:fs';
import path from 'node:path';

// `provider` is a video provider's id (design §5.4): one of the names this version knows, never free text.
const ALLOWED = new Set(['job', 'kind', 'lane', 'status', 'ms', 'code', 'http', 'port', 'host', 'count', 'provider']);
let file = null;

export function initLog(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  file = path.join(dir, 'darkroom.log');
}

export function log(event, fields = {}) {
  const rec = { t: new Date().toISOString(), event: String(event).slice(0, 40) };
  for (const [k, v] of Object.entries(fields)) {
    if (!ALLOWED.has(k) || v === undefined || v === null) continue;
    rec[k] = typeof v === 'number' ? v : String(v).slice(0, 60);
  }
  const line = JSON.stringify(rec) + '\n';
  if (file) fs.appendFile(file, line, () => {});
  if (process.env.DARKROOM_LOG_STDOUT === '1') process.stdout.write(line);
}
