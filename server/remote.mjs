// Remote model mode (design §14.3): text and pictures come from an OpenAI-compatible gateway
// (for example one that relays to the darkroom worker on the model machine).

const NOT_ON_ANY_NODE = /not available on any connected node/i;

/** The job error for a gateway answer that is not 2xx, or null to fall back to the caller's own. */
export function remoteErrorCode(status, text = '') {
  if (status === 404 && NOT_ON_ANY_NODE.test(text)) return 'worker_offline';
  if (status === 429 || status === 503) return 'remote_busy';
  if (status === 401 || status === 403) return 'remote_auth';
  return null;
}

const parse = (s) => { try { return JSON.parse(s); } catch { return s; } };

/** Server-sent events from a fetch body: yields { event, data }, data JSON-parsed when it is JSON. */
export async function* sseEvents(body) {
  const decoder = new TextDecoder();
  let buf = '';
  let from = 0; // a finished picture is one long data line: do not rescan it for every chunk
  let event = 'message';
  let data = [];
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n', from)) >= 0) {
      let line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      from = 0;
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line === '') {
        if (data.length) yield { event, data: parse(data.join('\n')) };
        event = 'message';
        data = [];
        continue;
      }
      if (line.startsWith(':')) continue;
      const i = line.indexOf(':');
      const field = i < 0 ? line : line.slice(0, i);
      const value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '');
      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
    }
    from = buf.length;
  }
}
