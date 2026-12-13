import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function tmpDir(prefix = 'darkroom-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export async function waitFor(fn, { timeout = 5000, interval = 10, message = 'condition' } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${message}`);
    await new Promise((r) => setTimeout(r, interval));
  }
}

export const delay = (ms) => new Promise((r) => setTimeout(r, ms));
