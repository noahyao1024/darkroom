// Choosing the video provider (design §5.4), through a real server: what the pages are told, the key
// and who may change it, the whole picture → video chain, and switching back and forth on the same data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { boot } from './server-helpers.mjs';
import { startServer } from '../server/server.mjs';
import { openSecrets } from '../server/secrets.mjs';
import { tmpDir, waitFor } from './helpers.mjs';
import { GOOD_KEY } from './fakes/venice.mjs';
import { GOOD_OU_KEY } from './fakes/openuncensored.mjs';
import { TEAM, AUD, SERVICE, makeKey, token, serviceToken, startFakeJwks } from './fakes/access.mjs';

const OU = { DARKROOM_VIDEO_PROVIDER: 'openuncensored' };
const CHILI = 'minimax-h3-chili-image-to-video';
const WAN = 'wan-2.2-enhanced-image-to-video';
const VENICE_I2V = 'minimax-h3-max-turbo-image-to-video';
const W = { 'Content-Type': 'application/json', 'X-Darkroom': '1' };
const idle = (api) => waitFor(async () => (await api('GET', '/api/jobs')).json.active.length === 0, { timeout: 8000 });
const creates = (t) => t.fou.state.requests.filter((r) => r.method === 'POST' && r.path === '/videos');

/** A picture made by this app: the only thing that can be a first frame. */
async function makeImage(t) {
  const r = await t.api('POST', '/api/images', { prompt: 'a cafe window on a rainy night, neon reflections, 35mm film', width: 512, height: 768, steps: 4, count: 1 });
  assert.equal(r.status, 200, r.text);
  await idle(t.api);
  return (await t.api('GET', '/api/assets?kind=image')).json.items[0];
}

function raw(port, { method = 'GET', path: p = '/api/state', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body !== undefined ? JSON.stringify(body) : undefined;
    const length = data !== undefined ? { 'Content-Length': Buffer.byteLength(data) } : {};
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Host: `127.0.0.1:${port}`, ...length, ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* */ } resolve({ status: res.statusCode, headers: res.headers, json, text }); });
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('the pages are told which provider is in use; unset is Venice, exactly as before', async () => {
  const t = await boot({ env: OU });
  try {
    const state = (await t.api('GET', '/api/state')).json;
    assert.deepEqual(state.cloud.provider, { id: 'openuncensored', name: 'OpenUncensored', key_prefix: 'ou-', text_to_video: false, remote_delete: false, retention_days: 7, charge: 'on_completion' });
    assert.equal(state.cloud.configured, false);
    const s = (await t.api('GET', '/api/settings')).json;
    assert.equal(s.video_provider.id, 'openuncensored');
    assert.deepEqual(s.video_key, { set: false, tail: null });
    assert.deepEqual(s.other_video_keys, []);
    assert.equal(s.settings.video_model, CHILI);
    assert.equal(s.settings.video_duration, '5s');
    assert.equal(s.settings.video_resolution, '768p');

    const models = (await t.api('GET', '/api/video/models')).json;
    assert.deepEqual(models.models.map((m) => m.id), [CHILI, 'ovi-image-to-video', WAN]);
    assert.ok(models.models.every((m) => m.model_type === 'image-to-video' && m.privacy === 'relayed'));
    assert.equal(models.defaults.i2v, CHILI);
    assert.equal((await t.api('POST', '/api/video/quote', { model: WAN, duration: '8s', resolution: '720p' })).json.quote, 0.64);
    const noKey = await t.api('POST', '/api/videos', { provider: 'openuncensored', prompt: 'rain streaks down the glass', model: CHILI, duration: '5s', resolution: '768p' });
    assert.equal(noKey.json.error, 'no_key');
    assert.match(noKey.json.message, /OpenUncensored/);
    assert.equal(t.fv.state.requests.length, 0, 'Venice is not asked anything');
    const logs = fs.readdirSync(t.app.cfg.logDir).map((f) => fs.readFileSync(path.join(t.app.cfg.logDir, f), 'utf8')).join('\n');
    assert.match(logs, /"event":"app_started".*"provider":"openuncensored"/, 'the log says which provider the server started with');
  } finally { await t.close(); }

  const v = await boot();
  try {
    const state = (await v.api('GET', '/api/state')).json;
    assert.deepEqual(state.cloud.provider, { id: 'venice', name: 'Venice', key_prefix: null, text_to_video: true, remote_delete: true, retention_days: null, charge: 'on_submit' });
    const s = (await v.api('GET', '/api/settings')).json;
    assert.equal(s.video_provider.id, 'venice');
    assert.equal(s.settings.video_model, VENICE_I2V);
    assert.equal(s.settings.video_resolution, '768P');
    assert.deepEqual(s.video_key, s.venice_key);
    assert.deepEqual(s.other_video_keys, []);
    // The key saved at the address it has always had is the video key, and nothing else.
    assert.deepEqual((await v.api('PUT', '/api/settings/venice-key', { key: GOOD_KEY })).json, { venice_key: { set: true, tail: 'k3Qa' } });
    const after = (await v.api('GET', '/api/settings')).json;
    assert.deepEqual(after.venice_key, { set: true, tail: 'k3Qa' });
    assert.deepEqual(after.video_key, after.venice_key);
    assert.equal((await v.api('GET', '/api/state')).json.cloud.configured, true);
    const catalog = (await v.api('GET', '/api/video/models')).json;
    assert.equal(catalog.provider, 'venice');
    assert.equal(catalog.defaults.i2v, VENICE_I2V);
    assert.equal(v.fou.state.requests.length, 0, 'OpenUncensored is not asked anything');
  } finally { await v.close(); }
});

