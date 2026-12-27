// The OpenUncensored video provider (design §5.4): the adapter against a fake of its API, then the
// video job on top of it. Nothing here reaches the real service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { openDb } from '../server/db.mjs';
import { Queues } from '../server/queue.mjs';
import { loadConfig } from '../server/config.mjs';
import { createProviders, publicInfo, ProviderError } from '../server/video/provider.mjs';
import { createOpenUncensored, submitBody, normalizeModel, isSelectable, OPENUNCENSORED } from '../server/video/openuncensored.mjs';
import { videoHandler } from '../server/video/job.mjs';
import { startFakeOpenUncensored, GOOD_OU_KEY, OTHER_OU_KEY, OU_CATALOG } from './fakes/openuncensored.mjs';
import { startFakeVenice, GOOD_KEY, fakeMp4 } from './fakes/venice.mjs';
import { solidPng } from './fakes/png.mjs';
import { tmpDir, waitFor } from './helpers.mjs';

const CHILI = 'minimax-h3-chili-image-to-video';
const WAN = 'wan-2.2-enhanced-image-to-video';
const OVI = 'ovi-image-to-video';
const DAY = 24 * 3600_000;
const creates = (fake) => fake.state.requests.filter((r) => r.method === 'POST' && r.path === '/videos');
/** Reads of the list of clips. */
const looks = (fake) => fake.state.requests.filter((r) => r.method === 'GET' && r.path === '/videos');
const FRAME = `data:image/jpeg;base64,${Buffer.from('not really a jpeg').toString('base64')}`;
/** An adapter whose every request gets the answer `answer(url)` makes: for replies no fake has a marker for. */
const answering = (answer) => createOpenUncensored({ baseUrl: 'http://127.0.0.1:9', getKey: () => GOOD_OU_KEY, fetch: async (url) => answer(String(url)) });
const reply = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

test('catalog: image-to-video models with a price, cheapest first, in the app\'s own terms; prices come from its table', async () => {
  const fake = await startFakeOpenUncensored();
  const ou = createOpenUncensored({ baseUrl: fake.url, getKey: () => null });
  const { models } = await ou.listModels();
  assert.deepEqual(models.map((m) => m.id), [CHILI, OVI, WAN], 'no text-to-video, no image model, nothing without a price');
  const chili = models[0];
  assert.deepEqual(chili.durations, ['4s', '5s', '6s', '7s', '8s', '9s', '10s', '11s', '12s', '13s', '14s', '15s']);
  assert.deepEqual(chili.resolutions, ['768p']);
  assert.equal(chili.default_duration, '5s');
  assert.equal(chili.default_resolution, '768p');
  assert.equal(chili.quote5, 0.17);
  assert.equal(chili.model_type, 'image-to-video');
  assert.equal(chili.privacy, 'relayed');
  assert.deepEqual(chili.upstream, ['venice']);
  assert.equal(chili.prompt_character_limit, 4000);
  assert.equal(chili.audio, true);
  assert.equal(chili.audio_configurable, false);
  assert.equal(chili.typical_wait_ms, 70000);
  const wan = models.find((m) => m.id === WAN);
  assert.deepEqual(wan.resolutions, ['480p', '720p'], 'low to high, like the rest of the app');
  assert.equal(wan.default_resolution, '720p');
  assert.equal(wan.quote5, 0.4);
  const ovi = models.find((m) => m.id === OVI);
  assert.deepEqual(ovi.resolutions, []);
  assert.equal(ovi.default_resolution, null);
  assert.equal(ovi.quote5, 0.22);

  const before = fake.state.requests.length;
  await ou.listModels();
  assert.equal(await ou.quote({ model: CHILI, duration: '10s', resolution: '768p' }), 0.4);
  assert.equal(await ou.quote({ model: WAN, duration: '8s', resolution: '480p' }), 0.32);
  assert.equal(await ou.quote({ model: WAN, duration: '5s' }), 0.4, 'no resolution given: the model\'s default');
  assert.equal(await ou.quote({ model: OVI, duration: '5s' }), 0.22);
  assert.equal(fake.state.requests.length, before, 'cached for an hour; a quote is not a request');
  assert.ok(fake.state.requests.every((r) => !r.auth), 'the catalog goes out without a key');
  // No price in the table: no quote, never a guess.
  await assert.rejects(ou.quote({ model: CHILI, duration: '3s', resolution: '768p' }), (e) => e instanceof ProviderError && e.code === 'upstream');
  await assert.rejects(ou.quote({ model: WAN, duration: '5s', resolution: '1080p' }), { code: 'upstream' });
  await assert.rejects(ou.quote({ model: 'nope', duration: '5s' }), { code: 'upstream' });
  await fake.close();
});

test('the catalog survives entries it does not expect', () => {
  assert.equal(isSelectable(null), false);
  assert.equal(isSelectable({ id: 'x', type: 'video', operations: ['image-to-video'], seconds: [], prices: [{ seconds: 5, usd: 1 }] }), false);
  assert.equal(isSelectable({ id: 'x', type: 'video', operations: 'image-to-video', seconds: [5], prices: [{ seconds: 5, usd: 1 }] }), false);
  const m = normalizeModel({ id: 'odd', type: 'video', operations: ['image-to-video'], seconds: [8, 6, 6, '5', -1], default_seconds: 99, resolutions: ['1080p', 7, '480p'], default_resolution: '4k', prices: [{ seconds: 6, resolution: '1080p', usd: 0.5 }, { seconds: 8, resolution: '1080p', usd: 'free' }, null], typical_wait_s: 'soon', providers: 'venice' });
  assert.deepEqual(m.durations, ['6s', '8s']);
  assert.deepEqual(m.resolutions, ['480p', '1080p']);
  assert.equal(m.default_duration, '6s');
  assert.equal(m.default_resolution, '1080p');
  assert.equal(m.quote5, 0.5);
  assert.deepEqual(m.prices, { '6|1080p': 0.5 });
  assert.equal(m.typical_wait_ms, null);
  assert.deepEqual(m.upstream, []);
  assert.equal(m.name, 'odd');
});

test('create sends model, prompt, the inline JPEG, whole seconds and a resolution only where the model has one', () => {
  const by = (id) => normalizeModel(OU_CATALOG.find((m) => m.id === id));
  const frame = 'data:image/jpeg;base64,AAAA';
  const params = { prompt: 'p', duration: '8s', resolution: '720p', image_url: frame, audio: true, aspect_ratio: '9:16' };
  assert.deepEqual(submitBody(by(WAN), params), { model: WAN, prompt: 'p', image: frame, seconds: 8, resolution: '720p' });
  assert.deepEqual(submitBody(by(OVI), { ...params, duration: '5s' }), { model: OVI, prompt: 'p', image: frame, seconds: 5 });
  // Only what this app made, sent inline: a link would have the service fetch an outside picture (design §6.3).
  for (const image_url of ['https://example.com/a.jpg', 'http://example.com/a.jpg', 'data:image/png;base64,AAAA', 'data:text/html;base64,AAAA', 'AAAA', '', undefined]) {
    assert.throws(() => submitBody(by(WAN), { ...params, image_url }), { code: 'bad_request' }, String(image_url));
  }
});

test('what the pages are told about a provider leaves out where its key is kept', () => {
  assert.deepEqual(publicInfo(OPENUNCENSORED), { id: 'openuncensored', name: 'OpenUncensored', key_prefix: 'ou-', text_to_video: false, remote_delete: false, retention_days: 7, charge: 'on_completion' });
});

test('key test reads the remaining credit; a wrong key is key_invalid; no key, no request', async () => {
  const fake = await startFakeOpenUncensored({ credit: 4.2 });
  const ou = createOpenUncensored({ baseUrl: fake.url, getKey: () => null });
  assert.deepEqual(await ou.testKey(GOOD_OU_KEY), { ok: true, remaining_usd: 4.2 });
  assert.deepEqual(await ou.testKey('ou-wrong-key-0000'), { ok: false, code: 'key_invalid' });
  assert.deepEqual(fake.state.requests.map((r) => r.path), ['/credits', '/credits']);
  const before = fake.state.requests.length;
  await assert.rejects(ou.poll({ queue_id: 'video_x', model: CHILI }), { code: 'no_key' });
  assert.equal(fake.state.requests.length, before);
  await fake.close();
  assert.deepEqual(await ou.testKey(GOOD_OU_KEY), { ok: false, code: 'network' }, 'the service is down');
});

