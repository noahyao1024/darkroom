import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boot } from './server-helpers.mjs';
import { startServer } from '../server/server.mjs';
import { waitFor } from './helpers.mjs';
import { GOOD_KEY } from './fakes/venice.mjs';

const OPENING = '写一段故事开场：雨夜咖啡馆，两个陌生人相遇。';

test('chat → draw → animate → library chain, with deletes', async () => {
  const t = await boot();
  const { api } = t;
  try {
    // chat
    const chat = (await api('POST', '/api/chats', { preset: 'novel' })).json.chat;
    const sent = await api('POST', `/api/chats/${chat.id}/messages`, { content: OPENING });
    assert.equal(sent.status, 200);
    const [userMsg, reply] = sent.json.messages;
    assert.equal(userMsg.role, 'user');
    assert.equal(reply.status, 'queued');
    assert.equal(sent.json.chat.title, OPENING.slice(0, 16), 'title = first 16 characters');
    await waitFor(async () => (await api('GET', `/api/chats/${chat.id}`)).json.messages[1].status === 'done');
    assert.equal((await api('POST', `/api/chats/${chat.id}/messages`, { content: '' })).status, 400);

    // regenerate
    const re = await api('POST', `/api/chats/${chat.id}/messages`, { regenerate: reply.id });
    assert.equal(re.status, 200);
    await waitFor(async () => (await api('GET', `/api/chats/${chat.id}`)).json.messages[1].status === 'done');

    // image from that message
    const img = await api('POST', '/api/images', { prompt: 'a cafe window on a rainy night, neon reflections, 35mm film', width: 512, height: 768, steps: 4, count: 2, source_message_id: reply.id });
    assert.equal(img.status, 200);
    assert.equal(img.json.jobs.length, 2);
    assert.notEqual(img.json.jobs[0].params.seed, img.json.jobs[1].params.seed, 'different seeds');
    assert.equal(img.json.jobs[0].params.est_ms, Math.round((60000 * 4) / 9 + 15000), 'draft size at 4 steps');
    await waitFor(async () => (await api('GET', '/api/jobs')).json.active.length === 0, { timeout: 8000 });
    const lib = (await api('GET', '/api/assets')).json;
    assert.equal(lib.counts.image, 2);
    const image = lib.items[0];
    assert.equal(image.kind, 'image');
    assert.ok(!('file' in image), 'no file paths in responses');

    // media with Range, no-store
    const full = await fetch(t.url + image.url);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('cache-control'), 'no-store');
    const part = await fetch(t.url + image.url, { headers: { Range: 'bytes=0-7' } });
    assert.equal(part.status, 206);
    assert.equal(Buffer.from(await part.arrayBuffer()).toString('latin1', 1, 4), 'PNG');
    assert.equal((await fetch(t.url + image.thumb)).headers.get('content-type'), 'image/jpeg');

    // video from the image (needs a key; save it from this Mac)
    assert.equal((await api('POST', '/api/videos', { asset_id: image.id, prompt: 'rain streaks down the glass', model: 'minimax-h3-max-turbo-image-to-video', duration: '5s', resolution: '768P' })).json.error, 'no_key');
    assert.equal((await api('PUT', '/api/settings/venice-key', { key: GOOD_KEY })).json.venice_key.tail, 'k3Qa');
    const models = (await api('GET', '/api/video/models')).json;
    assert.equal(models.defaults.i2v, 'minimax-h3-max-turbo-image-to-video');
    const v = await api('POST', '/api/videos', { asset_id: image.id, prompt: 'rain streaks down the glass, the camera pushes in', model: 'minimax-h3-max-turbo-image-to-video', duration: '5s', resolution: '768P' });
    assert.equal(v.status, 200, v.text);
    assert.equal(v.json.job.quote_usd, 0.24);
    assert.ok(!('model_snapshot' in v.json.job.params));
    await waitFor(async () => (await api('GET', `/api/jobs`)).json.active.length === 0, { timeout: 5000 });
    const video = (await api('GET', '/api/assets?kind=video')).json.items[0];
    assert.equal(video.parent_asset_id, image.id);
    assert.equal((await api('GET', '/api/state')).json.cloud.spent_month, 0.24);

    // source chain: text → image → video
    const detail = (await api('GET', `/api/assets/${video.id}`)).json;
    assert.deepEqual(detail.chain.map((c) => c.level), ['text', 'image', 'video']);
    assert.equal(detail.chain[0].chat_title, OPENING.slice(0, 16));
    assert.equal(detail.chain[0].index, 1);

    // deleting the image keeps the video; its chain says the image is gone
    assert.equal((await api('DELETE', `/api/assets/${image.id}`)).status, 200);
    const after = (await api('GET', `/api/assets/${video.id}`)).json;
    assert.deepEqual(after.chain.map((c) => [c.level, !!c.deleted]), [['image', true], ['video', false]]);
    assert.equal((await fetch(t.url + image.url)).status, 404);

    // favourite filter
    await api('PATCH', `/api/assets/${video.id}`, { favorite: true });
    assert.equal((await api('GET', '/api/assets?favorite=1')).json.items.length, 1);
  } finally {
    await t.close();
  }
});