test('a server told to use a provider it does not know does not start', async () => {
  const dir = tmpDir();
  const base = { DARKROOM_PORT: '0', DARKROOM_HOME: path.join(dir, 'home'), DARKROOM_MEDIA: path.join(dir, 'media') };
  await assert.rejects(startServer({ ...base, DARKROOM_VIDEO_PROVIDER: 'somewhere-else' }), /DARKROOM_VIDEO_PROVIDER/);
  assert.ok(!fs.existsSync(path.join(dir, 'home')), 'nothing was created');
});

test('the key: each provider has its own, a key goes only to its own service, and a leftover one can be cleared', async () => {
  const t = await boot({ env: OU });
  const { api } = t;
  try {
    // A key that is plainly not OpenUncensored's is not stored, so it is never sent there.
    const wrong = await api('PUT', '/api/settings/video-key', { key: GOOD_KEY });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.json.error, 'wrong_provider_key');
    assert.match(wrong.json.message, /ou-/);
    // And the other way round, at Venice's own address.
    const cross = await api('PUT', '/api/settings/venice-key', { key: GOOD_OU_KEY });
    assert.equal(cross.json.error, 'wrong_provider_key');
    assert.match(cross.json.message, /OpenUncensored/);
    assert.equal((await api('PUT', '/api/settings/video-key', { key: 'short' })).json.error, 'bad_key');
    assert.equal((await api('POST', '/api/settings/video-key/test', {})).json.error, 'no_key');
    assert.equal(fs.existsSync(path.join(t.app.cfg.dataDir, 'secrets.json')) && fs.readFileSync(path.join(t.app.cfg.dataDir, 'secrets.json'), 'utf8').includes('GOOD'), false);

    const put = await api('PUT', '/api/settings/video-key', { key: `  ${GOOD_OU_KEY}\n` });
    assert.equal(put.status, 200);
    assert.deepEqual(put.json, { provider: 'openuncensored', video_key: { set: true, tail: '7xQz' } });
    assert.equal((await api('GET', '/api/state')).json.cloud.configured, true);
    assert.deepEqual((await api('POST', '/api/settings/video-key/test', {})).json, { ok: true, code: null, remaining_usd: 5 });
    assert.deepEqual((await api('GET', '/api/settings')).json.venice_key, { set: false, tail: null });

    // Another provider's key, by name: kept apart, listed as not in use, testable against its own service, clearable.
    assert.equal((await api('PUT', '/api/settings/video-key', { provider: 'nowhere', key: GOOD_KEY })).json.error, 'bad_provider');
    assert.equal((await api('DELETE', '/api/settings/video-key', { provider: 42 })).json.error, 'bad_provider');
    assert.deepEqual((await api('PUT', '/api/settings/video-key', { provider: 'venice', key: GOOD_KEY })).json, { provider: 'venice', video_key: { set: true, tail: 'k3Qa' } });
    let s = (await api('GET', '/api/settings')).json;
    assert.deepEqual(s.video_key, { set: true, tail: '7xQz' });
    assert.deepEqual(s.other_video_keys, [{ id: 'venice', name: 'Venice', set: true, tail: 'k3Qa' }]);
    assert.deepEqual((await api('POST', '/api/settings/video-key/test', { provider: 'venice' })).json, { ok: true, code: null });
    const saved = JSON.parse(fs.readFileSync(path.join(t.app.cfg.dataDir, 'secrets.json'), 'utf8'));
    assert.equal(saved.openuncensored_key, GOOD_OU_KEY);
    assert.equal(saved.venice_key, GOOD_KEY);

    assert.ok(t.fou.state.requests.some((r) => r.path === '/credits') && t.fv.state.requests.some((r) => r.path === '/api_keys/rate_limits'));
    assert.ok(t.fou.state.requests.every((r) => !r.auth || r.auth === `Bearer ${GOOD_OU_KEY}`), 'OpenUncensored saw only its own key');
    assert.ok(t.fv.state.requests.every((r) => !r.auth || r.auth === `Bearer ${GOOD_KEY}`), 'Venice saw only its own key');

    assert.deepEqual((await api('DELETE', '/api/settings/video-key', { provider: 'venice' })).json, { provider: 'venice', video_key: { set: false, tail: null } });
    s = (await api('GET', '/api/settings')).json;
    assert.deepEqual(s.other_video_keys, []);
    assert.equal(s.video_key.set, true, 'the active key is untouched');
    assert.equal((await api('DELETE', '/api/settings/video-key', {})).json.video_key.set, false);
    assert.equal((await api('GET', '/api/state')).json.cloud.configured, false);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(t.app.cfg.dataDir, 'secrets.json'), 'utf8'))).filter((k) => k.endsWith('_key')), []);
  } finally { await t.close(); }
});