test('a create that never connected is "network"; one that was sent and got no answer is "submit_unknown"', async () => {
  const fake = await startFakeOpenUncensored();
  const ou = createOpenUncensored({ baseUrl: fake.url, getKey: () => GOOD_OU_KEY });
  const model = (await ou.listModels()).models[0];
  const params = { prompt: 'waves roll in', duration: '5s', resolution: '768p', image_url: FRAME };
  await assert.rejects(ou.submit(model, { ...params, prompt: 'waves roll in [drop]' }), { code: 'submit_unknown', detail: /^没有等到答复：连接中断/ });
  await fake.close();
  // An address where nothing listens and nothing was ever connected to: the request cannot have arrived,
  // and trying again is safe. Not the one just closed: a connection still open to it from the calls
  // above may take the request and lose it, and that is rightly "may have been taken".
  const unused = net.createServer();
  await new Promise((r) => unused.listen(0, '127.0.0.1', r));
  const { port } = unused.address();
  await new Promise((r) => unused.close(r));
  const nowhere = createOpenUncensored({ baseUrl: `http://127.0.0.1:${port}`, getKey: () => GOOD_OU_KEY });
  await assert.rejects(nowhere.submit(model, params), (e) => e.code === 'network' && e.detail === undefined);
});

test('how a request ended without an answer: only a connection that never opened is "not sent"; the rest says whether it timed out or broke', async () => {
  const failing = (make) => createOpenUncensored({ baseUrl: 'http://127.0.0.1:9', getKey: () => GOOD_OU_KEY, fetch: async () => { throw make(); } });
  const fetchFailed = (code) => () => new TypeError('fetch failed', { cause: Object.assign(new Error('the socket, in their words'), code ? { code } : {}) });
  const timedOut = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  const create = (make) => failing(make).submit({ id: CHILI, resolutions: ['768p'] }, { prompt: 'the tide comes in', duration: '5s', resolution: '768p', image_url: FRAME });
  for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL', 'UND_ERR_CONNECT_TIMEOUT', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'DEPTH_ZERO_SELF_SIGNED_CERT']) {
    await assert.rejects(create(fetchFailed(code)), (e) => e.code === 'network' && e.detail === undefined, code);
  }
  for (const [make, detail] of [
    [fetchFailed('ECONNRESET'), '没有等到答复：连接中断（ECONNRESET）'],
    [fetchFailed('UND_ERR_SOCKET'), '没有等到答复：连接中断（UND_ERR_SOCKET）'],
    [fetchFailed('EPIPE'), '没有等到答复：连接中断（EPIPE）'],
    [fetchFailed(null), '没有等到答复：连接中断'],
    [() => new TypeError('fetch failed'), '没有等到答复：连接中断'],
    [timedOut, '没有等到答复：120 秒没有答复'],
  ]) {
    await assert.rejects(create(make), (e) => e.code === 'submit_unknown' && e.detail === detail, detail);
  }
  // Asking about a clip, or fetching it, is tried again whatever the reason; the reason is kept for the tile.
  const ask = (make) => failing(make).poll({ queue_id: 'video_x', model: CHILI });
  await assert.rejects(ask(fetchFailed('ECONNREFUSED')), (e) => e.code === 'network' && e.detail === '查询时没有连上');
  await assert.rejects(ask(fetchFailed('ECONNRESET')), (e) => e.code === 'network' && e.detail === '查询时连接中断（ECONNRESET）');
  await assert.rejects(ask(timedOut), (e) => e.code === 'network' && e.detail === '查询时60 秒没有答复');
  const fetching = (make) => createOpenUncensored({
    baseUrl: 'http://127.0.0.1:9', getKey: () => GOOD_OU_KEY,
    fetch: async (url) => { if (String(url).endsWith('/content')) throw make(); return reply(200, { id: 'video_x', status: 'completed', progress: 100 }); },
  }).poll({ queue_id: 'video_x', model: CHILI });
  await assert.rejects(fetching(timedOut), (e) => e.code === 'network' && e.detail === '下载时300 秒没有答复');
  await assert.rejects(fetching(fetchFailed('ECONNRESET')), (e) => e.code === 'network' && e.detail === '下载时连接中断（ECONNRESET）');
  // An answer that is an error of theirs, at either step.
  await assert.rejects(answering(() => reply(500, { error: { code: 'internal_error', message: 'A router bug.' } })).poll({ queue_id: 'video_x', model: CHILI }), (e) => e.code === 'upstream' && e.detail === '查询时 HTTP 500');
  await assert.rejects(answering(() => reply(429, { error: { code: 'rate_limit_exceeded', message: 'Slow down.' } })).poll({ queue_id: 'video_x', model: CHILI }), (e) => e.code === 'overloaded' && e.detail === '查询时 HTTP 429');
  const brokenFetch = answering((url) => (url.endsWith('/content') ? new Response('<html>502</html>', { status: 502, headers: { 'Content-Type': 'text/html' } }) : reply(200, { id: 'video_x', status: 'completed', progress: 100 })));
  await assert.rejects(brokenFetch.poll({ queue_id: 'video_x', model: CHILI }), (e) => e.code === 'upstream' && e.detail === '下载时 HTTP 502');
  // Nothing is added where there is no tile to show it on: the catalog and the key test.
  await assert.rejects(failing(fetchFailed('ECONNRESET')).listModels(), (e) => e.code === 'network' && e.detail === undefined);
  assert.deepEqual(await failing(timedOut).testKey(GOOD_OU_KEY), { ok: false, code: 'network' });
});

async function setup({ key = GOOD_OU_KEY, fakeOpts = {}, cfgOpts = {}, wrap = (p) => p } = {}) {
  const fake = await startFakeOpenUncensored({ processingPolls: 2, ...fakeOpts });
  const dir = tmpDir();
  const cfg = loadConfig({
    DARKROOM_HOME: dir, DARKROOM_MEDIA: path.join(dir, 'media'), DARKROOM_VIDEO_PROVIDER: 'openuncensored', OPENUNCENSORED_URL: fake.url,
    VENICE_URL: 'http://127.0.0.1:9', DARKROOM_VENICE_POLL_MS: '10', DARKROOM_VENICE_BACKOFF_MS: '5,10,20', ...cfgOpts,
  });
  const store = openDb(path.join(dir, 'd.db'));
  let theKey = key;
  const provider = wrap(createOpenUncensored({ baseUrl: cfg.openUncensoredUrl, getKey: () => theKey }));
  const updates = [];
  const assets = [];
  const handlers = { video: videoHandler({ store, provider, cfg, onAsset: (a) => assets.push(a) }) };
  const q = new Queues({ store, handlers, onJob: (j) => updates.push(j) });
  q.start();
  // A first frame made by "this app".
  const frameFile = path.join(dir, 'frame.png');
  fs.writeFileSync(frameFile, solidPng(64, 96));
  const frame = store.createAsset({ kind: 'image', file: frameFile, width: 64, height: 96, prompt: 'a mountain lake at dawn' });
  const { models } = await provider.listModels();
  const enqueue = (modelId, prompt, extra = {}) => {
    const m = models.find((x) => x.id === modelId);
    return q.enqueue({
      lane: 'cloud', kind: 'video', quote_usd: m.quote5,
      params: { provider: 'openuncensored', model: m.id, model_name: m.name, privacy: m.privacy, model_snapshot: m, prompt, duration: m.default_duration, resolution: m.default_resolution, asset_id: frame.id, ...extra },
    });
  };
  const failed = async (job) => { await waitFor(() => store.getJob(job.id).status === 'failed', { timeout: 15000 }); return store.getJob(job.id); };
  const done = async (job) => { await waitFor(() => store.getJob(job.id).status === 'done', { timeout: 15000 }); return store.getJob(job.id); };
  return { fake, store, q, cfg, provider, updates, assets, enqueue, failed, done, setKey: (k) => { theKey = k; }, frame, dir };
}

