// Remote model mode (design §14.3): text and pictures from an OpenAI-compatible gateway.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { boot } from './server-helpers.mjs';
import { waitFor } from './helpers.mjs';
import { startFakeGateway, GATEWAY_TOKEN } from './fakes/gateway.mjs';

const envFor = (url, extra = {}) => ({
  OPENAI_BASE_URL: `${url}/v1`, LLM_API_KEY: GATEWAY_TOKEN, DARKROOM_IMAGE_API_URL: `${url}/v1`,
  MFLUX_BIN: '/nonexistent/mflux-generate-z-image-turbo', // proves no picture is made here
  DARKROOM_REMOTE_POLL_MS: '50', ...extra,
});
const PROMPT = 'a lighthouse on a cliff at dusk, 35mm film';

async function closedPort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return `http://127.0.0.1:${port}`;
}

async function picture(t, body = {}) {
  const r = await t.api('POST', '/api/images', { prompt: PROMPT, width: 512, height: 768, steps: 4, ...body });
  assert.equal(r.status, 200, r.text);
  return r.json.jobs[0].id;
}
const job = (t, id) => t.app.store.getJob(id);
const settled = (t, id, timeout = 5000) => waitFor(() => ['done', 'failed', 'cancelled'].includes(job(t, id).status) && job(t, id), { timeout, message: 'job to settle' });

test('remote picture: waits, then progress from the model machine; the file, thumbnail and asset land here', async () => {
  const gw = await startFakeGateway();
  const t = await boot({ env: envFor(gw.url) });
  try {
    gw.state.queueMs = 300;
    const id = await picture(t, { seed: 77 });
    await waitFor(() => job(t, id).progress.phase === 'remote_queued', { message: '排队中（模型机忙）' });
    assert.equal(job(t, id).progress.tail_ms, 5512, 'what comes after the last step, for the page to add');
    await waitFor(() => job(t, id).progress.phase === 'generating', { message: 'generating' });
    const j = await settled(t, id);
    assert.equal(j.status, 'done');
    assert.equal(t.app.store.recentImageTimings(`${512 * 768}:tail`).length, 1, 'and this picture\'s own, for the next one');

    const req = gw.state.requests.find((r) => r.url === '/v1/images/generations');
    assert.equal(req.auth, `Bearer ${GATEWAY_TOKEN}`);
    assert.match(req.accept, /text\/event-stream/);
    assert.deepEqual(req.body, { model: 'z-image-turbo', prompt: PROMPT, size: '512x768', n: 1, response_format: 'b64_json', stream: true, steps: 4, seed: 77 });

    const asset = t.app.store.getAsset(j.asset_id);
    assert.equal(asset.width, 512);
    assert.equal(asset.height, 768);
    assert.equal(asset.params.model, 'z-image-turbo');
    assert.equal(asset.params.elapsed_ms, 1234, 'the time the model machine took, not the queue');
    assert.ok(asset.file.startsWith(t.app.cfg.mediaDir) && fs.existsSync(asset.file));
    assert.ok(fs.existsSync(path.join(t.app.cfg.dataDir, 'thumbs', `${asset.id}.jpg`)));
    assert.equal(t.fo.state.calls.length, 0, 'nothing touched a local Ollama: no unloading here');
  } finally { await t.close(); await gw.close(); }
});

test('remote picture errors map to the page\'s codes', async () => {
  const gw = await startFakeGateway();
  const t = await boot({ env: envFor(gw.url) });
  try {
    const cases = [
      ['offline', 'worker_offline'], ['busy429', 'remote_busy'], ['busy503', 'remote_busy'], ['guard', 'guard'],
      ['unload_failed', 'unload_failed'], ['early_end', 'image_crashed'], ['drop', 'image_crashed'],
    ];
    for (const [mode, code] of cases) {
      gw.state.image = mode;
      const j = await settled(t, await picture(t));
      assert.equal(j.status, 'failed', mode);
      assert.equal(j.error_code, code, mode);
      if (code === 'guard') assert.match(j.progress.guard, /未成年人/);
      assert.equal(j.asset_id, null);
    }
    gw.state.image = 'ok';
    const j = await settled(t, await picture(t));
    assert.equal(j.status, 'done', 'and a retry after the model machine is back works');
  } finally { await t.close(); await gw.close(); }

  const t2 = await boot({ env: envFor(await closedPort()) });
  try {
    assert.equal((await settled(t2, await picture(t2))).error_code, 'gateway_down');
  } finally { await t2.close(); }

  const gw3 = await startFakeGateway();
  const t3 = await boot({ env: envFor(gw3.url, { DARKROOM_IMAGE_API_KEY: 'not-the-token' }) });
  try {
    assert.equal((await settled(t3, await picture(t3))).error_code, 'remote_auth');
  } finally { await t3.close(); await gw3.close(); }
});

