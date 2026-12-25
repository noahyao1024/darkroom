// secrets.json (0600): the video keys, one per provider, and the session signing key (design §7).
// Never logged, never returned: the API only ever exposes { set, tail }.
import fs from 'node:fs';
import path from 'node:path';

// Only an API key is ever looked up by name: not the session signing secret, which lives in the same file.
const isKeyName = (name) => typeof name === 'string' && /^[a-z0-9]+_key$/.test(name);

export function openSecrets(dataDir) {
  const file = path.join(dataDir, 'secrets.json');
  let data = {};
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { data = {}; }
  const save = () => {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  };
  return {
    get: () => data,
    update(patch) {
      data = { ...data, ...patch };
      for (const k of Object.keys(data)) if (data[k] === undefined || data[k] === null) delete data[k];
      save();
    },
    /** A video key by the name its provider keeps it under: `venice_key`, `openuncensored_key`. */
    key: (name) => (isKeyName(name) && data[name]) || null,
    keyStatus: (name = 'venice_key') => (isKeyName(name) && data[name] ? { set: true, tail: data[name].slice(-4) } : { set: false, tail: null }),
    veniceKey: () => data.venice_key || null,
  };
}
