// Boots a real Darkroom server on a random port with temp dirs and fake Ollama / mflux / Venice /
// OpenUncensored. Both video fakes are always there, so no test can reach a real video API.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server/server.mjs';
import { startFakeOllama } from './fakes/ollama.mjs';
import { startFakeVenice } from './fakes/venice.mjs';
import { startFakeOpenUncensored } from './fakes/openuncensored.mjs';
import { tmpDir } from './helpers.mjs';

const FAKE_MFLUX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fakes/mflux.mjs');

/**
 * `password`: set it first, like a real install (once set, this Mac needs a session too);
 * api() then sends the session cookie.
 */
export async function boot({ venice = {}, openuncensored = {}, ollama = {}, env = {}, password, dir = tmpDir() } = {}) {
  const fo = await startFakeOllama({ delayMs: 2, ...ollama });
  const fv = await startFakeVenice({ processingPolls: 1, ...venice });
  const fou = await startFakeOpenUncensored({ processingPolls: 1, ...openuncensored });
  process.env.FAKE_MFLUX_STEP_MS = '10';
  process.env.FAKE_OLLAMA_URL = fo.url;
  const s = await startServer({
    DARKROOM_PORT: '0', DARKROOM_HOME: path.join(dir, 'home'), DARKROOM_MEDIA: path.join(dir, 'media'),
    OLLAMA_URL: fo.url, VENICE_URL: fv.url, OPENUNCENSORED_URL: fou.url, MFLUX_BIN: FAKE_MFLUX,
    DARKROOM_VENICE_POLL_MS: '10', DARKROOM_UNLOAD_WAIT_MS: '1000', ...env,
  });
  let cookie = null;
  const api = async (method, p, body, headers = {}) => {
    const res = await fetch(s.url + p, {
      method,
      headers: { ...(method !== 'GET' ? { 'Content-Type': 'application/json', 'X-Darkroom': '1' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : method !== 'GET' ? '{}' : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, json, text, headers: res.headers };
  };
  if (password) {
    const r = await api('PUT', '/api/settings/password', { password });
    cookie = r.headers.getSetCookie()[0].split(';')[0];
  }
  return {
    s, api, dir, fo, fv, fou, url: s.url, port: s.port, app: s.app, get cookie() { return cookie; },
    async close() { await s.close(); await fo.close(); await fv.close(); await fou.close(); },
  };
}