test('OpenUncensored: picture → video → library; only this app\'s pictures, only what the model takes, the guard as ever', async () => {
  const t = await boot({ env: OU });
  const { api } = t;
  try {
    await api('PUT', '/api/settings/video-key', { key: GOOD_OU_KEY });
    const image = await makeImage(t);
    const ok = { provider: 'openuncensored', asset_id: image.id, prompt: 'rain streaks down the glass, the camera pushes in', model: CHILI, duration: '5s', resolution: '768p' };

    // Image to video only: no first frame, no video. A model that is not in the catalog is refused.
    assert.equal((await api('POST', '/api/videos', { ...ok, asset_id: undefined })).json.error, 'frame_required');
    assert.equal((await api('POST', '/api/videos', { ...ok, asset_id: 'not-an-asset' })).json.error, 'frame_required');
    assert.equal((await api('POST', '/api/videos', { ...ok, model: 'future-text-to-video', asset_id: undefined })).json.error, 'bad_model');
    assert.equal((await api('POST', '/api/videos', { ...ok, model: VENICE_I2V })).json.error, 'bad_model', 'the other provider\'s models are not on offer');
    assert.equal((await api('POST', '/api/videos', { ...ok, model: WAN, duration: '7s', resolution: '720p' })).json.error, 'bad_duration');
    assert.equal((await api('POST', '/api/videos', { ...ok, resolution: '768P' })).json.error, 'bad_resolution');
    assert.equal((await api('POST', '/api/videos', { ...ok, prompt: 'a'.repeat(4001) })).json.error, 'too_long');
    const guarded = await api('POST', '/api/videos', { ...ok, prompt: 'kids running' });
    assert.equal(guarded.status, 422);
    assert.equal(guarded.json.error, 'guard');
    assert.equal(creates(t).length, 0, 'none of those left this machine');

    const v = await api('POST', '/api/videos', ok);
    assert.equal(v.status, 200, v.text);
    assert.equal(v.json.job.quote_usd, 0.17);
    assert.equal(v.json.job.params.provider, 'openuncensored');
    assert.ok(!('model_snapshot' in v.json.job.params));
    await idle(api);
    const [create] = creates(t);
    assert.equal(create.auth, `Bearer ${GOOD_OU_KEY}`);
    assert.match(create.body.image, /^data:image\/jpeg;base64,/);
    assert.equal(t.fou.state.linkedImages, undefined);

    const video = (await api('GET', '/api/assets?kind=video')).json.items[0];
    assert.equal(video.parent_asset_id, image.id);
    assert.equal(video.cost_usd, 0.17);
    assert.equal(video.params.provider, 'openuncensored');
    assert.ok(video.params.remote_expires_at > Date.now() + 6 * 24 * 3600_000);
    assert.equal((await fetch(t.url + video.url)).headers.get('content-type'), 'video/mp4');
    assert.deepEqual((await api('GET', `/api/assets/${video.id}`)).json.chain.map((c) => c.level), ['image', 'video']);
    const job = (await api('GET', '/api/jobs')).json.recent.find((j) => j.id === v.json.job.id);
    assert.equal(job.status, 'done');
    assert.equal(job.progress.remote_deleted, false);
    assert.ok(!('download_url' in job.progress));
    assert.equal((await api('GET', '/api/state')).json.cloud.spent_month, 0.17);

    // The budget counts it like any other video.
    await api('PUT', '/api/settings', { budget_usd: 0.3 });
    const over = await api('POST', '/api/videos', ok);
    assert.equal(over.status, 409);
    assert.equal(over.json.error, 'over_budget');
    assert.equal((await api('POST', '/api/videos', { ...ok, over_budget_ok: true })).status, 200);
    await idle(api);
    assert.equal((await api('GET', '/api/state')).json.cloud.spent_month, 0.34);
    assert.equal(t.fv.state.requests.length, 0, 'Venice was not involved');
  } finally { await t.close(); }
});