test('guard blocks image and video prompts and drafts; no override', async () => {
  const t = await boot();
  try {
    const r = await t.api('POST', '/api/images', { prompt: 'a teen by the window', width: 512, height: 768, steps: 9, count: 1 });
    assert.equal(r.status, 422);
    assert.equal(r.json.error, 'guard');
    assert.match(r.json.message, /这里不生成任何包含未成年人的图片或视频/);
    assert.equal(r.json.term, 'teen');
    const r2 = await t.api('POST', '/api/drafts', { kind: 'image', text: '一个高中生' });
    assert.equal(r2.status, 422);
    await t.api('PUT', '/api/settings/venice-key', { key: GOOD_KEY });
    const r3 = await t.api('POST', '/api/videos', { prompt: 'kids running', model: 'minimax-h3-max-turbo-text-to-video', duration: '5s', resolution: '768P' });
    assert.equal(r3.status, 422);
    assert.equal((await t.api('GET', '/api/jobs')).json.active.length, 0);
  } finally {
    await t.close();
  }
});

test('video: validation against the model, budget confirmation', async () => {
  const t = await boot();
  const { api } = t;
  try {
    await api('PUT', '/api/settings/venice-key', { key: GOOD_KEY });
    const bad = await api('POST', '/api/videos', { prompt: 'a slow pan', model: 'kling-censored-image-to-video', duration: '5s' });
    assert.equal(bad.json.error, 'bad_model', 'models outside the filtered catalog are refused');
    const noFrame = await api('POST', '/api/videos', { prompt: 'a slow pan', model: 'minimax-h3-max-turbo-image-to-video', duration: '5s', resolution: '768P' });
    assert.equal(noFrame.json.error, 'frame_required');
    const badDur = await api('POST', '/api/videos', { prompt: 'a slow pan', model: 'minimax-h3-max-turbo-text-to-video', duration: '7s', resolution: '768P' });
    assert.equal(badDur.json.error, 'bad_duration');

    await api('PUT', '/api/settings', { budget_usd: 0.3 });
    const first = await api('POST', '/api/videos', { prompt: 'a slow pan across a misty valley', model: 'minimax-h3-max-turbo-text-to-video', duration: '5s', resolution: '768P' });
    assert.equal(first.status, 200);
    await waitFor(async () => (await api('GET', '/api/jobs')).json.active.length === 0, { timeout: 5000 });
    const over = await api('POST', '/api/videos', { prompt: 'a slow pan across a misty valley', model: 'minimax-h3-max-turbo-text-to-video', duration: '5s', resolution: '768P' });
    assert.equal(over.status, 409);
    assert.equal(over.json.error, 'over_budget');
    assert.match(over.json.message, /本月会超出预算（\$0\.30）/);
    const ok = await api('POST', '/api/videos', { prompt: 'a slow pan across a misty valley', model: 'minimax-h3-max-turbo-text-to-video', duration: '5s', resolution: '768P', over_budget_ok: true });
    assert.equal(ok.status, 200);
    const sent = t.fv.state.requests.filter((r) => r.path === '/video/queue');
    assert.equal(sent.at(-1).body.aspect_ratio, '9:16');

    const quote = await api('POST', '/api/video/quote', { model: 'minimax-h3-max-turbo-image-to-video', duration: '10s', resolution: '1080P' });
    assert.equal(quote.json.quote, 0.96);
  } finally {
    await t.close();
  }
});

