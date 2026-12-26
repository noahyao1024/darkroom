import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openDb } from '../server/db.mjs';
import { Queues } from '../server/queue.mjs';
import { loadConfig } from '../server/config.mjs';
import { createProvider } from '../server/video/provider.mjs';
import { submitBody, normalizeModel, isSelectable } from '../server/video/venice.mjs';
import { videoHandler, pollLimitMs } from '../server/video/job.mjs';
import { isMp4, mp4Size, mp4Whole } from '../server/media.mjs';
import { startFakeVenice, GOOD_KEY, CATALOG, fakeMp4 } from './fakes/venice.mjs';
import { solidPng } from './fakes/png.mjs';
import { tmpDir, waitFor } from './helpers.mjs';

test('catalog filter and sort: uncensored, video types, online, no reference/multi-angle; private first, then price', async () => {
  const fake = await startFakeVenice();
  const v = createProvider({ baseUrl: fake.url, getKey: () => null });
  const { models } = await v.listModels();
  assert.deepEqual(models.map((m) => m.id), [
    'longcat-distilled-image-to-video', // private $0.09
    'ovi-image-to-video', // private $0.22 (no resolutions)
    'minimax-h3-max-turbo-image-to-video', // private $0.24
    'minimax-h3-max-turbo-text-to-video', // private $0.24
    'wan-2-2-enhanced-image-to-video', // anonymized $0.40
    'wan-2.6-image-to-video', // anonymized $0.40
  ]);
  assert.equal(models[2].quote5, 0.24);
  assert.equal(models[2].default_resolution, '768P');
  assert.deepEqual(models[2].resolutions, ['480P', '768P', '1080P']);
  assert.equal(models.find((m) => m.id === 'wan-2.6-image-to-video').min_short_side, 720);
  const before = fake.state.requests.length;
  await v.listModels();
  assert.equal(fake.state.requests.length, before, 'cached for an hour');
  assert.ok(fake.state.requests.every((r) => !r.auth), 'catalog and quotes go out without a key');
  assert.equal(await v.quote({ model: 'minimax-h3-max-turbo-image-to-video', duration: '10s', resolution: '1080P' }), 0.96);
  await fake.close();
});

test('submit sends only the fields the model accepts', () => {
  const by = (id) => normalizeModel(CATALOG.find((m) => m.id === id));
  const params = { prompt: 'p', duration: '5s', resolution: '768P', image_url: 'data:x', audio: true, aspect_ratio: '9:16' };
  assert.deepEqual(Object.keys(submitBody(by('minimax-h3-max-turbo-image-to-video'), params)).sort(), ['duration', 'image_url', 'model', 'prompt', 'resolution']);
  assert.deepEqual(Object.keys(submitBody(by('minimax-h3-max-turbo-text-to-video'), params)).sort(), ['aspect_ratio', 'duration', 'model', 'prompt', 'resolution']);
  assert.deepEqual(Object.keys(submitBody(by('ovi-image-to-video'), params)).sort(), ['duration', 'image_url', 'model', 'prompt']);
  assert.deepEqual(Object.keys(submitBody(by('wan-2.6-image-to-video'), params)).sort(), ['audio', 'duration', 'image_url', 'model', 'prompt', 'resolution']);
  assert.equal(isSelectable(CATALOG.find((m) => m.id === 'vidu-reference-to-video')), false);
});

test('poll limit is max(10 min, 4 × average)', () => {
  assert.equal(pollLimitMs(145000), 600000);
  assert.equal(pollLimitMs(300000), 1200000);
  assert.equal(pollLimitMs(null), 600000);
});

test('mp4Size reads the video track size of a real MP4', () => {
  assert.deepEqual(mp4Size(fakeMp4()), { width: 464, height: 688 });
});

async function setup({ key = GOOD_KEY, fakeOpts = {}, cfgOpts = {} } = {}) {
  const fake = await startFakeVenice({ processingPolls: 2, ...fakeOpts });
  const dir = tmpDir();
  const cfg = loadConfig({ DARKROOM_HOME: dir, DARKROOM_MEDIA: path.join(dir, 'media'), VENICE_URL: fake.url, DARKROOM_VENICE_POLL_MS: '10', DARKROOM_VENICE_BACKOFF_MS: '5,10,20', ...cfgOpts });
  const store = openDb(path.join(dir, 'd.db'));
  let theKey = key;
  const provider = createProvider({ baseUrl: cfg.veniceUrl, getKey: () => theKey });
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
      params: { model: m.id, model_name: m.name, privacy: m.privacy, model_snapshot: m, prompt, duration: '5s', resolution: m.default_resolution, asset_id: m.model_type === 'image-to-video' ? frame.id : null, ...extra },
    });
  };
  return { fake, store, q, cfg, updates, assets, enqueue, setKey: (k) => { theKey = k; }, frame, dir };
}