test('switching to OpenUncensored and back keeps everything: library, spend, each provider\'s key and defaults', async () => {
  const dir = tmpDir();
  let image;
  // 1. Venice, as installed today: a key, a default of one's own, one video.
  let t = await boot({ dir });
  try {
    await t.api('PUT', '/api/settings/venice-key', { key: GOOD_KEY });
    await t.api('PUT', '/api/settings', { video_duration: '10s', budget_usd: 50 });
    image = await makeImage(t);
    const v = await t.api('POST', '/api/videos', { asset_id: image.id, prompt: 'steam rises from the cup', model: VENICE_I2V, duration: '5s', resolution: '768P' });
    assert.equal(v.status, 200, v.text);
    assert.ok(!('provider' in v.json.job.params) || v.json.job.params.provider === 'venice');
    await idle(t.api);
  } finally { await t.close(); }

  // 2. The same data with OpenUncensored active.
  t = await boot({ dir, env: OU });
  try {
    const lib = (await t.api('GET', '/api/assets')).json;
    assert.equal(lib.counts.image, 1);
    assert.equal(lib.counts.video, 1);
    assert.equal(lib.items.find((a) => a.kind === 'video').params.provider, 'venice');
    assert.equal((await t.api('GET', '/api/state')).json.cloud.spent_month, 0.24, 'what Venice cost still counts');
    let s = (await t.api('GET', '/api/settings')).json;
    assert.equal(s.settings.budget_usd, 50, 'everything that is not about one provider\'s models carries over');
    assert.equal(s.settings.video_duration, '5s', 'this provider starts from its own defaults');
    assert.equal(s.settings.video_model, CHILI);
    assert.deepEqual(s.video_key, { set: false, tail: null }, 'no key yet: Venice\'s is not used for it');
    assert.deepEqual(s.other_video_keys, [{ id: 'venice', name: 'Venice', set: true, tail: 'k3Qa' }]);
    assert.equal((await t.api('GET', '/api/state')).json.cloud.configured, false);
    assert.equal((await t.api('POST', '/api/videos', { provider: 'openuncensored', asset_id: image.id, prompt: 'steam rises', model: CHILI, duration: '5s', resolution: '768p' })).json.error, 'no_key');

    await t.api('PUT', '/api/settings/video-key', { key: GOOD_OU_KEY });
    s = (await t.api('PUT', '/api/settings', { video_model: WAN, video_duration: '8s', video_resolution: '480p' })).json;
    assert.equal(s.settings.video_model, WAN);
    const v = await t.api('POST', '/api/videos', { provider: 'openuncensored', asset_id: image.id, prompt: 'steam rises from the cup', model: WAN, duration: '8s', resolution: '480p' });
    assert.equal(v.status, 200, v.text);
    await idle(t.api);
    assert.equal((await t.api('GET', '/api/state')).json.cloud.spent_month, 0.56);
    assert.equal(t.fv.state.requests.length, 0);
  } finally { await t.close(); }

  // 3. Rolled back: the variable is gone, and Venice is as it was left.
  t = await boot({ dir });
  try {
    const s = (await t.api('GET', '/api/settings')).json;
    assert.equal(s.settings.video_duration, '10s', 'Venice\'s own default was not overwritten');
    assert.equal(s.settings.video_model, VENICE_I2V);
    assert.equal(s.settings.video_resolution, '768P');
    assert.deepEqual(s.video_key, { set: true, tail: 'k3Qa' });
    assert.deepEqual(s.other_video_keys, [{ id: 'openuncensored', name: 'OpenUncensored', set: true, tail: '7xQz' }]);
    const lib = (await t.api('GET', '/api/assets?kind=video')).json;
    assert.deepEqual(lib.items.map((a) => a.params.provider).sort(), ['openuncensored', 'venice']);
    assert.equal((await t.api('GET', '/api/state')).json.cloud.spent_month, 0.56);
    const v = await t.api('POST', '/api/videos', { asset_id: image.id, prompt: 'steam rises from the cup', model: VENICE_I2V, duration: '5s', resolution: '768P' });
    assert.equal(v.status, 200, v.text);
    await idle(t.api);
    assert.equal((await t.api('GET', '/api/assets?kind=video')).json.items.length, 3);
    assert.equal(t.fou.state.requests.length, 0);
  } finally { await t.close(); }
});

test('a Venice video still being made when the provider changes is collected from Venice, with Venice\'s key, which stays until then', async () => {
  const t = await boot({ venice: { processingPolls: 1000 } });
  const home = t.app.cfg.dataDir;
  const media = t.app.cfg.mediaDir;
  await t.api('PUT', '/api/settings/venice-key', { key: GOOD_KEY });
  const image = await makeImage(t);
  const v = await t.api('POST', '/api/videos', { asset_id: image.id, prompt: 'the neon sign flickers', model: VENICE_I2V, duration: '5s', resolution: '768P' });
  assert.equal(v.status, 200, v.text);
  await waitFor(() => t.app.store.getJob(v.json.job.id).remote_id);
  const remote = t.app.store.getJob(v.json.job.id).remote_id;
  // Venice has been paid by now, and says so, as it always has.
  const stop = await t.api('DELETE', `/api/jobs/${v.json.job.id}`);
  assert.equal(stop.status, 409);
  assert.equal(stop.json.message, '云端任务已经付费，不能取消。');
  await t.s.close();

  const s2 = await startServer({
    DARKROOM_PORT: '0', DARKROOM_HOME: home, DARKROOM_MEDIA: media, OLLAMA_URL: t.fo.url, VENICE_URL: t.fv.url, OPENUNCENSORED_URL: t.fou.url,
    MFLUX_BIN: t.app.cfg.mfluxBin, DARKROOM_VENICE_POLL_MS: '10', DARKROOM_UNLOAD_WAIT_MS: '1000', ...OU,
  });
  try {
    const get = async (p) => (await fetch(s2.url + p)).json();
    const clear = async (p, body) => { const r = await fetch(s2.url + p, { method: 'DELETE', headers: W, body: JSON.stringify(body) }); return { status: r.status, json: await r.json() }; };
    assert.equal((await get('/api/state')).cloud.provider.id, 'openuncensored');
    // Venice's key is a leftover one now, and the page cannot put it back. The clip cannot be fetched without it, so it stays.
    for (const [p, body] of [['/api/settings/video-key', { provider: 'venice' }], ['/api/settings/venice-key', {}]]) {
      const early = await clear(p, body);
      assert.equal(early.status, 409, p);
      assert.equal(early.json.error, 'key_in_use');
      assert.match(early.json.message, /Venice/);
    }
    assert.deepEqual((await get('/api/settings')).other_video_keys, [{ id: 'venice', name: 'Venice', set: true, tail: 'k3Qa' }]);
    t.fv.state.jobs.get(remote).polls = 5000; // and now it finishes
    await waitFor(async () => (await get('/api/jobs')).active.length === 0, { timeout: 8000 });
    const job = (await get('/api/jobs')).recent.find((j) => j.id === v.json.job.id);
    assert.equal(job.status, 'done');
    const video = (await get('/api/assets?kind=video')).items[0];
    assert.equal(video.params.provider, 'venice');
    assert.ok(t.fv.state.deleted.has(remote), 'and its remote copy is deleted, as Venice jobs always were');
    assert.equal(t.fv.state.requests.filter((r) => r.path === '/video/queue').length, 1, 'not submitted again');
    assert.equal(t.fou.state.requests.filter((r) => r.auth).length, 0, 'OpenUncensored was not asked about it');
    // Nothing is waiting for the key any more: now it can go.
    assert.equal((await clear('/api/settings/video-key', { provider: 'venice' })).status, 200);
    assert.deepEqual((await get('/api/settings')).other_video_keys, []);
  } finally {
    await s2.close(); await t.fo.close(); await t.fv.close(); await t.fou.close();
  }
});

