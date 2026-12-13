#!/usr/bin/env node
// Fake mflux-generate-z-image-turbo. Prints tqdm-style progress on stderr with \r redraws,
// exactly like the real one (design §1), then writes a PNG to --output.
// Env: FAKE_MFLUX_STEP_MS, FAKE_MFLUX_LOAD_MS, FAKE_MFLUX_CRASH_AT=<step>, FAKE_MFLUX_LOG=<file>,
//      FAKE_OLLAMA_URL (records what was loaded in Ollama when it started),
//      FAKE_MFLUX_IGNORE_TERM=1 (keeps running after SIGTERM; only SIGKILL stops it).
// With no arguments (e.g. picked up by `node --test`) it does nothing.
import fs from 'node:fs';
import { solidPng } from './png.mjs';

const argv = process.argv.slice(2);
if (argv.length) {
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const steps = Number(arg('--steps') || 9);
  const width = Number(arg('--width') || 64);
  const height = Number(arg('--height') || 64);
  const output = arg('--output');
  const stepMs = Number(process.env.FAKE_MFLUX_STEP_MS || 20);
  const loadMs = Number(process.env.FAKE_MFLUX_LOAD_MS || 10);
  const crashAt = Number(process.env.FAKE_MFLUX_CRASH_AT || 0);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  let loadedAtStart = null;
  if (process.env.FAKE_OLLAMA_URL) {
    loadedAtStart = (await (await fetch(process.env.FAKE_OLLAMA_URL + '/api/ps')).json()).models.map((m) => m.name);
  }
  if (process.env.FAKE_MFLUX_LOG) {
    fs.appendFileSync(process.env.FAKE_MFLUX_LOG, JSON.stringify({ argv, hf_offline: process.env.HF_HUB_OFFLINE, loadedAtStart, pid: process.pid }) + '\n');
  }
  process.on('SIGTERM', () => {
    if (process.env.FAKE_MFLUX_LOG) fs.appendFileSync(process.env.FAKE_MFLUX_LOG, JSON.stringify({ event: 'sigterm', pid: process.pid }) + '\n');
    if (process.env.FAKE_MFLUX_IGNORE_TERM === '1') return;
    process.stderr.write('\nterminated\n');
    process.exit(143);
  });

  await sleep(loadMs);
  const bar = (i) => {
    const pct = Math.round((i / steps) * 100);
    const fill = '█'.repeat(Math.floor((i / steps) * 10)).padEnd(10, ' ');
    const el = Math.round((i * stepMs) / 1000);
    const rem = Math.round(((steps - i) * stepMs) / 1000);
    const mmss = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    return `\r${String(pct).padStart(3)}%|${fill}| ${i}/${steps} [${mmss(el)}<${i ? mmss(rem) : '?'}, ${(stepMs / 1000).toFixed(2)}s/it]`;
  };
  process.stderr.write(bar(0));
  for (let i = 1; i <= steps; i++) {
    await sleep(stepMs);
    if (crashAt && i === crashAt) { process.stderr.write('\nKilled: 9\n'); process.exit(137); }
    process.stderr.write(bar(i));
  }
  process.stderr.write('\n');
  if (output) {
    fs.writeFileSync(output, solidPng(width, height));
    process.stderr.write(`INFO: Image saved successfully at: ${output}\n`);
  }
}
