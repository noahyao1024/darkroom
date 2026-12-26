import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function tmpDir(prefix = 'darkroom-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// How long a wait takes says more about how busy the machine is than about the code. A wait only ends
// early when what it waits for has happened, so giving every one at least this long costs a passing
// run nothing and only makes a failing one slower to say so. With every test file running at once,
// 5 to 8 s was not always enough for two pictures from the fake mflux.
const AT_LEAST = 30_000;

export async function waitFor(fn, { timeout = 5000, interval = 10, message = 'condition' } = {}) {
  const end = Date.now() + Math.max(timeout, AT_LEAST);
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${message}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

export const delay = (ms) => new Promise((r) => setTimeout(r, ms));