test('happy path: submit, PROCESSING, MP4 body, saved, remote deleted; queue_id recorded first', async () => {
  const { fake, store, q, updates, assets, enqueue, frame } = await setup();
  const job = enqueue('minimax-h3-max-turbo-image-to-video', 'the water ripples, the camera pushes in slowly');
  await waitFor(() => store.getJob(job.id).status === 'done', { timeout: 5000 });
  const done = store.getJob(job.id);
  assert.ok(done.remote_id);
  const firstWithId = updates.find((u) => u.id === job.id && u.remote_id);
  assert.equal(firstWithId.progress.phase, 'processing', 'queue_id lands in the database right after submit');
  const submit = fake.state.requests.find((r) => r.path === '/video/queue');
  assert.equal(submit.auth, `Bearer ${GOOD_KEY}`);
  assert.match(submit.body.image_url, /^data:image\/jpeg;base64,/, 'first frame converted to JPEG');
  assert.ok(fake.state.requests.some((r) => r.path === '/video/retrieve' && r.body.delete_media_on_completion === false));
  assert.ok(fake.state.deleted.has(done.remote_id), 'remote copy deleted after saving');
  const asset = store.getAsset(done.asset_id);
  assert.equal(asset.kind, 'video');
  assert.equal(asset.parent_asset_id, frame.id);
  assert.equal(asset.cost_usd, 0.24);
  assert.equal(asset.duration_s, 5);
  assert.equal(asset.width, 464);
  assert.ok(fs.existsSync(asset.file) && asset.file.endsWith('.mp4'));
  assert.equal(assets.length, 1);
  assert.ok(updates.some((u) => u.id === job.id && u.progress.average_ms === 145000), 'average_execution_time reported');
  assert.equal(store.monthSpend(0), 0.24);
  await q.stop(); await fake.close();
});

test('download_url models: COMPLETED → GET without auth → DELETE', async () => {
  const { fake, store, q, enqueue } = await setup();
  const job = enqueue('longcat-distilled-image-to-video', 'leaves drift across the water');
  await waitFor(() => store.getJob(job.id).status === 'done', { timeout: 5000 });
  const dl = fake.state.requests.filter((r) => r.path.startsWith('/download/'));
  assert.deepEqual(dl.map((r) => r.method), ['GET', 'DELETE']);
  assert.ok(dl.every((r) => !r.auth), 'download_url is fetched without the key');
  await q.stop(); await fake.close();
});

test('text-to-video sends aspect_ratio and no image', async () => {
  const { fake, store, q, enqueue } = await setup();
  const job = enqueue('minimax-h3-max-turbo-text-to-video', 'a slow pan across a misty valley', { aspect_ratio: '9:16' });
  await waitFor(() => store.getJob(job.id).status === 'done', { timeout: 5000 });
  const submit = fake.state.requests.find((r) => r.path === '/video/queue');
  assert.equal(submit.body.aspect_ratio, '9:16');
  assert.ok(!('image_url' in submit.body));
  await q.stop(); await fake.close();
});

test('401 key invalid, 402 no balance: no queue_id, nothing spent', async () => {
  const { fake, store, q, enqueue, setKey } = await setup();
  setKey('wrong');
  const a = enqueue('minimax-h3-max-turbo-image-to-video', 'clouds move');
  await waitFor(() => store.getJob(a.id).status === 'failed');
  assert.equal(store.getJob(a.id).error_code, 'key_invalid');
  setKey(GOOD_KEY);
  const b = enqueue('minimax-h3-max-turbo-image-to-video', 'clouds move [402]');
  await waitFor(() => store.getJob(b.id).status === 'failed');
  assert.equal(store.getJob(b.id).error_code, 'insufficient_balance');
  assert.equal(store.getJob(b.id).remote_id, null);
  assert.equal(store.monthSpend(0), 0);
  await q.stop(); await fake.close();
});