test('cancelling a remote picture closes the connection to the gateway', async () => {
  const gw = await startFakeGateway();
  const t = await boot({ env: envFor(gw.url) });
  try {
    gw.state.stepMs = 300;
    const id = await picture(t, { steps: 9 });
    await waitFor(() => job(t, id).progress.phase === 'generating');
    const { output } = job(t, id).progress;
    assert.equal((await t.api('DELETE', `/api/jobs/${id}`)).status, 200);
    assert.equal((await settled(t, id)).status, 'cancelled');
    await waitFor(() => gw.state.aborted === 1, { message: 'the gateway to see the request go' });
    assert.ok(!fs.existsSync(output));
  } finally { await t.close(); await gw.close(); }
});

test('remote text: replies through the gateway; offline, busy and down get their own codes', async () => {
  const gw = await startFakeGateway();
  const t = await boot({ env: envFor(gw.url) });
  try {
    const chat = (await t.api('POST', '/api/chats', {})).json.chat;
    const send = async (content) => {
      const r = await t.api('POST', `/api/chats/${chat.id}/messages`, { content });
      return settled(t, r.json.job.id);
    };
    const ok = await send('写一段故事开场。');
    assert.equal(ok.status, 'done');
    assert.equal(t.app.store.getMessage(ok.message_id).content, '窗外还在下雨。');
    gw.state.text = 'offline';
    assert.equal((await send('继续。')).error_code, 'worker_offline');
    gw.state.text = 'busy';
    assert.equal((await send('继续。')).error_code, 'remote_busy');
  } finally { await t.close(); await gw.close(); }

  const t2 = await boot({ env: envFor(await closedPort()) });
  try {
    const chat = (await t2.api('POST', '/api/chats', {})).json.chat;
    const r = await t2.api('POST', `/api/chats/${chat.id}/messages`, { content: '你好。' });
    assert.equal((await settled(t2, r.json.job.id)).error_code, 'gateway_down');
    const models = await t2.api('GET', '/api/text/models');
    assert.equal(models.status, 502);
    assert.equal(models.json.error, 'gateway_down');
  } finally { await t2.close(); }
});

test('remote mode: the text model list leaves out the picture model; the pill shows the model machine online or offline', async () => {
  const gw = await startFakeGateway({ models: ['rocinante-x:12b', 'z-image-turbo', 'qwen3.5:9b'] });
  const t = await boot({ env: envFor(gw.url) });
  try {
    assert.deepEqual((await t.api('GET', '/api/text/models')).json.models, ['rocinante-x:12b', 'qwen3.5:9b']);
    const local = async () => (await t.api('GET', '/api/state')).json.local;
    await waitFor(async () => (await local()).text_online);
    assert.deepEqual(await local(), { ...(await local()), remote: true, gateway: 'up', text_online: true, image_online: true });
    gw.state.models = ['rocinante-x:12b'];
    await waitFor(async () => (await local()).image_online === false, { message: 'the picture model to drop out' });
    assert.equal((await local()).text_online, true);
    gw.state.models = [];
    await waitFor(async () => (await local()).text_online === false);
    await gw.close();
    await waitFor(async () => (await local()).gateway === 'down', { message: 'the gateway to be seen down' });
  } finally { await t.close(); await gw.close(); }
});

test('without DARKROOM_IMAGE_API_URL there is no remote state', async () => {
  const t = await boot();
  try {
    const { local } = (await t.api('GET', '/api/state')).json;
    assert.equal(local.remote, undefined);
    assert.equal(local.ollama, 'up');
  } finally { await t.close(); }
});