test('SSE: snapshot on connect, then job and token events', async () => {
  const t = await boot({ ollama: { reply: '风铃响了一声。', delayMs: 5 } });
  try {
    const ctrl = new AbortController();
    const res = await fetch(t.url + '/api/events', { signal: ctrl.signal });
    assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    const reader = res.body.getReader();
    let buf = '';
    const events = [];
    const pump = (async () => {
      const dec = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read().catch(() => ({ done: true }));
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const type = /^event: (.+)$/m.exec(block)?.[1];
          const data = /^data: (.+)$/m.exec(block)?.[1];
          if (type) events.push({ type, data: JSON.parse(data) });
        }
      }
    })();
    await waitFor(() => events.length >= 1);
    assert.equal(events[0].type, 'snapshot');
    assert.ok(events[0].data.state && Array.isArray(events[0].data.jobs));
    const chat = (await t.api('POST', '/api/chats', {})).json.chat;
    await t.api('POST', `/api/chats/${chat.id}/messages`, { content: '继续' });
    await waitFor(() => events.some((e) => e.type === 'job' && e.data.status === 'done'), { timeout: 5000 });
    assert.equal(events.filter((e) => e.type === 'token').map((e) => e.data.delta).join(''), '风铃响了一声。');
    ctrl.abort();
    await pump;
  } finally {
    await t.close();
  }
});

test('SSE: a `ping` event when nothing else happens, so the page can tell a dead stream from a quiet one', async () => {
  const t = await boot({ env: { DARKROOM_PING_MS: '30' } });
  try {
    const ctrl = new AbortController();
    const res = await fetch(t.url + '/api/events', { signal: ctrl.signal });
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let text = '';
    const before = Date.now();
    while ((text.match(/^event: ping$/gm) || []).length < 2) {
      const { value, done } = await reader.read();
      assert.ok(!done, 'the stream stays open');
      text += dec.decode(value, { stream: true });
    }
    // A named event with data: EventSource hands the page nothing for a comment line.
    const ping = /^event: ping\ndata: (.+)$/m.exec(text);
    const { now } = JSON.parse(ping[1]);
    assert.ok(now >= before && now <= Date.now(), 'with the server\'s clock');
    assert.ok(!/^: ping/m.test(text));
    ctrl.abort();
  } finally {
    await t.close();
  }
});

test('restart: a running image and a queued reply both finish after the server restarts', async () => {
  const t = await boot();
  const home = t.app.cfg.dataDir;
  const media = t.app.cfg.mediaDir;
  process.env.FAKE_MFLUX_STEP_MS = '150';
  const chat = (await t.api('POST', '/api/chats', {})).json.chat;
  const img = (await t.api('POST', '/api/images', { prompt: 'still life, apples on a table', width: 512, height: 768, steps: 9, count: 1 })).json.jobs[0];
  await waitFor(async () => (await t.api('GET', '/api/jobs')).json.active[0]?.progress?.phase === 'generating', { timeout: 5000 });
  const sent = (await t.api('POST', `/api/chats/${chat.id}/messages`, { content: '开场' })).json;
  await t.s.close(); // graceful stop: mflux is terminated, the jobs stay in the database
  process.env.FAKE_MFLUX_STEP_MS = '10';
  const s2 = await startServer({
    DARKROOM_PORT: '0', DARKROOM_HOME: home, DARKROOM_MEDIA: media, OLLAMA_URL: t.fo.url, VENICE_URL: t.fv.url, OPENUNCENSORED_URL: t.fou.url,
    MFLUX_BIN: t.app.cfg.mfluxBin, DARKROOM_UNLOAD_WAIT_MS: '1000',
  });
  try {
    const get = async (p) => (await fetch(s2.url + p)).json();
    await waitFor(async () => (await get('/api/jobs')).active.length === 0, { timeout: 8000 });
    const recent = (await get('/api/jobs')).recent;
    assert.equal(recent.find((j) => j.id === img.id).status, 'done');
    assert.equal(recent.find((j) => j.id === sent.job.id).status, 'done');
    const order = recent.filter((j) => [img.id, sent.job.id].includes(j.id)).sort((a, b) => a.started_at - b.started_at).map((j) => j.kind);
    assert.deepEqual(order, ['chat', 'image'], 'after a restart the waiting reply goes before the interrupted image');
  } finally {
    await s2.close(); await t.fo.close(); await t.fv.close(); await t.fou.close();
  }
});