test('422: refund recorded, suggested prompt kept for display, no retry or rewrite', async () => {
  const { fake, store, q, enqueue } = await setup();
  const a = enqueue('minimax-h3-max-turbo-image-to-video', 'something [422]');
  await waitFor(() => store.getJob(a.id).status === 'failed');
  const ja = store.getJob(a.id);
  assert.equal(ja.error_code, 'content_rejected');
  assert.equal(ja.refunded, true);
  assert.equal(ja.progress.suggested_prompt, 'a calm lake at dawn');
  assert.equal(fake.state.requests.filter((r) => r.path === '/video/queue').length, 1, 'submitted exactly once');
  assert.equal(q.retry(a.id).error, 'not_retryable');

  const b = enqueue('minimax-h3-max-turbo-image-to-video', 'something [422-later]');
  await waitFor(() => store.getJob(b.id).status === 'failed', { timeout: 5000 });
  const jb = store.getJob(b.id);
  assert.equal(jb.error_code, 'content_rejected');
  assert.ok(jb.remote_id);
  assert.equal(jb.refunded, true);
  assert.equal(store.monthSpend(0), 0, 'refunded jobs are not counted');
  await q.stop(); await fake.close();
});

test('429 at submit backs off three times', async () => {
  const { fake, store, q, enqueue } = await setup();
  const a = enqueue('minimax-h3-max-turbo-image-to-video', 'busy [429x2]');
  await waitFor(() => store.getJob(a.id).status === 'done', { timeout: 5000 });
  assert.equal(fake.state.requests.filter((r) => r.path === '/video/queue').length, 3);
  const b = enqueue('minimax-h3-max-turbo-image-to-video', 'very busy [429x9]');
  await waitFor(() => store.getJob(b.id).status === 'failed', { timeout: 5000 });
  assert.equal(store.getJob(b.id).error_code, 'overloaded');
  assert.equal(fake.state.requests.filter((r) => r.body.prompt === 'very busy [429x9]').length, 4, 'first try + 3 backoffs');
  await q.stop(); await fake.close();
});

test('timeout keeps the queue_id; "再查一次" polls again without resubmitting', async () => {
  const { fake, store, cfg, q, enqueue } = await setup({ cfgOpts: { DARKROOM_VIDEO_MIN_WAIT_MS: '80' }, fakeOpts: { average: 10 } });
  const a = enqueue('minimax-h3-max-turbo-image-to-video', 'waiting [slow]');
  await waitFor(() => store.getJob(a.id).status === 'failed', { timeout: 5000 });
  const failed = store.getJob(a.id);
  assert.equal(failed.error_code, 'timeout');
  assert.ok(failed.remote_id, 'queue_id kept');
  fake.state.jobs.get(failed.remote_id).body.prompt = 'ready now';
  cfg.videoMinWaitMs = 600_000; // the short wait was for running out; this time it is to complete, however busy the machine
  assert.ok(q.retry(a.id).job);
  await waitFor(() => store.getJob(a.id).status === 'done', { timeout: 5000 });
  assert.equal(store.getJob(a.id).remote_id, failed.remote_id);
  assert.equal(fake.state.requests.filter((r) => r.path === '/video/queue').length, 1, 'never resubmitted');
  await q.stop(); await fake.close();
});

test('an MP4 that does not arrive whole: no half-written file, the queue_id kept, and "再查一次" fetches it again: it is only deleted there once it is whole here', async () => {
  // The connection breaks part-way; or the answer is complete as an answer and carries half the file.
  for (const marker of ['[cut]', '[short]']) {
    const { fake, store, cfg, q, enqueue } = await setup();
    const partFiles = () => fs.readdirSync(cfg.mediaDir, { recursive: true }).filter((f) => String(f).endsWith('.part'));
    const a = enqueue('minimax-h3-max-turbo-image-to-video', `the river bends ${marker}`);
    await waitFor(() => store.getJob(a.id).status === 'failed', { timeout: 5000 });
    const broken = store.getJob(a.id);
    assert.equal(broken.error_code, 'download_failed', marker);
    assert.ok(broken.remote_id, `${marker}: queue_id kept`);
    assert.equal(store.listAssets({ kind: 'video', limit: 10 }).length, 0, `${marker}: half a clip is not a clip`);
    assert.deepEqual(partFiles(), [], `${marker}: nothing half-written is left`);
    assert.equal(fake.state.deleted.has(broken.remote_id), false, `${marker}: not deleted there, it never arrived whole here`);
    assert.ok(q.retry(a.id).job);
    await waitFor(() => store.getJob(a.id).status === 'done', { timeout: 5000 });
    const asset = store.getAsset(store.getJob(a.id).asset_id);
    assert.equal(fs.statSync(asset.file).size, fakeMp4().length, `${marker}: the whole clip this time`);
    assert.deepEqual(partFiles(), [], marker);
    assert.equal(fake.state.deleted.has(broken.remote_id), true, `${marker}: and now it is deleted there`);
    assert.equal(fake.state.requests.filter((r) => r.path === '/video/queue').length, 1, `${marker}: never resubmitted`);
    await q.stop(); await fake.close();
  }
});