test('happy path: create, queued, in progress, the MP4 by the API with the key, saved; the clip stays on their side until they say', async () => {
  // Three days here, so that reading their figure can be told from assuming the usual seven.
  const { fake, store, q, updates, assets, enqueue, done, frame } = await setup({ fakeOpts: { retentionS: 3 * 24 * 3600 } });
  const job = enqueue(WAN, 'the water ripples, the camera pushes in slowly', { duration: '8s', resolution: '480p' });
  const finished = await done(job);
  assert.match(finished.remote_id, /^video_/);
  const firstWithId = updates.find((u) => u.id === job.id && u.remote_id);
  assert.equal(firstWithId.progress.phase, 'processing', 'the id lands in the database right after create');
  assert.equal(firstWithId.progress.average_ms, 70000, 'the model\'s typical wait is known from the start');

  const [create] = creates(fake);
  assert.equal(create.auth, `Bearer ${GOOD_OU_KEY}`);
  assert.match(create.type, /^application\/json/);
  assert.deepEqual(Object.keys(create.body).sort(), ['image', 'model', 'prompt', 'resolution', 'seconds']);
  assert.match(create.body.image, /^data:image\/jpeg;base64,/, 'the first frame goes inline, as a JPEG');
  assert.equal(create.body.seconds, 8);
  assert.equal(create.body.resolution, '480p');
  assert.equal(create.body.prompt, 'the water ripples, the camera pushes in slowly');
  assert.equal(creates(fake).length, 1);
  assert.equal(fake.state.linkedImages, undefined, 'never a link to a picture');

  const id = encodeURIComponent(finished.remote_id);
  const reads = fake.state.requests.filter((r) => r.path === `/videos/${id}`);
  assert.equal(reads.length, 3, 'queued, in_progress, completed');
  assert.ok(updates.some((u) => u.id === job.id && u.progress.percent > 0), 'their progress figure is passed on');
  const content = fake.state.requests.filter((r) => r.path === `/videos/${id}/content`);
  assert.equal(content.length, 1);
  assert.equal(content[0].auth, `Bearer ${GOOD_OU_KEY}`);
  assert.equal(fake.state.downloads.length, 0, 'the signed link is never used');
  assert.deepEqual([...new Set(fake.state.requests.map((r) => r.method))].sort(), ['GET', 'POST'], 'nothing is deleted: there is no call for it');

  const asset = store.getAsset(finished.asset_id);
  assert.equal(asset.kind, 'video');
  assert.equal(asset.parent_asset_id, frame.id);
  assert.equal(asset.cost_usd, 0.32, '8 s at 480p, as charged');
  assert.equal(asset.duration_s, 8);
  assert.equal(asset.width, 464);
  assert.equal(asset.params.provider, 'openuncensored');
  assert.equal(asset.params.privacy, 'relayed');
  assert.ok(Math.abs(asset.params.remote_expires_at - (Date.now() + 3 * DAY)) < 60_000, 'their copy expires when they say it does');
  assert.ok(fs.existsSync(asset.file) && asset.file.endsWith('.mp4'));
  assert.equal(assets.length, 1);
  assert.equal(finished.progress.phase, 'done');
  assert.equal(finished.progress.remote_deleted, false);
  assert.equal(finished.progress.remote_expires_at, asset.params.remote_expires_at);
  assert.equal(finished.quote_usd, 0.32, 'the charge replaces the estimate the job was queued with');
  assert.equal(store.monthSpend(0), 0.32);
  await q.stop(); await fake.close();
});

test('a model without resolutions: none is sent', async () => {
  const { fake, store, q, enqueue, done } = await setup();
  const finished = await done(enqueue(OVI, 'steam rises from the cup'));
  assert.deepEqual(Object.keys(creates(fake)[0].body).sort(), ['image', 'model', 'prompt', 'seconds']);
  assert.equal(store.getAsset(finished.asset_id).cost_usd, 0.22);
  await q.stop(); await fake.close();
});

test('the MP4 by a redirect to another origin: the key does not go with it', async () => {
  const { fake, q, enqueue, done } = await setup({ fakeOpts: { redirectContent: true } });
  await done(enqueue(CHILI, 'leaves drift across the water'));
  assert.equal(fake.state.downloads.length, 1);
  assert.equal(fake.state.downloads[0].auth, '', 'no Authorization header on the other origin');
  await q.stop(); await fake.close();
});

test('401 key invalid, 402 no credit: no id, nothing spent', async () => {
  const { fake, store, q, enqueue, failed, setKey } = await setup({ fakeOpts: { credit: 0.2 } });
  setKey('ou-wrong-key-0000');
  const a = await failed(enqueue(CHILI, 'clouds move'));
  assert.equal(a.error_code, 'key_invalid');
  setKey(GOOD_OU_KEY);
  const b = await failed(enqueue(CHILI, 'clouds move [402]'));
  assert.equal(b.error_code, 'insufficient_balance');
  assert.equal(b.remote_id, null);
  const c = await failed(enqueue(WAN, 'clouds move')); // $0.40 with $0.20 on the key
  assert.equal(c.error_code, 'insufficient_balance');
  assert.equal(store.monthSpend(0), 0);
  assert.equal(fake.state.videos.size, 0);
  await q.stop(); await fake.close();
});

test('refused by their upstream: sent once, never again, never reworded', async () => {
  const { fake, store, q, enqueue, failed } = await setup();
  const a = await failed(enqueue(CHILI, 'something [rejected]'));
  assert.equal(a.error_code, 'content_rejected');
  assert.equal(a.refunded, false, 'nothing was charged, so nothing was refunded');
  assert.equal(a.remote_id, null);
  assert.match(a.progress.detail, /^upstream_rejected_request/);
  assert.equal(q.retry(a.id).error, 'not_retryable');

  // The same code with another status says less about why. It is not sent again either.
  const b = await failed(enqueue(CHILI, 'something else [rejected-400]'));
  assert.equal(b.error_code, 'upstream_rejected');
  assert.equal(q.retry(b.id).error, 'not_retryable');
  assert.equal(creates(fake).length, 2, 'each was sent exactly once');
  assert.equal(store.monthSpend(0), 0);
  await q.stop(); await fake.close();
});

test('429 and 503 at create back off and try again, waiting as long as they ask; then give up', async () => {
  const { fake, store, q, updates, enqueue, done, failed } = await setup({ fakeOpts: { retryAfter: 1 } });
  const a = enqueue(CHILI, 'busy [429x1]');
  await done(a);
  assert.equal(creates(fake).length, 2);
  assert.ok(updates.some((u) => u.id === a.id && u.progress.retry_in_ms === 1000), 'Retry-After: 1 outlasts the 5 ms of the schedule');
  const [first, second] = creates(fake).map((r) => r.at);
  assert.ok(second - first >= 950, `the second create came ${second - first} ms after the first: it waited`);
  const b = enqueue(CHILI, 'credits could not be checked [503x1]');
  await done(b);
  assert.equal(fake.state.requests.filter((r) => r.body?.prompt === 'credits could not be checked [503x1]').length, 2);
  await q.stop(); await fake.close();

  const s2 = await setup();
  const c = await s2.failed(s2.enqueue(CHILI, 'very busy [429x9]'));
  assert.equal(c.error_code, 'overloaded');
  assert.equal(creates(s2.fake).length, 4, 'first try + 3 backoffs');
  assert.equal(c.remote_id, null);
  await s2.q.stop(); await s2.fake.close();
});

test('502 at create: nothing queued, nothing charged; 「重试」 creates it again', async () => {
  const { fake, store, q, enqueue, failed } = await setup();
  const a = await failed(enqueue(CHILI, 'the provider would not queue it [502]'));
  assert.equal(a.error_code, 'upstream');
  assert.equal(a.remote_id, null);
  assert.ok(q.retry(a.id).job);
  await waitFor(() => creates(fake).length === 2);
  await failed(a);
  assert.equal(store.monthSpend(0), 0);
  await q.stop(); await fake.close();
});

