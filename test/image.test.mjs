import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../server/db.mjs';
import { Queues } from '../server/queue.mjs';
import { Ollama, textHandlers } from '../server/text.mjs';
import { imageHandler, parseProgressLine, progressParser, estimateImageMs, estimateTailMs, mfluxArgs } from '../server/image.mjs';
import { loadConfig } from '../server/config.mjs';
import { startFakeOllama } from './fakes/ollama.mjs';
import { tmpDir, waitFor } from './helpers.mjs';

const FAKE_MFLUX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fakes/mflux.mjs');

test('parses the real mflux tqdm line and the saved line (design §1)', () => {
  assert.deepEqual(parseProgressLine(' 44%|████▍     | 4/9 [00:26<00:32,  6.45s/it]'),
    { step: 4, total: 9, elapsedSec: 26, remainingSec: 32 });
  assert.deepEqual(parseProgressLine('  0%|          | 0/9 [00:00<?, ?it/s]'),
    { step: 0, total: 9, elapsedSec: 0, remainingSec: null });
  assert.deepEqual(parseProgressLine('INFO: Image saved successfully at: /Users/x/Pictures/zimg/a.png'),
    { saved: '/Users/x/Pictures/zimg/a.png' });
  assert.equal(parseProgressLine('Loading model…'), null);
});

test('stream parser splits \\r redraws, including a redraw not yet followed by \\r', () => {
  const seen = [];
  const feed = progressParser((e) => seen.push(e.step ?? e.saved));
  feed('  0%|          | 0/9 [00:00<?, ?it/s]\r 11%|█         | 1/9 [00:0');
  feed('6<00:51,  6.40s/it]\r 22%|██▏       | 2/9 [00:12<00:45,  6.45s/it]');
  feed('\nINFO: Image saved successfully at: /tmp/a.png\n');
  assert.deepEqual(seen, [0, 1, 2, '/tmp/a.png']);
});

test('estimates: measured table first, then the mean of the last five runs', () => {
  assert.equal(estimateImageMs(null, 512, 768, 9), 75000);
  assert.equal(estimateImageMs(null, 832, 1216, 9), 180000);
  assert.equal(estimateImageMs(null, 832, 1216, 12), Math.round((165000 * 12) / 9 + 15000));
  const store = openDb(path.join(tmpDir(), 'e.db'));
  for (const ms of [170000, 178000, 175000, 1, 2, 3]) store.addImageTiming(`${832 * 1216}x9`, ms);
  assert.equal(estimateImageMs(store, 832, 1216, 9), Math.round((3 + 2 + 1 + 175000 + 178000) / 5));
});

test('the tail after the last step: a guess by size first, then the mean of the last five measured', () => {
  assert.equal(estimateTailMs(null, 832, 1216), 8048); // measured: 8.0 s
  assert.equal(estimateTailMs(null, 512, 768), 5512); // measured: 5.5 s
  const store = openDb(path.join(tmpDir(), 't.db'));
  for (const ms of [9000, 8200, 8000, 1, 2, 3]) store.addImageTiming(`${832 * 1216}:tail`, ms);
  assert.equal(estimateTailMs(store, 832, 1216), Math.round((3 + 2 + 1 + 8000 + 8200) / 5));
  assert.equal(estimateTailMs(store, 512, 768), 5512, 'another size has its own');
  assert.equal(estimateImageMs(store, 832, 1216, 9), 180000, 'and the tails are not mistaken for whole runs');
});

test('mflux arguments: an array (no shell), --no-exif, the design flags', () => {
  const a = mfluxArgs({ model: 'm', prompt: 'a lake; rm -rf ~', width: 512, height: 768, steps: 9, seed: 7, output: '/x.png' });
  assert.ok(a.includes('--no-exif'));
  assert.equal(a[a.indexOf('--prompt') + 1], 'a lake; rm -rf ~');
  assert.equal(a[a.indexOf('--base-model') + 1], 'z-image-turbo');
});

async function setup(env = {}) {
  const fake = await startFakeOllama({ reply: '好。', delayMs: 2 });
  const dir = tmpDir();
  const logFile = path.join(dir, 'mflux.log');
  Object.assign(process.env, { FAKE_MFLUX_LOG: logFile, FAKE_OLLAMA_URL: fake.url, FAKE_MFLUX_STEP_MS: '15', FAKE_MFLUX_CRASH_AT: '' }, env);
  const cfg = loadConfig({ DARKROOM_HOME: dir, DARKROOM_MEDIA: path.join(dir, 'media'), MFLUX_BIN: FAKE_MFLUX, OLLAMA_URL: fake.url,
    DARKROOM_UNLOAD_WAIT_MS: '2000', DARKROOM_KILL_GRACE_MS: '500' });
  const store = openDb(path.join(dir, 'd.db'));
  const ollama = new Ollama(fake.url);
  const assets = [];
  const q = new Queues({
    store,
    handlers: { image: imageHandler({ store, ollama, cfg, onAsset: (a) => assets.push(a) }), ...textHandlers({ store, ollama, settings: () => ({}), emitToken: () => {} }) },
  });
  q.start();
  const log = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  return { fake, store, q, cfg, assets, log, dir };
}

