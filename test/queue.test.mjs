import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openDb } from '../server/db.mjs';
import { Queues, pickLocal, JobError } from '../server/queue.mjs';
import { tmpDir, waitFor, delay } from './helpers.mjs';

function setup(handlers) {
  const store = openDb(path.join(tmpDir(), 'q.db'));
  const order = [];
  const q = new Queues({ store, handlers });
  return { store, q, order };
}

// A handler that records when it starts and finishes when released or aborted.
function gate(order, name) {
  const releases = new Map();
  return {
    releases,
    handler: {
      run: (ctx) => new Promise((resolve, reject) => {
        order.push(`${name}:${ctx.job.params.tag}`);
        releases.set(ctx.job.params.tag, resolve);
        ctx.signal.addEventListener('abort', () => reject(new Error('aborted')));
      }),
    },
  };
}

test('pickLocal: earliest text job beats earlier images', () => {
  const jobs = [
    { id: 'a', kind: 'image', created_at: 1 },
    { id: 'b', kind: 'image', created_at: 2 },
    { id: 'c', kind: 'chat', created_at: 3 },
    { id: 'd', kind: 'draft', created_at: 4 },
  ];
  assert.equal(pickLocal(jobs).id, 'c');
  assert.equal(pickLocal(jobs.filter((j) => j.kind === 'image')).id, 'a');
  assert.equal(pickLocal([]), null);
});

test('local lane runs one job at a time, text before queued images, no preemption', async () => {
  const order = [];
  const img = gate(order, 'image');
  const chat = gate(order, 'chat');
  const { q } = setup({ image: img.handler, chat: chat.handler });
  q.start();
  q.enqueue({ lane: 'local', kind: 'image', params: { tag: 1 } });
  q.enqueue({ lane: 'local', kind: 'image', params: { tag: 2 } });
  await waitFor(() => order.length === 1);
  q.enqueue({ lane: 'local', kind: 'chat', params: { tag: 'c' } });
  await delay(30);
  assert.deepEqual(order, ['image:1'], 'the running image is not preempted');
  img.releases.get(1)();
  await waitFor(() => order.length === 2);
  assert.deepEqual(order, ['image:1', 'chat:c'], 'the reply jumps the queued image');
  chat.releases.get('c')();
  await waitFor(() => order.length === 3);
  assert.equal(order[2], 'image:2');
  img.releases.get(2)();
  await q.stop();
});

test('cloud lane runs two at a time', async () => {
  const order = [];
  const v = gate(order, 'video');
  const { q } = setup({ video: v.handler });
  q.start();
  for (const tag of [1, 2, 3]) q.enqueue({ lane: 'cloud', kind: 'video', params: { tag } });
  await waitFor(() => order.length === 2);
  await delay(20);
  assert.equal(order.length, 2);
  v.releases.get(1)();
  await waitFor(() => order.length === 3);
  v.releases.get(2)(); v.releases.get(3)();
  await q.stop();
});

test('cancel: queued job, running local job; running cloud job refuses', async () => {
  const order = [];
  const img = gate(order, 'image');
  const vid = gate(order, 'video');
  const { q, store } = setup({ image: img.handler, video: vid.handler });
  q.start();
  const a = q.enqueue({ lane: 'local', kind: 'image', params: { tag: 1 } });
  const b = q.enqueue({ lane: 'local', kind: 'image', params: { tag: 2 } });
  const v = q.enqueue({ lane: 'cloud', kind: 'video', params: { tag: 'v' } });
  await waitFor(() => order.length === 2);
  assert.equal(q.cancel(b.id).job.status, 'cancelled');
  q.cancel(a.id);
  await waitFor(() => store.getJob(a.id).status === 'cancelled');
  assert.equal(q.cancel(v.id).error, 'paid');
  await delay(20);
  assert.ok(!order.includes('image:2'), 'cancelled queued job never starts');
  vid.releases.get('v')();
  await waitFor(() => store.getJob(v.id).status === 'done');
  await q.stop();
});

test('failure records the error code; retry re-runs in place', async () => {
  let calls = 0;
  const { q, store } = setup({
    image: { run: async () => { calls++; if (calls === 1) throw new JobError('image_crashed'); return {}; } },
  });
  q.start();
  const j = q.enqueue({ lane: 'local', kind: 'image', params: {} });
  await waitFor(() => store.getJob(j.id).status === 'failed');
  assert.equal(store.getJob(j.id).error_code, 'image_crashed');
  q.retry(j.id);
  await waitFor(() => store.getJob(j.id).status === 'done');
  assert.equal(calls, 2);
  await q.stop();
});

test('restart: queued and running local jobs run again, paid cloud jobs resume, unsure submits fail', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'q.db');
  let store = openDb(file);
  const local = store.createJob({ lane: 'local', kind: 'image', params: { tag: 'l' } });
  store.updateJob(local.id, { status: 'running', started_at: 1, progress: { step: 3, total: 9, pid: 999999 } });
  const queued = store.createJob({ lane: 'local', kind: 'chat', params: { tag: 'q' } });
  const paid = store.createJob({ lane: 'cloud', kind: 'video', params: { tag: 'p' } });
  store.updateJob(paid.id, { status: 'running', remote_id: 'Q-1', started_at: 1, progress: { phase: 'processing' } });
  const unsure = store.createJob({ lane: 'cloud', kind: 'video', params: { tag: 'u' } });
  store.updateJob(unsure.id, { status: 'running', started_at: 1, progress: { phase: 'submitting' } });
  store.close();

  store = openDb(file);
  const seen = [];
  const recovered = [];
  const q = new Queues({
    store,
    handlers: {
      image: { run: async (ctx) => { seen.push(ctx.job.params.tag); }, recover: (job) => recovered.push(job.id) },
      chat: { run: async (ctx) => { seen.push(ctx.job.params.tag); } },
      video: { run: async (ctx) => { seen.push(`${ctx.job.params.tag}:${ctx.job.remote_id}`); } },
    },
  });
  q.recover();
  assert.deepEqual(recovered, [local.id], 'image recover hook ran (kills an orphaned mflux)');
  assert.equal(store.getJob(unsure.id).status, 'failed');
  assert.equal(store.getJob(unsure.id).error_code, 'submit_unknown');
  q.start();
  await waitFor(() => seen.length === 3);
  assert.deepEqual([...seen].sort(), ['l', 'p:Q-1', 'q']);
  assert.ok(seen.includes('p:Q-1'), 'paid job resumes with its queue_id');
  assert.equal(seen.indexOf('q') < seen.indexOf('l'), true, 'text still goes first after restart');
  await q.stop();
});

test('shutdown leaves running jobs for the next process', async () => {
  const order = [];
  const img = gate(order, 'image');
  const { q, store } = setup({ image: img.handler });
  q.start();
  const j = q.enqueue({ lane: 'local', kind: 'image', params: { tag: 1 } });
  await waitFor(() => order.length === 1);
  await q.stop();
  assert.equal(store.getJob(j.id).status, 'running');
});