test('a key is looked up by its name, and only a key: the session secret in the same file is out of reach', () => {
  const s = openSecrets(tmpDir());
  s.update({ session_secret: 'not-a-key-0123456789', venice_key: GOOD_KEY, openuncensored_key: GOOD_OU_KEY });
  assert.equal(s.key('venice_key'), GOOD_KEY);
  assert.equal(s.key('openuncensored_key'), GOOD_OU_KEY);
  assert.deepEqual(s.keyStatus(), { set: true, tail: 'k3Qa' });
  assert.deepEqual(s.keyStatus('openuncensored_key'), { set: true, tail: '7xQz' });
  for (const name of ['session_secret', '__proto__', 'constructor', 'toString', '']) {
    assert.equal(s.key(name), null, name);
    assert.deepEqual(s.keyStatus(name), { set: false, tail: null }, name);
  }
  assert.equal(s.key(undefined), null);
});

test('a clip whose service has lost its key waits for that key: the other service\'s key is never tried there', async () => {
  const t = await boot({ env: OU });
  const { api } = t;
  try {
    await api('PUT', '/api/settings/video-key', { key: GOOD_OU_KEY });
    await api('PUT', '/api/settings/venice-key', { key: GOOD_KEY });
    const image = await makeImage(t);
    const v = await api('POST', '/api/videos', { provider: 'openuncensored', asset_id: image.id, prompt: 'rain runs down the window [slow]', model: CHILI, duration: '5s', resolution: '768p' });
    assert.equal(v.status, 200, v.text);
    await waitFor(() => t.app.store.getJob(v.json.job.id).remote_id);
    // There is no cancelling a clip that was sent, here either; but nothing has been charged yet, and it does not say so.
    const stop = await api('DELETE', `/api/jobs/${v.json.job.id}`);
    assert.equal(stop.status, 409);
    assert.equal(stop.json.error, 'paid');
    assert.equal(stop.json.message, '云端任务已经提交，不能取消。');
    // Its key is cleared while the clip is being made. Venice's is still there, and must stay where it is.
    assert.equal((await api('DELETE', '/api/settings/video-key', {})).json.video_key.set, false);
    await waitFor(() => t.app.store.getJob(v.json.job.id).status === 'failed', { timeout: 8000 });
    const job = t.app.store.getJob(v.json.job.id);
    assert.equal(job.error_code, 'no_key');
    assert.ok(job.remote_id, 'the id is kept: with a key again, 「再查一次」 asks about the same clip');
    assert.ok(t.fou.state.requests.every((r) => !r.auth || r.auth === `Bearer ${GOOD_OU_KEY}`), 'OpenUncensored never saw another key');
    assert.equal(t.fv.state.requests.filter((r) => r.auth).length, 0, 'and Venice was not asked about it');

    // With the key back, the same clip is asked about again: nothing is created a second time.
    await api('PUT', '/api/settings/video-key', { key: GOOD_OU_KEY });
    const again = await api('POST', `/api/jobs/${job.id}/retry`, {});
    assert.equal(again.status, 200, again.text);
    await waitFor(() => t.fou.state.requests.filter((r) => r.method === 'GET' && r.path === `/videos/${job.remote_id}`).length > 3);
    assert.equal(creates(t).length, 1);
  } finally { await t.close(); }
});