test('a clip that ends as failed costs nothing; 「重试」 creates a new one, and that one is counted', async () => {
  const { fake, store, q, enqueue, failed, done } = await setup();
  const a = enqueue(CHILI, 'the tide comes in [fail-once]');
  const first = await failed(a);
  assert.equal(first.error_code, 'generation_failed');
  assert.equal(first.remote_id, null, 'the id of a failed clip is of no more use');
  assert.match(first.progress.detail, /generation_failed/);
  assert.equal(store.monthSpend(0), 0);
  assert.equal(fake.state.spent, 0);

  assert.ok(q.retry(a.id).job);
  const second = await done(a);
  assert.equal(creates(fake).length, 2, 'a new clip, not another look at the failed one');
  assert.equal(second.refunded, false);
  assert.equal(store.getAsset(second.asset_id).cost_usd, 0.17);
  assert.equal(store.monthSpend(0), 0.17);
  assert.equal(fake.state.spent, 0.17);
  await q.stop(); await fake.close();
});

test('a clip that fails by the content policy stays refused: not charged, not retried', async () => {
  const { fake, store, q, enqueue, failed } = await setup();
  const a = await failed(enqueue(CHILI, 'something [fail-policy]'));
  assert.equal(a.error_code, 'content_rejected');
  assert.equal(a.refunded, true, 'not charged: it does not count as spent');
  assert.ok(a.remote_id);
  assert.equal(q.retry(a.id).error, 'not_retryable');
  assert.equal(creates(fake).length, 1);
  assert.equal(store.monthSpend(0), 0);
  await q.stop(); await fake.close();
});

test('timeout keeps the id; "再查一次" asks again without creating another', async () => {
  // The limit is max(the minimum wait, 4 × the model's typical wait): both shrunk here.
  const { fake, store, cfg, q, enqueue, failed, done } = await setup({ cfgOpts: { DARKROOM_VIDEO_MIN_WAIT_MS: '80' }, fakeOpts: { typicalWait: [0.005, 0.01] } });
  const a = enqueue(CHILI, 'waiting [slow]');
  const late = await failed(a);
  assert.equal(late.error_code, 'timeout');
  assert.ok(late.remote_id, 'id kept');
  assert.equal(store.monthSpend(0), 0.17, 'it may still complete and be charged: counted until known');
  fake.state.videos.get(late.remote_id).body.prompt = 'ready now';
  cfg.videoMinWaitMs = 600_000; // the short wait was for running out; this time it is to complete, however busy the machine
  assert.ok(q.retry(a.id).job);
  const finished = await done(a);
  assert.equal(finished.remote_id, late.remote_id);
  assert.equal(creates(fake).length, 1, 'never created twice');
  await q.stop(); await fake.close();
});

test('410 on the MP4 after 7 days: gone, expired, not retryable', async () => {
  const { store, q, enqueue, failed, fake } = await setup();
  const b = await failed(enqueue(CHILI, 'too late [gone]'));
  assert.equal(b.error_code, 'expired');
  assert.equal(q.retry(b.id).error, 'not_retryable');
  assert.equal(store.listAssets({ kind: 'video', limit: 10 }).length, 0);
  await q.stop(); await fake.close();
});

test('404 on a clip is not the end of it: another key cannot see it, the key that made it still can', async () => {
  const { fake, store, q, enqueue, failed, done, setKey } = await setup({ fakeOpts: { processingPolls: 30 } });
  const a = enqueue(CHILI, 'the tide comes in');
  await waitFor(() => store.getJob(a.id).remote_id);
  setKey(OTHER_OU_KEY); // a top-up handed out a new key, and it was pasted over the old one
  const lost = await failed(a);
  assert.equal(lost.error_code, 'not_found');
  assert.ok(lost.remote_id, 'the id is kept');
  assert.equal(store.monthSpend(0), 0.17, 'it may still complete on the first key: counted until known');
  // With the wrong key it stays that way, and it can be asked about again as often as it takes.
  assert.ok(q.retry(a.id).job);
  await waitFor(() => store.getJob(a.id).status !== 'failed');
  assert.equal((await failed(a)).error_code, 'not_found');
  setKey(GOOD_OU_KEY);
  assert.ok(q.retry(a.id).job);
  const finished = await done(a);
  assert.equal(finished.remote_id, lost.remote_id);
  assert.equal(creates(fake).length, 1, 'never created twice');
  assert.equal(store.listAssets({ kind: 'video', limit: 10 }).length, 1);
  await q.stop(); await fake.close();

  // A 404 that is not in their words (a page from whatever stands in front of them) reads the same when
  // asking about a clip: not found, ask again. At create there is no clip to look for: the request was not taken.
  const page = () => new Response('<html><body>404 Not Found</body></html>', { status: 404, headers: { 'Content-Type': 'text/html' } });
  await assert.rejects(answering(page).poll({ queue_id: 'video_x', model: CHILI }), (e) => e.code === 'not_found');
  await assert.rejects(answering(page).submit({ id: CHILI, resolutions: ['768p'] }, { prompt: 'the tide comes in', duration: '5s', resolution: '768p', image_url: FRAME }), (e) => e.code === 'bad_request');
});

test('a create without a clear answer: the clip is found on their list and collected like any other, made once and paid for once', async () => {
  const { fake, store, q, enqueue, done } = await setup();
  await done(enqueue(CHILI, 'the lamp sways'));
  assert.equal(looks(fake).length, 0, 'a clear answer needs no looking');
  // A gateway's page, their own 500, a 200 without an id, no answer at all; and one that turns up only after a while.
  const taken = ['[504]', '[500]', '[no-id]', '[drop-taken]', '[late]'];
  for (const marker of taken) {
    const before = creates(fake).length;
    const j = await done(enqueue(CHILI, `the lamp sways ${marker}`));
    assert.equal(creates(fake).length, before + 1, `${marker}: sent once`);
    assert.equal(fake.state.videos.get(j.remote_id).body.prompt, j.params.prompt, `${marker}: its own clip`);
    assert.ok(store.getAsset(j.asset_id), marker);
    assert.equal(j.progress.average_ms, 70000, marker);
    assert.ok(j.progress.submitted_at <= creates(fake).at(-1).at, `${marker}: timed from when it was sent, not from when it was found`);
  }
  assert.equal(looks(fake).length, 4 + 3, 'one look each, three for the late one');
  assert.ok(looks(fake).every((r) => r.search === '?limit=20' && r.auth === `Bearer ${GOOD_OU_KEY}`));
  assert.equal(store.monthSpend(0), 1.02, 'six clips, each counted once');
  assert.equal(fake.state.videos.size, 6);
  await q.stop(); await fake.close();
});

test('a create that is not on their list is left open and never sent again by itself; 「重试」 looks once more, then sends it', async () => {
  const { fake, store, q, enqueue, failed, done } = await setup();
  const j = await failed(enqueue(CHILI, 'the lamp sways [dropx1]'));
  assert.equal(j.error_code, 'submit_unknown');
  assert.equal(j.remote_id, null);
  // What came instead of a clear answer is kept beside it: the shape of it, never what was in it.
  // The code for a connection the other side dropped is the runtime's own and differs between Node versions.
  assert.match(j.progress.detail, /^没有等到答复：连接中断(（[\w.-]+）)?；它的列表里没有这段$/);
  assert.equal(looks(fake).length, 5, 'it was given time to turn up');
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(creates(fake).length, 1, 'sent once');
  assert.equal(store.monthSpend(0), 0, 'nothing is known to have been spent');
  assert.ok(q.retry(j.id).job);
  const again = await done(j);
  assert.equal(looks(fake).length, 6);
  assert.equal(creates(fake).length, 2);
  assert.equal(fake.state.videos.size, 1);
  assert.ok(again.progress.submitted_at > j.progress.at, 'timed from the create that was taken');
  await q.stop(); await fake.close();
});