test('mp4Whole: a whole clip; one cut short anywhere is not; bytes after its end are not held against it', () => {
  const whole = fakeMp4();
  assert.equal(isMp4(whole), true);
  assert.equal(mp4Whole(whole), true);
  for (const n of [0, 7, 8, 27, 28, 44, 100, whole.length >> 1, whole.length - 9, whole.length - 1]) assert.equal(mp4Whole(whole.subarray(0, n)), false, `cut at ${n}`);
  assert.equal(mp4Whole(Buffer.concat([whole, Buffer.from('not a box at all')])), true);
  assert.equal(mp4Whole(Buffer.concat([whole, Buffer.alloc(3)])), true);
  // The other layout: the index first, then media that runs to the end of the file (size 0).
  const box = (type, body) => { const b = Buffer.alloc(8 + body.length); b.writeUInt32BE(b.length, 0); b.write(type, 4, 'latin1'); body.copy(b, 8); return b; };
  const open = (type, body) => { const b = box(type, body); b.writeUInt32BE(0, 0); return b; };
  const fast = Buffer.concat([box('ftyp', Buffer.from('isom0000isom')), box('moov', Buffer.alloc(40)), open('mdat', Buffer.alloc(64))]);
  assert.equal(mp4Whole(fast), true);
  const sized = Buffer.concat([box('ftyp', Buffer.from('isom0000isom')), box('moov', Buffer.alloc(40)), box('mdat', Buffer.alloc(64))]);
  assert.equal(mp4Whole(sized), true);
  assert.equal(mp4Whole(sized.subarray(0, sized.length - 10)), false, 'the media says it is longer than the file');
  assert.equal(mp4Whole(Buffer.concat([box('ftyp', Buffer.from('isom0000isom')), box('mdat', Buffer.alloc(64))])), false, 'no index at all');
  assert.equal(mp4Whole(Buffer.concat([box('ftyp', Buffer.from('isom0000isom')), box('moof', Buffer.alloc(16)), box('mdat', Buffer.alloc(64))])), true, 'a fragmented one has its index in pieces');
  assert.equal(isMp4(Buffer.from('RIFF0000WEBPVP8 ')), false, 'another kind of file is not judged as an MP4');
});

test('404 on retrieve: expired, not retryable', async () => {
  const { fake, store, q, enqueue } = await setup();
  const a = enqueue('minimax-h3-max-turbo-image-to-video', 'gone [expire]');
  await waitFor(() => store.getJob(a.id).status === 'failed');
  assert.equal(store.getJob(a.id).error_code, 'expired');
  assert.equal(q.retry(a.id).error, 'not_retryable');
  await q.stop(); await fake.close();
});

test('restart while processing: the next process resumes polling the same queue_id', async () => {
  const { fake, store, q, enqueue, cfg } = await setup({ fakeOpts: { processingPolls: 1000 } });
  const a = enqueue('minimax-h3-max-turbo-image-to-video', 'a long one');
  await waitFor(() => store.getJob(a.id).remote_id);
  await q.stop();
  const remote = store.getJob(a.id).remote_id;
  assert.equal(store.getJob(a.id).status, 'running');
  fake.state.jobs.get(remote).polls = 5000; // finished while we were down

  const provider = createProvider({ baseUrl: cfg.veniceUrl, getKey: () => GOOD_KEY });
  const q2 = new Queues({ store, handlers: { video: videoHandler({ store, provider, cfg }) } });
  q2.recover();
  q2.start();
  await waitFor(() => store.getJob(a.id).status === 'done', { timeout: 5000 });
  assert.equal(fake.state.requests.filter((r) => r.path === '/video/queue').length, 1);
  await q2.stop(); await fake.close();
});

test('key test endpoint', async () => {
  const fake = await startFakeVenice();
  const v = createProvider({ baseUrl: fake.url, getKey: () => null });
  assert.deepEqual(await v.testKey(GOOD_KEY), { ok: true });
  assert.deepEqual(await v.testKey('nope'), { ok: false, code: 'key_invalid' });
  await fake.close();
});