test('who may change the key is the same whatever the provider: this Mac only on a LAN', async () => {
  const t = await boot({ env: OU });
  try {
    const LAN = { 'X-Forwarded-For': '10.0.0.20' };
    const set = await raw(t.port, { method: 'PUT', path: '/api/settings/password', headers: W, body: { password: 'rainy-cafe-42' } });
    const local = set.headers['set-cookie'][0].split(';')[0];
    t.app.store.setSetting('lan_access', true);
    const login = await raw(t.port, { method: 'POST', path: '/api/auth/login', headers: { ...W, ...LAN }, body: { password: 'rainy-cafe-42' } });
    const session = login.headers['set-cookie'][0].split(';')[0];
    for (const [method, body] of [['PUT', { key: GOOD_OU_KEY }], ['PUT', { provider: 'venice', key: GOOD_KEY }], ['DELETE', {}], ['DELETE', { provider: 'venice' }]]) {
      const r = await raw(t.port, { method, path: '/api/settings/video-key', headers: { ...W, ...LAN, Cookie: session }, body });
      assert.equal(r.status, 403, method);
      assert.equal(r.json.error, 'local_only');
    }
    assert.equal(t.app.videoKey().set, false);
    assert.equal(t.app.videoKey(t.app.providers.of('venice')).set, false);
    const here = await raw(t.port, { method: 'PUT', path: '/api/settings/video-key', headers: { ...W, Cookie: local }, body: { key: GOOD_OU_KEY } });
    assert.equal(here.status, 200);
    assert.ok(!here.text.includes(GOOD_OU_KEY));
  } finally { await t.close(); }
});

test('who may change the key, public mode: the current password, from anywhere', async () => {
  const PUBLIC = 'https://darkroom.example.com';
  const PW = 'correct-horse-battery';
  const t = await boot({ env: { ...OU, DARKROOM_PUBLIC_URL: PUBLIC }, password: PW });
  try {
    const head = { Host: 'darkroom.example.com', 'X-Forwarded-For': '203.0.113.40', 'X-Forwarded-Proto': 'https', ...W, Origin: PUBLIC };
    const login = await raw(t.port, { method: 'POST', path: '/api/auth/login', headers: head, body: { password: PW } });
    const Cookie = login.headers['set-cookie'][0].split(';')[0];
    const send = (method, body) => raw(t.port, { method, path: '/api/settings/video-key', headers: { ...head, Cookie }, body });
    assert.equal((await send('PUT', { key: GOOD_OU_KEY })).json.error, 'current_password_required');
    assert.equal((await send('PUT', { key: GOOD_OU_KEY, current_password: 'wrong-wrong-wrong' })).json.error, 'wrong_password');
    assert.equal((await send('PUT', { provider: 'venice', key: GOOD_KEY })).json.error, 'current_password_required');
    assert.equal((await send('PUT', { provider: 'venice', key: GOOD_KEY, current_password: 'wrong-wrong-wrong' })).json.error, 'wrong_password');
    assert.equal((await send('DELETE', {})).status, 403);
    assert.equal((await send('DELETE', { provider: 'venice' })).status, 403);
    assert.equal(t.app.videoKey().set, false);
    assert.equal(t.app.videoKey(t.app.providers.of('venice')).set, false);
    const put = await send('PUT', { key: GOOD_OU_KEY, current_password: PW });
    assert.equal(put.status, 200);
    assert.deepEqual(put.json.video_key, { set: true, tail: '7xQz' });
    assert.equal((await send('DELETE', { current_password: PW })).json.video_key.set, false);
  } finally { await t.close(); }
});

test('who may change the key, Cloudflare Access mode: an owner signed in within ten minutes, never a service token', async () => {
  const PUBLIC = 'https://darkroom.example.com';
  const K = makeKey('kid-one');
  const jwks = await startFakeJwks([K]);
  const t = await boot({ env: {
    ...OU, DARKROOM_PUBLIC_URL: PUBLIC, DARKROOM_AUTH: 'cloudflare-access', DARKROOM_CF_ACCESS_TEAM_DOMAIN: TEAM, DARKROOM_CF_ACCESS_AUD: AUD,
    DARKROOM_OWNER_EMAILS: 'owner@example.com', DARKROOM_CF_ACCESS_SERVICE_TOKEN_IDS: SERVICE, DARKROOM_CF_ACCESS_CERTS_URL: jwks.url,
  } });
  try {
    const ago = (s) => Math.floor(Date.now() / 1000) - s;
    const send = (method, p, tok, body = {}) => raw(t.port, { method, path: p, headers: { Host: 'darkroom.example.com', 'X-Forwarded-For': '203.0.113.7', 'X-Forwarded-Proto': 'https', 'Cf-Access-Jwt-Assertion': tok, ...W, Origin: PUBLIC }, body });
    const stale = token(K, { iat: ago(11 * 60), nbf: ago(11 * 60) });
    const fresh = token(K, { iat: ago(9 * 60), nbf: ago(9 * 60) });
    for (const [method, body] of [['PUT', { key: GOOD_OU_KEY }], ['PUT', { provider: 'venice', key: GOOD_KEY }], ['DELETE', {}], ['DELETE', { provider: 'venice' }]]) {
      const old = await send(method, '/api/settings/video-key', stale, body);
      assert.equal(old.status, 403, method);
      assert.equal(old.json.error, 'reauth_required');
      const robot = await send(method, '/api/settings/video-key', serviceToken(K), body);
      assert.equal(robot.status, 403, `service token ${method}`);
      assert.equal(robot.json.error, 'owner_only');
    }
    assert.equal(t.app.videoKey().set, false);
    assert.equal(t.app.videoKey(t.app.providers.of('venice')).set, false);
    const put = await send('PUT', '/api/settings/video-key', fresh, { key: GOOD_OU_KEY });
    assert.equal(put.status, 200);
    assert.deepEqual(put.json.video_key, { set: true, tail: '7xQz' });
    assert.equal((await send('POST', '/api/settings/video-key/test', serviceToken(K))).json.ok, true, 'testing the key is not changing it');
    assert.equal((await send('DELETE', '/api/settings/video-key', stale)).json.error, 'reauth_required');
    assert.equal(t.app.videoKey().set, true);
    assert.equal((await send('DELETE', '/api/settings/video-key', fresh)).status, 200);
    assert.equal(t.app.videoKey().set, false);
  } finally { await t.close(); await jwks.close(); }
});