test('while their list cannot be read nothing is sent on a guess, not even by 「重试」; once it can, the clip is collected', async () => {
  const { fake, store, q, enqueue, failed, done } = await setup();
  const said = { '[504]': 'HTTP 504', '[500]': 'internal_error: A router bug. Check the router logs.', '[no-id]': '答复里没有视频编号（HTTP 200，字段：object, status, progress）' };
  const odd = '它的列表和文档写的不一样';
  for (const [marker, list, why] of [
    ['[504]', [500, { error: { code: 'internal_error', message: 'A router bug.' } }], '查列表时 HTTP 500'],
    ['[500]', [200, { object: 'list' }], odd],
    ['[no-id]', [200, { object: 'list', data: [{ id: 'video_x', model: CHILI, seconds: '5', status: 'queued' }] }], odd],
    ['[504]', [401, { error: { code: 'invalid_api_key', message: 'Invalid or missing API key.' } }], '它不接受现在的 key，查不了它的列表'],
  ]) {
    fake.state.list = () => list;
    const before = creates(fake).length;
    const j = await failed(enqueue(CHILI, `the lamp sways ${marker}`));
    assert.equal(j.error_code, 'submit_unknown', marker);
    assert.equal(j.progress.detail, `${said[marker]}；${why}`);
    for (let i = 0; i < 2; i++) {
      assert.ok(q.retry(j.id).job);
      const still = await failed(j);
      assert.equal(still.error_code, 'submit_unknown', marker);
      assert.equal(still.progress.detail, `${why}；这次没有重新提交`);
    }
    fake.state.list = null;
    assert.ok(q.retry(j.id).job);
    const found = await done(j);
    assert.equal(fake.state.videos.get(found.remote_id).body.prompt, j.params.prompt);
    assert.equal(creates(fake).length, before + 1, `${marker}: made once, however often it was retried`);
  }
  // One bad answer is not the last word: it is asked again a poll later.
  const first = looks(fake).length + 1;
  fake.state.list = () => (looks(fake).length <= first ? [500, {}] : null);
  await done(enqueue(CHILI, 'the lamp glows [504]'));
  assert.equal(looks(fake).length, first + 1);
  assert.equal(store.monthSpend(0), 0.85);
  await q.stop(); await fake.close();
});

test('only a clip that fits is taken for the one that is looked for', async () => {
  const { fake, provider, q, enqueue, failed, done } = await setup();
  const own = await done(enqueue(CHILI, 'the gate opens'));
  const { videos } = await provider.recent();
  assert.deepEqual(videos, [{ queue_id: own.remote_id, model: CHILI, seconds: 5, created_at: fake.state.videos.get(own.remote_id).created_at * 1000, failed: false }], 'no signed link comes along');
  const entry = (o = {}) => ({ id: 'video_other', object: 'video', model: CHILI, seconds: '5', status: 'in_progress', progress: 10, created_at: Math.floor(Date.now() / 1000), ...o });
  const ago = (s) => ({ created_at: Math.floor(Date.now() / 1000) - s });
  const none = '它的列表里没有这段';
  const page = (last) => Array.from({ length: 20 }, (_, i) => entry({ id: `video_${i}`, model: WAN, ...(i === 19 ? last : {}) }));
  for (const [what, data, why] of [
    ['another model', () => [entry({ model: WAN })], none],
    ['another length', () => [entry({ seconds: '6' })], none],
    ['made well before', () => [entry(ago(600))], none],
    ['made well after', () => [entry(ago(-600))], none],
    ['one that failed', () => [entry({ status: 'failed' })], none],
    ['another job\'s', () => [entry({ id: own.remote_id })], none],
    ['a full page that reaches back far enough', () => page(ago(600)), none],
    ['a full page that does not', () => page({}), '它的列表看不到那么早'],
    ['two that fit', () => [entry({ id: 'video_a' }), entry({ id: 'video_b' })], '它的列表里有 2 段都对得上，分不清是哪一段'],
  ]) {
    fake.state.list = () => [200, { object: 'list', data: data() }];
    const j = await failed(enqueue(CHILI, 'the lamp sways [drop]'));
    assert.equal(j.error_code, 'submit_unknown', what);
    assert.equal(j.remote_id, null, what);
    assert.ok(j.progress.detail.endsWith(`；${why}`), `${what}: ${j.progress.detail}`);
  }
  await q.stop(); await fake.close();
});

test('two unclear creates at the same moment go out one after the other, and each finds its own clip', async () => {
  // Slow to answer, so that the second would be on its way before the first is settled.
  const { fake, store, q, enqueue, done } = await setup({ fakeOpts: { createDelay: 300 } });
  const jobs = ['the first lamp sways [504]', 'the second lamp sways [504]'].map((p) => enqueue(CHILI, p));
  for (const job of jobs) {
    const j = await done(job);
    assert.equal(fake.state.videos.get(j.remote_id).body.prompt, j.params.prompt);
  }
  const calls = fake.state.requests.filter((r) => r.path === '/videos').map((r) => r.method);
  assert.deepEqual(calls, ['POST', 'GET', 'POST', 'GET'], 'the first is settled before the second is sent');
  assert.equal(store.monthSpend(0), 0.34);
  await q.stop(); await fake.close();
});

test('this app stopped in the middle of a create: 「重试」 finds the clip where it was sent, whichever provider is active by then', async () => {
  const { fake, store, q, cfg, provider, enqueue, done, failed } = await setup();
  const like = await done(enqueue(CHILI, 'the tide turns'));
  const [chili] = (await provider.listModels()).models;
  const interrupted = (queues, phase) => {
    const job = store.createJob({ lane: 'cloud', kind: 'video', quote_usd: 0.17, params: like.params });
    store.updateJob(job.id, { status: 'running', started_at: Date.now(), progress: { phase, at: Date.now() } });
    queues.recover();
    assert.equal(store.getJob(job.id).error_code, 'submit_unknown', phase);
    return job;
  };
  // Venice has taken over: what is over there is still collected, but nothing new is sent there.
  const later = new Queues({ store, handlers: { video: videoHandler({ store, cfg, providerOf: () => provider, activeId: 'venice' }) } });
  for (const [queues, phase] of [[q, 'submitting'], [q, 'checking'], [later, 'submitting']]) {
    const { queue_id } = await provider.submit(chili, { prompt: 'the tide turns', duration: '5s', resolution: '768p', image_url: FRAME });
    const before = creates(fake).length;
    const job = interrupted(queues, phase);
    assert.ok(queues.retry(job.id).job);
    assert.equal((await done(job)).remote_id, queue_id);
    assert.equal(creates(fake).length, before, 'not made again');
  }
  const before = creates(fake).length;
  const lost = interrupted(later, 'submitting');
  assert.ok(later.retry(lost.id).job);
  assert.equal((await failed(lost)).error_code, 'provider_changed');
  assert.equal(creates(fake).length, before);
  await q.stop(); await later.stop(); await fake.close();
});

