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

const list = (raw) => String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);

/**
 * DARKROOM_AUTH=cloudflare-access (design §14.8): Cloudflare Access signs people in, Darkroom checks
 * its token on every request and the password goes away. Every setting is required; a missing one
 * stops the server from starting rather than leaving it open.
 */
export function parseAccess(e, publicUrl) {
  const mode = String(e.DARKROOM_AUTH || '').trim();
  if (!mode) return null;
  if (mode !== 'cloudflare-access') throw new Error('DARKROOM_AUTH must be cloudflare-access or unset');
  if (!publicUrl) throw new Error('DARKROOM_AUTH=cloudflare-access needs DARKROOM_PUBLIC_URL');
  const origin = (name, raw, { loopbackHttp = false } = {}) => {
    let u;
    try { u = new URL(String(raw)); } catch { throw new Error(`${name} is not a URL`); }
    const local = loopbackHttp && u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
    if (u.protocol !== 'https:' && !local) throw new Error(`${name} must start with https://`);
    return u;
  };
  if (!e.DARKROOM_CF_ACCESS_TEAM_DOMAIN) throw new Error('DARKROOM_CF_ACCESS_TEAM_DOMAIN is required (https://<team>.cloudflareaccess.com)');
  const team = origin('DARKROOM_CF_ACCESS_TEAM_DOMAIN', e.DARKROOM_CF_ACCESS_TEAM_DOMAIN);
  if (team.username || team.password || team.search || team.hash || (team.pathname !== '/' && team.pathname !== '')) {
    throw new Error('DARKROOM_CF_ACCESS_TEAM_DOMAIN must be just https://<team>.cloudflareaccess.com');
  }
  const aud = String(e.DARKROOM_CF_ACCESS_AUD || '').trim();
  if (!aud) throw new Error('DARKROOM_CF_ACCESS_AUD is required (the application\'s AUD tag)');
  const owners = list(e.DARKROOM_OWNER_EMAILS).map((s) => s.toLowerCase());
  if (!owners.length) throw new Error('DARKROOM_OWNER_EMAILS is required (comma-separated)');
  if (owners.some((s) => !/^[^@\s]+@[^@\s]+$/.test(s))) throw new Error('DARKROOM_OWNER_EMAILS must be email addresses');
  // Where the signing keys come from. Tests and development point it at a fake on loopback.
  const certsUrl = e.DARKROOM_CF_ACCESS_CERTS_URL
    ? origin('DARKROOM_CF_ACCESS_CERTS_URL', e.DARKROOM_CF_ACCESS_CERTS_URL, { loopbackHttp: true }).href
    : `${team.origin}/cdn-cgi/access/certs`;
  return { mode, teamDomain: team.origin, aud, owners, serviceTokens: list(e.DARKROOM_CF_ACCESS_SERVICE_TOKEN_IDS), certsUrl };
}

export const VIDEO_PROVIDERS = ['venice', 'openuncensored'];

/**
 * DARKROOM_VIDEO_PROVIDER (design §5.4): where new videos are sent. Unset is Venice, as it always was.
 * A name this version does not know stops the server: videos must not go somewhere else by mistake.
 */
export function parseVideoProvider(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (!v) return 'venice';
  if (!VIDEO_PROVIDERS.includes(v)) throw new Error(`DARKROOM_VIDEO_PROVIDER must be one of ${VIDEO_PROVIDERS.join(', ')}, or unset`);
  return v;
}

/** An API the key is sent to: https, or plain http on this machine (tests, a local fake). */
function apiUrl(name, raw) {
  let u;
  try { u = new URL(String(raw)); } catch { throw new Error(`${name} is not a URL`); }
  const local = u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !local) throw new Error(`${name} must start with https://`);
  if (u.username || u.password || u.search || u.hash) throw new Error(`${name} must be just a base address`);
  return u.href.replace(/\/+$/, '');
}

export function loadConfig(overrides = {}) {
  const e = { ...env, ...overrides };
  const publicUrl = parsePublicUrl(e.DARKROOM_PUBLIC_URL);
  const dataDir = e.DARKROOM_HOME || path.join(home, 'Library/Application Support/Darkroom');
  const rawLlmUrl = (e.OPENAI_BASE_URL || e.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
  const llmApiMode = e.LLM_API_MODE || (e.OPENAI_BASE_URL || /\/v1$/i.test(rawLlmUrl) ? 'openai' : 'ollama');
  return {
    port: Number(e.DARKROOM_PORT || 4310),
    // Where "允许局域网访问" binds. Only tests change it (to stay off the real network).
    lanHost: e.DARKROOM_LAN_HOST || '0.0.0.0',
    allowedHosts: String(e.DARKROOM_ALLOWED_HOSTS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
    trustProxy: e.DARKROOM_TRUST_PROXY === '1' || e.DARKROOM_TRUST_PROXY === 'true' || e.DARKROOM_TRUST_PROXY === true,
    publicUrl,
    access: parseAccess(e, publicUrl),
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
    videoProvider: parseVideoProvider(e.DARKROOM_VIDEO_PROVIDER),
    openUncensoredUrl: apiUrl('OPENUNCENSORED_URL', e.OPENUNCENSORED_URL || 'https://api.openuncensored.com/v1'),
    // Timing knobs; tests shrink them. The three video ones keep their first names and hold for either provider.
    venicePollMs: Number(e.DARKROOM_VENICE_POLL_MS || 5000),
    videoMinWaitMs: Number(e.DARKROOM_VIDEO_MIN_WAIT_MS || 10 * 60_000),
    veniceBackoffMs: (e.DARKROOM_VENICE_BACKOFF_MS || '5000,15000,45000').split(',').map(Number),
    unloadWaitMs: Number(e.DARKROOM_UNLOAD_WAIT_MS || 15000),
    killGraceMs: Number(e.DARKROOM_KILL_GRACE_MS || 5000),
    // How often /api/events says something when nothing else is happening (design §4).
    pingMs: Number(e.DARKROOM_PING_MS || 10000),
  };
}