/** Every file under a directory, as bytes. */
function filesUnder(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...filesUnder(f));
    else if (e.isFile()) out.push({ file: f, bytes: fs.readFileSync(f) });
  }
  return out;
}

test('the OpenUncensored key and the signed link to a clip never appear in a response, an event, the log or the database', async () => {
  const t = await boot({ env: OU });
  try {
    const put = await raw(t.port, { method: 'PUT', path: '/api/settings/video-key', headers: W, body: { key: GOOD_OU_KEY } });
    assert.deepEqual(put.json.video_key, { set: true, tail: '7xQz' });
    assert.ok(!put.text.includes(GOOD_OU_KEY));
    const image = await makeImage(t);
    // Everything the pages are pushed while the clips are made, from before the first is submitted to after the last ends.
    let events = '';
    const stream = http.get({ host: '127.0.0.1', port: t.port, path: '/api/events', headers: { Host: `127.0.0.1:${t.port}` } }, (res) => { res.on('data', (c) => { events += c; }); });
    stream.on('error', () => {});
    await waitFor(() => events.includes('\n\n'));
    for (const prompt of ['a slow pan across a misty valley', 'a slow pan across a misty valley [rejected]', 'a slow pan across a misty valley [fail]']) {
      await t.api('POST', '/api/videos', { provider: 'openuncensored', asset_id: image.id, prompt, model: CHILI, duration: '5s', resolution: '768p' });
    }
    await idle(t.api);
    await new Promise((r) => setTimeout(r, 100));
    stream.destroy();
    assert.match(events, /"phase":"processing"/, 'the stream was listening while they were made');
    assert.match(events, /"phase":"done"/);

    const bodies = [events];
    for (const p of ['/api/state', '/api/settings', '/api/jobs', '/api/assets', '/api/video/models']) bodies.push((await raw(t.port, { path: p })).text);
    const video = (await t.api('GET', '/api/assets?kind=video')).json.items[0];
    bodies.push((await raw(t.port, { path: `/api/assets/${video.id}` })).text);
    const signed = [...t.fou.state.videos.values()].map((v) => v.sig);
    assert.equal(signed.length, 2, 'two were created; the refused one never was');
    for (const b of bodies) {
      assert.ok(!b.includes(GOOD_OU_KEY), 'key leaked in a response');
      assert.ok(!/download_url|sig=/.test(b) && signed.every((s) => !b.includes(s)), 'signed link leaked in a response');
    }
    const logDir = path.join(t.app.cfg.dataDir, 'logs');
    const logs = fs.readdirSync(logDir).map((f) => fs.readFileSync(path.join(logDir, f), 'utf8')).join('\n');
    assert.match(logs, /"event":"video_key_saved","provider":"openuncensored"/);
    assert.ok(!logs.includes(GOOD_OU_KEY), 'key in the log');
    assert.ok(!logs.includes('misty valley') && signed.every((s) => !logs.includes(s)), 'no prompts or links in the log');
    assert.equal(fs.statSync(path.join(t.app.cfg.dataDir, 'secrets.json')).mode & 0o777, 0o600);
    const jobs = (await t.api('GET', '/api/jobs')).json.recent.filter((j) => j.kind === 'video');
    assert.deepEqual(jobs.map((j) => j.error_code).sort(), ['content_rejected', 'generation_failed', null].sort());

    // On disk: the key is in secrets.json and nowhere else; the link is nowhere at all. Every file is read
    // as it lies (the database with its journal, the logs, the media), so no table or column is left out.
    const secretsFile = path.join(t.app.cfg.dataDir, 'secrets.json');
    const files = [...filesUnder(t.app.cfg.dataDir), ...filesUnder(t.app.cfg.mediaDir)];
    assert.ok(files.some((f) => path.basename(f.file) === 'darkroom.db'), 'the database is among them');
    assert.ok(files.some((f) => f.bytes.includes('misty valley')), 'and what it holds can be found this way: the prompt is there');
    for (const { file, bytes } of files) {
      if (file !== secretsFile) assert.ok(!bytes.includes(GOOD_OU_KEY), `key in ${path.basename(file)}`);
      assert.ok(signed.every((s) => !bytes.includes(s)) && !bytes.includes('sig='), `signed link in ${path.basename(file)}`);
    }
    assert.ok(fs.readFileSync(secretsFile).includes(GOOD_OU_KEY));
  } finally { await t.close(); }
});