const imageParams = (o = {}) => ({ prompt: 'a mountain lake at dawn, still water, 35mm film', width: 64, height: 96, steps: 4, seed: 1, ...o });

test('image job: unloads Ollama first, reports steps, saves file, thumbnail and asset', async () => {
  const { fake, store, q, cfg, assets, log } = await setup();
  fake.state.loaded.add('rocinante-x:12b');
  const steps = [];
  const job = q.enqueue({ lane: 'local', kind: 'image', params: imageParams() });
  const origOnJob = q.onJob;
  q.onJob = (j) => { if (j.progress?.step !== undefined) steps.push(j.progress.step); origOnJob(j); };
  await waitFor(() => store.getJob(job.id).status === 'done', { timeout: 8000 });
  assert.deepEqual(fake.state.unloadRequests, ['rocinante-x:12b']);
  const run = log()[0];
  assert.deepEqual(run.loadedAtStart, [], 'nothing loaded in Ollama when mflux started');
  assert.equal(run.hf_offline, '1');
  assert.ok(run.argv.includes('--no-exif'));
  assert.ok(steps.includes(4));
  const asset = store.getAsset(store.getJob(job.id).asset_id);
  assert.equal(asset.kind, 'image');
  assert.equal(asset.width, 64);
  assert.equal(asset.prompt, imageParams().prompt);
  assert.ok(fs.existsSync(asset.file));
  assert.ok(asset.file.startsWith(cfg.mediaDir));
  assert.ok(fs.existsSync(path.join(cfg.dataDir, 'thumbs', `${asset.id}.jpg`)), 'thumbnail made with sips');
  assert.equal(assets.length, 1);
  assert.equal(store.recentImageTimings(`${64 * 96}x4`).length, 1);
  // The page adds the tail to mflux's own estimate; this run's goes into the next one's.
  assert.equal(store.getJob(job.id).progress.tail_ms, estimateTailMs(null, 64, 96));
  const [tail] = store.recentImageTimings(`${64 * 96}:tail`);
  assert.ok(tail >= 0 && tail < 5000, `measured from the last step to the finished picture: ${tail} ms`);
  await q.stop(); await fake.close();
});

test('a message sent during an image waits, then runs before the next queued image', async () => {
  const { fake, store, q, log } = await setup({ FAKE_MFLUX_STEP_MS: '40' });
  const chat = store.createChat();
  const i1 = q.enqueue({ lane: 'local', kind: 'image', params: imageParams({ seed: 1 }) });
  const i2 = q.enqueue({ lane: 'local', kind: 'image', params: imageParams({ seed: 2 }) });
  await waitFor(() => store.getJob(i1.id).progress.phase === 'generating');
  store.addMessage({ chat_id: chat.id, role: 'user', content: '继续' });
  const a = store.addMessage({ chat_id: chat.id, role: 'assistant', status: 'queued' });
  const c = q.enqueue({ lane: 'local', kind: 'chat', message_id: a.id, params: {} });
  assert.equal(store.getJob(c.id).status, 'queued');
  await waitFor(() => store.getJob(c.id).status === 'done', { timeout: 8000 });
  assert.equal(store.getJob(i1.id).status, 'done');
  assert.notEqual(store.getJob(i2.id).status, 'done');
  assert.ok(store.getJob(c.id).started_at >= store.getJob(i1.id).finished_at);
  await waitFor(() => store.getJob(i2.id).status === 'done', { timeout: 8000 });
  assert.ok(store.getJob(i2.id).started_at >= store.getJob(c.id).finished_at);
  assert.deepEqual(log()[1].loadedAtStart, [], 'the text model was unloaded again before image 2');
  await q.stop(); await fake.close();
});

test('cancel: SIGTERM, half-written file removed, job cancelled', async () => {
  const { fake, store, q, log } = await setup({ FAKE_MFLUX_STEP_MS: '200' });
  const job = q.enqueue({ lane: 'local', kind: 'image', params: imageParams({ steps: 9 }) });
  await waitFor(() => store.getJob(job.id).progress.phase === 'generating');
  const { output } = store.getJob(job.id).progress;
  fs.writeFileSync(output, 'partial');
  q.cancel(job.id);
  await waitFor(() => store.getJob(job.id).status === 'cancelled', { timeout: 3000 });
  assert.ok(!fs.existsSync(output));
  const pid = log()[0].pid;
  assert.throws(() => process.kill(pid, 0), 'mflux process is gone');
  assert.equal(store.getJob(job.id).asset_id, null);
  await q.stop(); await fake.close();
});

test('mflux dying mid-way fails the job with image_crashed and no auto retry', async () => {
  const { fake, store, q, log } = await setup({ FAKE_MFLUX_CRASH_AT: '2' });
  const job = q.enqueue({ lane: 'local', kind: 'image', params: imageParams() });
  await waitFor(() => store.getJob(job.id).status === 'failed', { timeout: 5000 });
  assert.equal(store.getJob(job.id).error_code, 'image_crashed');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(log().length, 1, 'not retried automatically');
  process.env.FAKE_MFLUX_CRASH_AT = '';
  q.retry(job.id);
  await waitFor(() => store.getJob(job.id).status === 'done', { timeout: 5000 });
  await q.stop(); await fake.close();
});
