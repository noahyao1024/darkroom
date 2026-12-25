// What a video provider throws: a stable `code` (listed in provider.mjs) plus whatever goes with it.
export class ProviderError extends Error {
  constructor(code, extra = {}) {
    super(code);
    this.code = code;
    Object.assign(this, extra);
  }
}
