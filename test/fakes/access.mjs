// A stand-in for Cloudflare Access: RSA keys made on the spot, the team's JWKS endpoint, and tokens
// shaped like the ones Access adds to each request (Cf-Access-Jwt-Assertion).
import crypto from 'node:crypto';
import http from 'node:http';

export const TEAM = 'https://example.cloudflareaccess.com';
export const AUD = 'test-application-aud-tag';
export const OWNER = 'owner@example.com';
export const SERVICE = 'allowed-client-id.access';

/** A signing key: { kid, privateKey, publicKey, jwk }. */
export function makeKey(kid, modulusLength = 2048) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength });
  return { kid, privateKey, publicKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } };
}

const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const nowS = () => Math.floor(Date.now() / 1000);

/**
 * A token for the owner, signed with `key`. `claims` overrides (undefined drops a claim); `header`
 * overrides the header; `sign(input)` replaces the RS256 signature (return '' for none).
 */
export function token(key, claims = {}, { header = {}, sign } = {}) {
  const t = nowS();
  const c = { aud: [AUD], email: OWNER, exp: t + 3600, iat: t, nbf: t, iss: TEAM, type: 'app', identity_nonce: 'nonce', sub: 'user-id', country: 'XX', ...claims };
  for (const k of Object.keys(c)) if (c[k] === undefined) delete c[k];
  const input = `${part({ alg: 'RS256', kid: key.kid, typ: 'JWT', ...header })}.${part(c)}`;
  const sig = sign ? sign(input) : crypto.sign('RSA-SHA256', Buffer.from(input), key.privateKey).toString('base64url');
  return `${input}.${sig}`;
}

/** What Access signs for a service token: no email, the client id as common_name, an empty sub. */
export const serviceToken = (key, commonName = SERVICE, claims = {}) =>
  token(key, { email: undefined, identity_nonce: undefined, country: undefined, nbf: undefined, sub: '', common_name: commonName, ...claims });

/** The team's /cdn-cgi/access/certs. `down` answers 500; `hits` counts fetches. */
export async function startFakeJwks(keys = []) {
  const state = { keys: keys.map((k) => k.jwk), down: false, hits: 0 };
  const server = http.createServer((req, res) => {
    if (req.url !== '/cdn-cgi/access/certs') { res.writeHead(404); return res.end(); }
    state.hits += 1;
    if (state.down) { res.writeHead(500); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ keys: state.keys, public_cert: { kid: state.keys[0]?.kid, cert: '' }, public_certs: [] }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${server.address().port}/cdn-cgi/access/certs`,
    state,
    get hits() { return state.hits; },
    publish(list) { state.keys = list.map((k) => k.jwk); },
    close: () => new Promise((r) => { server.close(r); server.closeAllConnections(); }),
  };
}
