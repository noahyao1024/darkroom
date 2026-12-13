import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLimiter } from '../server/limiter.mjs';

const MIN = 60_000;
const OWN = { remote: false }; // per-IP tests stay clear of the site-wide count

function clocked() {
  let t = 1_000_000;
  const lim = createLimiter({ now: () => t });
  return { lim, advance: (ms) => { t += ms; } };
}

test('per IP: 5 failures lock 1 minute, each later lock doubles, capped at 1 hour', () => {
  const { lim, advance } = clocked();
  const ip = '203.0.113.9';
  const lockFor = () => {
    for (let i = 0; i < 4; i++) assert.equal(lim.fail(ip, OWN), null, `failure ${i + 1} does not lock`);
    return lim.fail(ip, OWN).retry_after;
  };
  assert.equal(lockFor(), 60);
  assert.equal(lim.blocked(ip, OWN).scope, 'ip');
  advance(MIN - 1000);
  assert.ok(lim.blocked(ip, OWN), 'still locked just before the minute is up');
  advance(1000);
  assert.equal(lim.blocked(ip, OWN), null);

  const seen = [];
  for (let i = 0; i < 8; i++) {
    seen.push(lockFor());
    advance(seen.at(-1) * 1000);
  }
  assert.deepEqual(seen, [120, 240, 480, 960, 1920, 3600, 3600, 3600]);
  assert.equal(lim.blocked('198.51.100.1', OWN), null, 'other addresses are not affected');
});

test('per IP: a success clears the count and the doubling', () => {
  const { lim, advance } = clocked();
  const ip = '203.0.113.10';
  for (let i = 0; i < 5; i++) lim.fail(ip, OWN);
  advance(MIN);
  lim.succeed(ip);
  for (let i = 0; i < 4; i++) assert.equal(lim.fail(ip, OWN), null);
  assert.equal(lim.fail(ip, OWN).retry_after, 60, 'back to one minute');
});

test('site-wide: 20 remote failures in 10 minutes freeze remote checks for 15 minutes; local is not affected', () => {
  const { lim, advance } = clocked();
  for (let i = 0; i < 19; i++) lim.fail(`203.0.113.${i}`);
  assert.equal(lim.frozen(), false);
  assert.equal(lim.blocked('198.51.100.7'), null);
  lim.fail('203.0.113.200');
  assert.equal(lim.frozen(), true);
  const b = lim.blocked('198.51.100.7');
  assert.equal(b.scope, 'site');
  assert.equal(b.retry_after, 15 * 60);
  assert.equal(lim.blocked('127.0.0.1', { remote: false }), null, 'this machine still gets in');
  advance(15 * MIN);
  assert.equal(lim.frozen(), false);
});

test('site-wide: failures older than 10 minutes drop out of the count; local failures never count', () => {
  const { lim, advance } = clocked();
  for (let i = 0; i < 15; i++) lim.fail(`203.0.113.${i}`);
  advance(10 * MIN);
  for (let i = 0; i < 19; i++) lim.fail(`198.51.100.${i}`);
  assert.equal(lim.frozen(), false);
  for (let i = 0; i < 30; i++) lim.fail('127.0.0.1', { remote: false });
  assert.equal(lim.frozen(), false);
});
