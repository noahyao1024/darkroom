// Paths and endpoints. Every one of them can be redirected with an environment
// variable so tests and development never touch the real data (design §7).
import os from 'node:os';
import path from 'node:path';

const home = os.homedir();
const env = process.env;

/**
 * DARKROOM_PUBLIC_URL turns on public mode (design §14): served by a reverse proxy on this
 * machine at that https address. Anything else is a configuration error, not a fallback.
 */
export function parsePublicUrl(raw) {
  if (!raw) return null;
  let u;
  try { u = new URL(String(raw)); } catch { throw new Error('DARKROOM_PUBLIC_URL is not a URL'); }
  if (u.protocol !== 'https:') throw new Error('DARKROOM_PUBLIC_URL must start with https://');
  if (u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) {
    throw new Error('DARKROOM_PUBLIC_URL must be just https://<host>');
  }
  return { origin: u.origin, host: u.host.toLowerCase(), hostname: u.hostname.toLowerCase(), port: u.port };
}

export function loadConfig(overrides = {}) {
  const e = { ...env, ...overrides };
  const dataDir = e.DARKROOM_HOME || path.join(home, 'Library/Application Support/Darkroom');
  const rawLlmUrl = (e.OPENAI_BASE_URL || e.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const llmApiMode = e.LLM_API_MODE || (e.OPENAI_BASE_URL || /\/v1$/i.test(rawLlmUrl) ? 'openai' : 'ollama');
  return {
    port: Number(e.DARKROOM_PORT || 4310),
    // Where "允许局域网访问" binds. Only tests change it (to stay off the real network).
    lanHost: e.DARKROOM_LAN_HOST || '0.0.0.0',
    allowedHosts: String(e.DARKROOM_ALLOWED_HOSTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    trustProxy: e.DARKROOM_TRUST_PROXY === '1' || e.DARKROOM_TRUST_PROXY === 'true' || e.DARKROOM_TRUST_PROXY === true,
    publicUrl: parsePublicUrl(e.DARKROOM_PUBLIC_URL),
    dataDir,
    mediaDir: e.DARKROOM_MEDIA || path.join(home, 'Pictures/Darkroom'),
    // With a redirected data dir, logs follow it so a test run never writes to ~/Library/Logs.
    logDir: e.DARKROOM_LOGS || (e.DARKROOM_HOME ? path.join(dataDir, 'logs') : path.join(home, 'Library/Logs/Darkroom')),
    ollamaUrl: rawLlmUrl,
    llmApiMode,
    llmApiKey: e.LLM_API_KEY || e.OPENAI_API_KEY || '',
    defaultTextModel: e.DARKROOM_TEXT_MODEL || 'rocinante-x:12b',
    // Remote model mode (design §14.3): set, and pictures come from {imageApiUrl}/images/generations.
    imageApiUrl: (e.DARKROOM_IMAGE_API_URL || '').replace(/\/+$/, ''),
    imageApiKey: e.DARKROOM_IMAGE_API_KEY || e.LLM_API_KEY || e.OPENAI_API_KEY || '',
    imageModel: e.DARKROOM_IMAGE_MODEL || 'z-image-turbo',
    remotePollMs: Number(e.DARKROOM_REMOTE_POLL_MS || 30000),
    mfluxBin: e.MFLUX_BIN || path.join(home, '.local/share/imagegen/.venv/bin/mflux-generate-z-image-turbo'),
    mfluxModel: e.MFLUX_MODEL || 'avlp12/CyberRealistic-Z-Image-Turbo-v4-mflux-4bit',
    mfluxBaseModel: e.MFLUX_BASE_MODEL || 'z-image-turbo',
    veniceUrl: (e.VENICE_URL || 'https://api.venice.ai/api/v1').replace(/\/+$/, ''),
    // Timing knobs; tests shrink them.
    venicePollMs: Number(e.DARKROOM_VENICE_POLL_MS || 5000),
    videoMinWaitMs: Number(e.DARKROOM_VIDEO_MIN_WAIT_MS || 10 * 60_000),
    veniceBackoffMs: (e.DARKROOM_VENICE_BACKOFF_MS || '5000,15000,45000').split(',').map(Number),
    unloadWaitMs: Number(e.DARKROOM_UNLOAD_WAIT_MS || 15000),
    killGraceMs: Number(e.DARKROOM_KILL_GRACE_MS || 5000),
  };
}