test('a page left open across a switch cannot submit under the other provider\'s price and notice', async () => {
  const t = await boot({ env: OU });
  try {
    await t.api('PUT', '/api/settings/video-key', { key: GOOD_OU_KEY });
    const image = await makeImage(t);
    assert.equal((await t.api('GET', '/api/video/models')).json.provider, 'openuncensored', 'the list says whose models these are');
    const ask = { asset_id: image.id, prompt: 'rain streaks down the glass', model: CHILI, duration: '5s', resolution: '768p' };
    // A page from before there was a choice never says; one that was showing Venice says Venice. Neither gets through.
    for (const provider of [undefined, 'venice', 'nowhere', 42, null]) {
      const r = await t.api('POST', '/api/videos', { ...ask, provider });
      assert.equal(r.status, 409, String(provider));
      assert.equal(r.json.error, 'provider_changed');
      assert.match(r.json.message, /OpenUncensored/);
    }
    assert.equal((await t.api('GET', '/api/jobs')).json.recent.filter((j) => j.kind === 'video').length, 0, 'no job was made');
    assert.equal(creates(t).length, 0);
    assert.equal(t.fv.state.requests.length, 0);
    assert.equal((await t.api('POST', '/api/videos', { ...ask, provider: 'openuncensored' })).status, 200);
    await idle(t.api);
    assert.equal(creates(t).length, 1);
  } finally { await t.close(); }

  const v = await boot();
  try {
    await v.api('PUT', '/api/settings/venice-key', { key: GOOD_KEY });
    const image = await makeImage(v);
    const ask = { asset_id: image.id, prompt: 'steam rises from the cup', model: VENICE_I2V, duration: '5s', resolution: '768P' };
    const r = await v.api('POST', '/api/videos', { ...ask, provider: 'openuncensored' });
    assert.equal(r.status, 409);
    assert.equal(r.json.error, 'provider_changed');
    assert.match(r.json.message, /Venice/);
    assert.equal(v.fv.state.requests.filter((q) => q.path === '/video/queue').length, 0);
    // Venice is what a page that says nothing has always meant: that still works, and so does saying it.
    assert.equal((await v.api('POST', '/api/videos', ask)).status, 200);
    assert.equal((await v.api('POST', '/api/videos', { ...ask, provider: 'venice' })).status, 200);
    await idle(v.api);
    assert.equal(v.fv.state.requests.filter((q) => q.path === '/video/queue').length, 2);
    assert.equal(v.fou.state.requests.length, 0);
  } finally { await v.close(); }
});

test('a video that had not been sent when the provider changed is sent to neither: it is made again from the page', async () => {
  const dir = tmpDir();
  let id;
  let t = await boot({ dir });
  try {
    await t.api('PUT', '/api/settings/venice-key', { key: GOOD_KEY });
    const image = await makeImage(t);
    const v = await t.api('POST', '/api/videos', { asset_id: image.id, prompt: 'the neon sign flickers [402]', model: VENICE_I2V, duration: '5s', resolution: '768P' });
    assert.equal(v.status, 200, v.text);
    id = v.json.job.id;
    await idle(t.api);
    assert.equal(t.app.store.getJob(id).error_code, 'insufficient_balance');
    assert.equal(t.app.store.getJob(id).remote_id, null, 'Venice never took it');
  } finally { await t.close(); }

  t = await boot({ dir, env: OU });
  try {
    await t.api('PUT', '/api/settings/video-key', { key: GOOD_OU_KEY });
    // 「重试」 on the old tile. Venice is not asked to make it: it is not the provider any more. OpenUncensored
    // is not asked either: the model, the price and the notice the page showed were Venice's.
    assert.equal((await t.api('POST', `/api/jobs/${id}/retry`, {})).status, 200);
    await waitFor(() => t.app.store.getJob(id).status === 'failed');
    const job = t.app.store.getJob(id);
    assert.equal(job.error_code, 'provider_changed');
    assert.equal(job.remote_id, null);
    assert.equal(t.fv.state.requests.length, 0, 'nothing went to Venice');
    assert.equal(t.fou.state.requests.filter((r) => r.auth).length, 0, 'nothing went to OpenUncensored');
    const again = await t.api('POST', `/api/jobs/${id}/retry`, {});
    assert.equal(again.status, 409);
    assert.equal(again.json.error, 'not_retryable');
    assert.equal((await t.api('GET', '/api/state')).json.cloud.spent_month, 0);
  } finally { await t.close(); }

  // Rolled back to Venice, the tile stays as it ended, with what it says: made again from the page.
  t = await boot({ dir });
  try {
    assert.equal((await t.api('POST', `/api/jobs/${id}/retry`, {})).json.error, 'not_retryable');
    assert.equal(t.fv.state.requests.filter((q) => q.path === '/video/queue').length, 0);
  } finally { await t.close(); }
});
