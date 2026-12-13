import crypto from 'node:crypto';

// Short ids that sort by creation order: a strictly increasing ms counter + 8 random hex.
let lastT = 0;
export function newId() {
  const t = Math.max(Date.now(), lastT + 1);
  lastT = t;
  return t.toString(36).padStart(9, '0') + crypto.randomBytes(4).toString('hex');
}

export const now = () => Date.now();
export const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason);
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(signal.reason); }, { once: true });
});

export class HttpError extends Error {
  constructor(status, code, message, extra) {
    super(message || code);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function monthStart(t = Date.now()) {
  const d = new Date(t);
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

export function yyyymm(t = Date.now()) {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
