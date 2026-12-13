// secrets.json (0600): the Venice key and the session signing key (design §7).
// Never logged, never returned: the API only ever exposes { set, tail }.
import fs from 'node:fs';
import path from 'node:path';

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
    veniceKey: () => data.venice_key || null,
    keyStatus: () => (data.venice_key ? { set: true, tail: data.venice_key.slice(-4) } : { set: false, tail: null }),
  };
}