test('a state the reference does not name is waited for; when the wait runs out, the tile says which, and an ordinary wait says nothing', async () => {
  const { fake, store, q, enqueue, failed } = await setup({ cfgOpts: { DARKROOM_VIDEO_MIN_WAIT_MS: '150' }, fakeOpts: { typicalWait: [0.005, 0.01] } });
  const odd = await failed(enqueue(CHILI, 'the kettle steams [odd-state]'));
  assert.equal(odd.error_code, 'timeout');
  assert.ok(odd.remote_id, 'the id is kept: it may yet complete');
  assert.equal(odd.progress.detail, '状态不在文档里：rendering');
  const slow = await failed(enqueue(CHILI, 'the kettle steams [slow]'));
  assert.equal(slow.error_code, 'timeout');
  assert.equal(slow.progress.detail, null, 'still "in progress" is what a slow clip looks like: nothing to add');
  // 「再查一次」 starts from a clean slate: what the last attempt said is not carried into the next one.
  assert.ok(q.retry(odd.id).job);
  await waitFor(() => store.getJob(odd.id).status === 'running' && store.getJob(odd.id).progress.poll_started);
  assert.equal(store.getJob(odd.id).progress.detail, null);
  assert.equal((await failed(odd)).progress.detail, '状态不在文档里：rendering');
  assert.equal(creates(fake).length, 2, 'neither was created a second time');
  // An answer that is not JSON at all, and one without the field.
  const { poll } = answering(() => new Response('<html>ok</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }));
  assert.equal((await poll({ queue_id: 'video_x', model: CHILI })).note, '查询的答复不是 JSON');
  assert.equal((await answering(() => reply(200, { id: 'video_x' })).poll({ queue_id: 'video_x', model: CHILI })).note, '状态不在文档里：没有 status 字段');
  assert.equal((await answering(() => reply(200, { id: 'video_x', status: 'in_progress', progress: 10 })).poll({ queue_id: 'video_x', model: CHILI })).note, null);
  await q.stop(); await fake.close();
});

test('the service stops answering while a clip is being made: asked again each round; when the wait runs out the tile says the last reason', async () => {
  const { fake, store, q, enqueue, failed } = await setup({ cfgOpts: { DARKROOM_VIDEO_MIN_WAIT_MS: '300' }, fakeOpts: { typicalWait: [0.005, 0.01] } });
  const job = enqueue(CHILI, 'the fog lifts [slow]');
  await waitFor(() => store.getJob(job.id).remote_id);
  await fake.close();
  const late = await failed(job);
  assert.equal(late.error_code, 'timeout');
  assert.ok(late.remote_id, 'the id is kept');
  assert.equal(late.progress.detail, '查询时没有连上');
  await q.stop();
});

test('a hiccup while asking is asked again, and the reason is only about the last round: once the answers are ordinary again, it is not what the tile says', async () => {
  const { fake, store, cfg, q, enqueue, failed, done } = await setup({ fakeOpts: { typicalWait: [0.005, 0.01] } });
  const fin = await done(enqueue(CHILI, 'the tide goes out [poll-500x2]'));
  assert.equal(fake.state.videos.get(fin.remote_id).hiccups >= 2, true, 'two answers were errors');
  assert.ok(store.getAsset(fin.asset_id), 'and the clip was collected all the same');
  cfg.videoMinWaitMs = 200; // from here on the wait is meant to run out
  const late = await failed(enqueue(CHILI, 'the tide goes out [poll-500x2] [slow]'));
  assert.equal(late.error_code, 'timeout');
  assert.equal(fake.state.videos.get(late.remote_id).hiccups >= 2, true);
  assert.equal(late.progress.detail, null, 'the last answers were plain "in progress"');
  assert.equal(creates(fake).length, 2, 'neither was created twice');
  await q.stop(); await fake.close();
});

test('an MP4 that does not arrive whole: nothing half-saved is kept, the tile says so, and 「再查一次」 fetches it again without creating another', async () => {
  // The connection breaks part-way; or the answer is complete as an answer and carries half the file, or none.
  for (const [marker, how] of [['[cut]', /^[\w.-]+$/], ['[short]', /^文件不完整$/], ['[empty]', /^文件不完整$/]]) {
    const { fake, store, cfg, q, enqueue, failed, done } = await setup();
    const partFiles = () => fs.readdirSync(cfg.mediaDir, { recursive: true }).filter((f) => String(f).endsWith('.part'));
    const broken = await failed(enqueue(CHILI, `the river bends ${marker}`));
    assert.equal(broken.error_code, 'download_failed', marker);
    assert.match(broken.progress.detail, how, `${marker}: how it fell short, in a word`);
    assert.ok(broken.remote_id, `${marker}: the id is kept, the clip is still there`);
    assert.equal(broken.asset_id ?? null, null, marker);
    assert.equal(store.listAssets({ kind: 'video', limit: 10 }).length, 0, `${marker}: half a clip is not a clip`);
    assert.deepEqual(partFiles(), [], `${marker}: no half-written file is left behind`);
    assert.equal(store.monthSpend(0), 0.17, `${marker}: it was completed and charged, so it is counted`);
    assert.ok(q.retry(broken.id).job);
    const fin = await done(broken);
    assert.equal(fin.remote_id, broken.remote_id, marker);
    const asset = store.getAsset(fin.asset_id);
    assert.equal(fs.readFileSync(asset.file).subarray(4, 8).toString('latin1'), 'ftyp', marker);
    assert.equal(fs.statSync(asset.file).size, fakeMp4().length, `${marker}: the whole clip this time`);
    assert.deepEqual(partFiles(), [], marker);
    assert.equal(creates(fake).length, 1, `${marker}: never created twice`);
    assert.equal(store.monthSpend(0), 0.17, `${marker}: and paid for once`);
    await q.stop(); await fake.close();
  }
});

test('an MP4 that runs out of time part-way: the same, and how it ended is a word, not a number', async () => {
  // The clip arrives, but its body stops the way a fetch that ran out of time does.
  const stalls = () => new ReadableStream({
    start(c) { c.enqueue(new Uint8Array(2048)); },
    pull(c) { c.error(new DOMException('The operation was aborted due to timeout', 'TimeoutError')); },
  });
  const cutShort = (p) => ({ ...p, poll: async (x) => { const r = await p.poll(x); if (r.state !== 'video') return r; await r.body.cancel(); return { ...r, body: stalls() }; } });
  const { fake, store, cfg, q, enqueue, failed } = await setup({ wrap: cutShort });
  const broken = await failed(enqueue(CHILI, 'the river bends'));
  assert.equal(broken.error_code, 'download_failed');
  assert.equal(broken.progress.detail, 'TimeoutError');
  assert.ok(broken.remote_id);
  assert.deepEqual(fs.readdirSync(cfg.mediaDir, { recursive: true }).filter((f) => String(f).endsWith('.part')), []);
  assert.equal(store.listAssets({ kind: 'video', limit: 10 }).length, 0);
  await q.stop(); await fake.close();
});

test('their words are shown, but not a secret said back in them: the key, a bearer token, an inline file, the query of a link', async () => {
  const echo = `unhandled: headers={"authorization":"Bearer ${GOOD_OU_KEY}"} key=${GOOD_OU_KEY} body={"image":"data:image/jpeg;base64,${'QUJD'.repeat(8)}"} at https://cdn.example.com/dl/video_1.mp4?sig=abcdef0123&exp=99`;
  const clean = (d, what) => {
    assert.equal(typeof d, 'string', what);
    for (const secret of [GOOD_OU_KEY, 'QUJDQUJD', 'sig=', 'abcdef0123']) assert.equal(d.includes(secret), false, `${what}: ${secret}`);
  };
  const create = (ou) => ou.submit({ id: CHILI, resolutions: ['768p'] }, { prompt: 'the tide comes in', duration: '5s', resolution: '768p', image_url: FRAME }).then(() => assert.fail('accepted'), (e) => e);
  // A create their side failed (kept beside "may have been taken"), and one it turned down as malformed.
  const unsure = await create(answering(() => reply(500, { error: { code: 'internal_error', message: echo } })));
  assert.equal(unsure.code, 'submit_unknown');
  clean(unsure.detail, 'a 500 at create');
  assert.match(unsure.detail, /^internal_error: unhandled: headers=\{"authorization":"Bearer \[key\]"\} key=\[key\] body=\{"image":"\[data\]"\} at https:\/\/cdn\.example\.com\/dl\/video_1\.mp4\?…$/);
  const malformed = await create(answering(() => reply(400, { error: { code: 'invalid_request', message: echo } })));
  assert.equal(malformed.code, 'bad_request');
  clean(malformed.detail, 'a 400 at create');
  // A clip that ended as failed, with the same in its error.
  const ended = await answering(() => reply(200, { id: 'video_x', status: 'failed', error: { code: 'generation_failed', message: echo } })).poll({ queue_id: 'video_x', model: CHILI }).catch((e) => e);
  assert.equal(ended.code, 'generation_failed');
  clean(ended.detail, 'a failed clip');
  // A key of a shape the pattern would not take whole is still taken out: it is the one in use.
  const odd = 'ou-odd.key/with+signs=';
  const withOdd = createOpenUncensored({ baseUrl: 'http://127.0.0.1:9', getKey: () => odd, fetch: async () => reply(500, { error: { code: 'internal_error', message: `no such key ${odd} here` } }) });
  const e = await create(withOdd);
  assert.equal(e.detail, 'internal_error: no such key [key] here');
  // Not only the key in use: another one of theirs, or a token of another shape for a service behind them.
  const others = await create(answering(() => reply(500, { error: { code: 'internal_error', message: `upstream said: Authorization: Bearer vk-upstream-SECRET-9f2 was rejected; caller key ${OTHER_OU_KEY}` } })));
  assert.equal(others.detail, 'internal_error: upstream said: Authorization: Bearer [key] was rejected; caller key [key]');
  // Ordinary words are left as they are.
  const plain = await create(answering(() => reply(500, { error: { code: 'internal_error', message: 'A router bug. Check the router logs at https://status.example.com/incidents.' } })));
  assert.equal(plain.detail, 'internal_error: A router bug. Check the router logs at https://status.example.com/incidents.');
});

test('an answer that breaks off after its first line is a failed request, not "not JSON"; and a state that is a sentence is not repeated', async () => {
  const breaks = (err, type = 'application/json') => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"id":"vid')); }, pull(c) { c.error(err()); } }), { status: 200, headers: { 'Content-Type': type } });
  const socket = () => new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
  const timedOut = () => new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  const create = (ou) => ou.submit({ id: CHILI, resolutions: ['768p'] }, { prompt: 'the tide comes in', duration: '5s', resolution: '768p', image_url: FRAME });
  await assert.rejects(create(answering(() => breaks(socket))), (e) => e.code === 'submit_unknown' && e.detail === '答复没有收全（HTTP 200）：连接中断（UND_ERR_SOCKET）');
  await assert.rejects(create(answering(() => breaks(timedOut))), (e) => e.code === 'submit_unknown' && e.detail === '答复没有收全（HTTP 200）：120 秒没有答复');
  await assert.rejects(answering(() => breaks(socket)).poll({ queue_id: 'video_x', model: CHILI }), (e) => e.code === 'network' && e.detail === '查询时连接中断（UND_ERR_SOCKET）');
  await assert.rejects(answering(() => breaks(timedOut)).poll({ queue_id: 'video_x', model: CHILI }), (e) => e.code === 'network' && e.detail === '查询时60 秒没有答复');
  // The MP4 under a type that has to be looked into, and its first bytes never come.
  const mp4Breaks = (err) => answering((url) => (url.endsWith('/content')
    ? new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(4)); }, pull(c) { c.error(err()); } }), { status: 200, headers: { 'Content-Type': 'application/octet-stream' } })
    : reply(200, { id: 'video_x', status: 'completed', progress: 100 }))).poll({ queue_id: 'video_x', model: CHILI });
  await assert.rejects(mp4Breaks(socket), (e) => e.code === 'network' && e.detail === '下载时连接中断（UND_ERR_SOCKET）');
  await assert.rejects(mp4Breaks(timedOut), (e) => e.code === 'network' && e.detail === '下载时300 秒没有答复');
  // A catalog that is not JSON is their fault, said in the app's own terms; the key test just has no balance to show.
  const page = () => new Response('<html>ok</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
  await assert.rejects(answering(page).listModels(), (e) => e instanceof ProviderError && e.code === 'upstream');
  assert.deepEqual(await answering(page).testKey(GOOD_OU_KEY), { ok: true });
  // A state the reference does not name: its first word, never a sentence that could carry content.
  const state = async (status) => (await answering(() => reply(200, { id: 'video_x', status })).poll({ queue_id: 'video_x', model: CHILI })).note;
  assert.equal(await state('rendering'), '状态不在文档里：rendering');
  assert.equal(await state('blocked: prompt "the tide comes in" is not allowed'), '状态不在文档里：blocked…');
  assert.equal(await state('"quoted"'), '状态不在文档里：…');
  assert.equal(await state(''), '状态不在文档里：没有 status 字段');
  assert.equal(await state(42), '状态不在文档里：没有 status 字段');
});

