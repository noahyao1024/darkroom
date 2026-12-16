// What the page says about the time a picture has left (design §3.1, §5.2): web/store.js, web/util.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { S, imageRemaining, statusInfo } from '../web/store.js';
import { leftText, spoken } from '../web/util.js';

// Two real pictures at 9 steps, through the worker on an M4 with 16 GB: when each step's event arrived
// (ms after the request) and mflux's own "time left" in it; `done` is when the picture was there.
const RUN = {
  est: 178000, tail: 8000, done: 176247,
  steps: [[29890, 150000], [47222, 125000], [64479, 105000], [81786, 87000], [99098, 69000], [116438, 52000], [133723, 34000], [150888, 17000], [168221, 0]],
};
const DRAFT = {
  est: 75000, tail: 5500, done: 75291,
  steps: [[18986, 62000], [25364, 48000], [31702, 40000], [38017, 32000], [44392, 25000], [50714, 19000], [57100, 12000], [63400, 6000], [69811, 0]],
};
const T0 = 1_797_000_000_000;
const job = (progress, extra = {}) => ({
  id: 'j1', lane: 'local', kind: 'image', status: 'running', started_at: T0,
  params: { width: 832, height: 1216, steps: 9, est_ms: RUN.est }, progress, ...extra,
});
const stepOf = (run, n, at = T0 + run.steps[n - 1][0]) => job({ phase: 'generating', step: n, total: 9, remaining_ms: run.steps[n - 1][1], est_ms: run.est, tail_ms: run.tail, at });
const atStep = (n, at) => stepOf(RUN, n, at);

test('two real runs: within 2 s of the truth all the way (4 s during the second step)', () => {
  for (const [name, run] of [['832×1216', RUN], ['512×768', DRAFT]]) {
    for (let ms = run.steps[0][0]; ms < run.done; ms += 500) {
      const n = run.steps.findLastIndex(([t]) => t <= ms) + 1;
      const off = imageRemaining(stepOf(run, n), T0 + ms) - (run.done - ms);
      // mflux's estimate has not settled yet at the second step: its slow first step still weighs on it.
      assert.ok(Math.abs(off) <= (n === 2 ? 4000 : 2000), `${name}, ${ms} ms, step ${n}: ${Math.round(off)} ms off`);
      if (n < 9) assert.ok(off > -1000, `${name}, step ${n}: does not promise the picture early`);
    }
    // What went wrong before: mflux's number alone is 0 at the last step, seconds before the picture.
    assert.equal(imageRemaining(stepOf(run, 9), T0 + run.steps[8][0]), run.tail);
  }
});

test('the first step: on time, the usual total stays; late, mflux\'s own number takes over', () => {
  // On time (the real run). The usual total was 1.8 s from the truth; mflux's 150 s + 8 s was 11.6 s long.
  assert.equal(imageRemaining(atStep(1), T0 + RUN.steps[0][0]), 148110);
  assert.equal(imageRemaining(atStep(1), T0 + RUN.steps[1][0] - 1), 130779, 'and counts on to the second step');
  // Twice as slow: by the usual total 129 s would be left; mflux says 300 s for the other eight steps.
  const late = job({ phase: 'generating', step: 1, total: 9, remaining_ms: 300000, est_ms: RUN.est, tail_ms: RUN.tail, at: T0 + 48600 });
  assert.equal(imageRemaining(late, T0 + 48600), 308000);
  assert.equal(imageRemaining(late, T0 + 58600), 298000);
});

test('a step that takes too long holds the number at what the steps after it need; it never runs down to 0', () => {
  const j = atStep(5); // 69 s for 4 steps, then 8 s
  const after = (ms) => imageRemaining(j, j.progress.at + ms);
  assert.equal(after(0), 77000);
  assert.equal(after(10000), 67000);
  assert.equal(after(17250), 59750, 'the step is due now');
  assert.equal(after(60000), 59750, 'late: three more steps and the tail, still');
  assert.equal(after(600000), 59750);
  assert.equal(leftText(after(600000)), '剩 1:00');
});

test('after the last step the tail counts down, and then it says 即将完成, not 0', () => {
  const j = atStep(9);
  const after = (ms) => imageRemaining(j, j.progress.at + ms);
  assert.equal(after(3000), 5000);
  assert.equal(leftText(after(3000)), '剩 0:05');
  assert.equal(leftText(after(3000), spoken), '剩 5 秒');
  assert.equal(after(8000), 0);
  assert.equal(after(30000), 0);
  assert.equal(leftText(after(30000)), '即将完成');
  assert.equal(leftText(after(30000), spoken), '即将完成');
  assert.equal(leftText(400), '即将完成', 'anything that would be written as 0');
  assert.equal(leftText(88000), '剩 1:28');
  assert.equal(leftText(88000, spoken), '剩 1 分 28 秒');
});

test('before the first step: the usual total from the start, held at what the other steps need', () => {
  const afterFirst = ((RUN.est - 15000 - RUN.tail) * 8) / 9 + RUN.tail;
  for (const progress of [
    { phase: 'unloading', est_ms: RUN.est, tail_ms: RUN.tail, at: T0 },
    { phase: 'loading', est_ms: RUN.est, tail_ms: RUN.tail, at: T0 + 300 },
    { phase: 'generating', step: 0, total: 9, remaining_ms: null, est_ms: RUN.est, tail_ms: RUN.tail, at: T0 + 11068 },
  ]) {
    const j = job(progress);
    assert.equal(imageRemaining(j, T0 + 12000), 166000, progress.phase);
    assert.equal(imageRemaining(j, T0 + 120000), afterFirst, `${progress.phase}: a slow start`);
  }
  // In the real run the first step arrived with 148 s to go by this count; the truth was 146 s.
  assert.equal(imageRemaining(job({ phase: 'generating', step: 0, total: 9, remaining_ms: null, est_ms: RUN.est, tail_ms: RUN.tail, at: T0 + 11068 }), T0 + 29890), 148110);
});

test('not started yet, here or on the model machine: the estimate, not counting down', () => {
  assert.equal(imageRemaining(job({}, { status: 'queued', started_at: null }), T0 + 60000), RUN.est);
  assert.equal(imageRemaining(job({ phase: 'remote_queued', est_ms: 170000, tail_ms: RUN.tail, at: T0 }), T0 + 60000), 170000);
});

test('a job from before tail_ms existed still counts, without the tail', () => {
  const j = job({ phase: 'generating', step: 5, total: 9, remaining_ms: 69000, at: T0 });
  assert.equal(imageRemaining(j, T0 + 9000), 60000);
  assert.equal(imageRemaining(j, T0 + 90000), 51750);
});

test('the status pill uses the same number, and 即将完成 once it has run out', () => {
  const now = Date.now();
  S.skew = 0;
  S.jobs = new Map([['j1', atStep(5, now)]]);
  assert.equal(statusInfo().text, '出图 5/9 · 剩 1:17');
  S.jobs = new Map([['j1', atStep(9, now - 60000)]]);
  assert.equal(statusInfo().text, '出图 9/9 · 即将完成');
  S.jobs = new Map();
});