test('something that is not one of the provider\'s own errors while collecting ends as "network", never as a number', async () => {
  const throws = (p) => ({ ...p, poll: async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); } });
  const { fake, q, enqueue, failed } = await setup({ wrap: throws });
  const j = await failed(enqueue(CHILI, 'the river bends'));
  assert.equal(j.error_code, 'network');
  assert.ok(j.remote_id, 'the id is kept');
  await q.stop(); await fake.close();
});

test('a bare 422 is a malformed request, not a refusal of the content: it says what was wrong', async () => {
  const { fake, q, enqueue, failed } = await setup();
  const j = await failed(enqueue(CHILI, 'the curtain moves [422-validation]'));
  assert.equal(j.error_code, 'bad_request');
  assert.match(j.progress.detail, /body\.seconds: Input should be a valid integer/);
  assert.equal(creates(fake).length, 1);
  await q.stop(); await fake.close();
});

test('the MP4 is taken for what it is, not for its label: octet-stream or no type is saved; a page or other bytes are not', async () => {
  const { fake, store, cfg, q, enqueue, done, failed } = await setup({ fakeOpts: { typicalWait: [0.005, 0.01] } });
  for (const marker of ['[octet]', '[no-type]']) {
    const fin = await done(enqueue(CHILI, `snow falls ${marker}`));
    const asset = store.getAsset(fin.asset_id);
    assert.equal(asset.width, 464, marker);
    assert.equal(fs.readFileSync(asset.file).subarray(4, 8).toString('latin1'), 'ftyp', `${marker}: the whole file, from its first byte`);
  }
  cfg.videoMinWaitMs = 150; // from here on the wait is meant to run out
  for (const [marker, type] of [['[html]', 'text/html'], ['[not-mp4]', 'application/octet-stream']]) {
    const j = await failed(enqueue(CHILI, `snow falls ${marker}`));
    assert.equal(j.error_code, 'timeout', `${marker}: asked again each round, never saved`);
    assert.ok(j.remote_id, 'and the id is kept for 「再查一次」');
    assert.equal(j.progress.detail, `成片已完成，但下载到的不是视频（${type}）`, 'the wait ran out on something other than "still being made", and says what');
  }
  assert.equal(store.listAssets({ kind: 'video', limit: 10 }).length, 2);
  await q.stop(); await fake.close();
});

test('what counts as a refusal of the content: their code or plain words about content, not any "refused" or "not allowed"', async () => {
  const poll = (error) => answering(() => reply(200, { id: 'video_x', status: 'failed', error })).poll({ queue_id: 'video_x', model: CHILI });
  await assert.rejects(poll({ code: 'provider_error', message: 'The provider refused the connection.' }), { code: 'generation_failed' });
  await assert.rejects(poll({ code: 'generation_failed', message: 'duration 7s is not allowed for this model' }), { code: 'generation_failed' });
  await assert.rejects(poll({ message: 'rejected by the model provider (content flagged)' }), { code: 'content_rejected' });
  await assert.rejects(poll({ code: 'content_policy_violation', message: 'Refused.' }), { code: 'content_rejected' });
  await assert.rejects(poll('blocked by the safety system'), { code: 'content_rejected' });
  await assert.rejects(poll(null), (e) => e.code === 'generation_failed' && e.refunded === true && e.detail === null);
  // At create, relayed from their upstream: 422 is how the upstream says "this content"; otherwise only plain words do.
  const create = (status, message) => answering(() => reply(status, { error: { code: 'upstream_rejected_request', type: 'invalid_request_error', message } }))
    .submit({ id: CHILI, resolutions: ['768p'] }, { prompt: 'the kettle steams', duration: '5s', resolution: '768p', image_url: FRAME });
  await assert.rejects(create(400, 'duration 7s is not allowed for this model'), (e) => e.code === 'upstream_rejected' && /not allowed/.test(e.detail));
  await assert.rejects(create(400, 'The request violates the content policy.'), { code: 'content_rejected' });
  await assert.rejects(create(422, 'Unprocessable.'), { code: 'content_rejected' });
});

test('Retry-After is believed up to a minute; a clip that comes without an expiry is taken to last the usual 7 days', async () => {
  const busy = answering(() => reply(429, { error: { code: 'rate_limit_exceeded', message: 'Every provider for the model is rate limited.' } }, { 'Retry-After': '3600' }));
  await assert.rejects(busy.submit({ id: CHILI, resolutions: ['768p'] }, { prompt: 'the kettle steams', duration: '5s', resolution: '768p', image_url: FRAME }),
    (e) => e.code === 'overloaded' && e.retry_after_ms === 60_000);
  const mp4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0]);
  const ou = answering((url) => (url.endsWith('/content') ? new Response(mp4, { status: 200, headers: { 'Content-Type': 'video/mp4' } })
    : reply(200, { id: 'video_x', status: 'completed', progress: 100, ou: { price_usd: 0.17, download_url: 'https://signed.example/x.mp4?sig=1' } })));
  const r = await ou.poll({ queue_id: 'video_x', model: CHILI });
  assert.equal(r.state, 'video');
  assert.equal(r.price_usd, 0.17);
  assert.ok(Math.abs(r.expires_at - (Date.now() + 7 * DAY)) < 60_000);
  await r.body.cancel();
});

test('409 on the MP4 just after "completed": keep asking', async () => {
  const { fake, q, enqueue, done } = await setup();
  const finished = await done(enqueue(CHILI, 'almost there [409x2]'));
  const content = fake.state.requests.filter((r) => r.path === `/videos/${finished.remote_id}/content`);
  assert.equal(content.length, 3);
  await q.stop(); await fake.close();
});

test('restart while in progress: the next process asks about the same id', async () => {
  const { fake, store, q, enqueue, cfg } = await setup({ fakeOpts: { processingPolls: 1000 } });
  const a = enqueue(CHILI, 'a long one');
  await waitFor(() => store.getJob(a.id).remote_id);
  await q.stop();
  const remote = store.getJob(a.id).remote_id;
  assert.equal(store.getJob(a.id).status, 'running');
  fake.state.videos.get(remote).polls = 5000; // finished while we were down

  const provider = createOpenUncensored({ baseUrl: cfg.openUncensoredUrl, getKey: () => GOOD_OU_KEY });
  const q2 = new Queues({ store, handlers: { video: videoHandler({ store, provider, cfg }) } });
  q2.recover();
  q2.start();
  await waitFor(() => store.getJob(a.id).status === 'done', { timeout: 5000 });
  assert.equal(creates(fake).length, 1);
  assert.equal(store.getJob(a.id).remote_id, remote);
  await q2.stop(); await fake.close();
});

test('each job is collected where it was submitted, and each service only ever sees its own key', async () => {
  const fou = await startFakeOpenUncensored({ processingPolls: 1 });
  const fv = await startFakeVenice({ processingPolls: 1 });
  const dir = tmpDir();
  const cfg = loadConfig({ DARKROOM_HOME: dir, DARKROOM_MEDIA: path.join(dir, 'media'), DARKROOM_VIDEO_PROVIDER: 'openuncensored', OPENUNCENSORED_URL: fou.url, VENICE_URL: fv.url, DARKROOM_VENICE_POLL_MS: '10' });
  const store = openDb(path.join(dir, 'd.db'));
  const providers = createProviders({
    active: cfg.videoProvider,
    venice: { baseUrl: cfg.veniceUrl, getKey: () => GOOD_KEY },
    openuncensored: { baseUrl: cfg.openUncensoredUrl, getKey: () => GOOD_OU_KEY },
  });
  assert.equal(providers.active.id, 'openuncensored');
  assert.equal(providers.of(undefined).id, 'venice', 'a job from before there was a choice is Venice\'s');
  assert.equal(providers.of('nowhere'), null);
  const q = new Queues({ store, handlers: { video: videoHandler({ store, providerOf: providers.of, cfg }) } });
  q.start();
  const frameFile = path.join(dir, 'frame.png');
  fs.writeFileSync(frameFile, solidPng(64, 96));
  const frame = store.createAsset({ kind: 'image', file: frameFile, width: 64, height: 96, prompt: 'a mountain lake at dawn' });
  const vm = (await providers.of('venice').listModels()).models.find((m) => m.id === 'minimax-h3-max-turbo-image-to-video');
  const om = (await providers.active.listModels()).models.find((m) => m.id === CHILI);
  const base = { prompt: 'mist lifts off the lake', duration: '5s', asset_id: frame.id };
  // As a job left by the version before this one: no provider in it at all.
  const old = q.enqueue({ lane: 'cloud', kind: 'video', quote_usd: vm.quote5, params: { ...base, model: vm.id, model_name: vm.name, privacy: vm.privacy, model_snapshot: vm, resolution: '768P' } });
  const fresh = q.enqueue({ lane: 'cloud', kind: 'video', quote_usd: om.quote5, params: { ...base, provider: 'openuncensored', model: om.id, model_name: om.name, privacy: om.privacy, model_snapshot: om, resolution: '768p' } });
  const lost = q.enqueue({ lane: 'cloud', kind: 'video', quote_usd: 1, params: { ...base, provider: 'nowhere', model: 'x', model_snapshot: om } });
  await waitFor(() => [old, fresh, lost].every((j) => ['done', 'failed'].includes(store.getJob(j.id).status)), { timeout: 8000 });

  assert.equal(store.getJob(old.id).status, 'done');
  assert.equal(store.getAsset(store.getJob(old.id).asset_id).params.provider, 'venice');
  assert.equal(store.getJob(old.id).progress.remote_deleted, true);
  assert.equal(store.getJob(fresh.id).status, 'done');
  assert.equal(store.getAsset(store.getJob(fresh.id).asset_id).params.provider, 'openuncensored');
  assert.equal(store.getJob(lost.id).error_code, 'provider_unavailable');

  assert.ok(fv.state.requests.some((r) => r.path === '/video/queue') && fou.state.requests.some((r) => r.path === '/videos'));
  assert.ok(fv.state.requests.every((r) => !r.auth || r.auth === `Bearer ${GOOD_KEY}`), 'Venice saw only its own key');
  assert.ok(fou.state.requests.every((r) => !r.auth || r.auth === `Bearer ${GOOD_OU_KEY}`), 'OpenUncensored saw only its own key');
  await q.stop(); await fou.close(); await fv.close();
});

test('configuration: the provider is venice unless named; a name this version does not know, or a plain-http API, stops the server', () => {
  const base = { DARKROOM_HOME: tmpDir() };
  assert.equal(loadConfig(base).videoProvider, 'venice');
  assert.equal(loadConfig({ ...base, DARKROOM_VIDEO_PROVIDER: '' }).videoProvider, 'venice');
  assert.equal(loadConfig({ ...base, DARKROOM_VIDEO_PROVIDER: ' OpenUncensored ' }).videoProvider, 'openuncensored');
  assert.equal(loadConfig(base).openUncensoredUrl, 'https://api.openuncensored.com/v1');
  assert.equal(loadConfig({ ...base, OPENUNCENSORED_URL: 'http://127.0.0.1:4398/' }).openUncensoredUrl, 'http://127.0.0.1:4398');
  assert.throws(() => loadConfig({ ...base, DARKROOM_VIDEO_PROVIDER: 'somewhere-else' }), /DARKROOM_VIDEO_PROVIDER must be one of venice, openuncensored/);
  assert.throws(() => loadConfig({ ...base, OPENUNCENSORED_URL: 'http://api.example.com/v1' }), /must start with https/);
  assert.throws(() => loadConfig({ ...base, OPENUNCENSORED_URL: 'https://user:pw@api.example.com/v1' }), /just a base address/);
  assert.throws(() => loadConfig({ ...base, OPENUNCENSORED_URL: 'not a url' }), /is not a URL/);
});
