import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startApp, rpc, call, INIT } from './helpers.js';
import { TOOLS } from '../src/access.js';
import { googleTickVerifier } from '../src/http.js';

let app: Awaited<ReturnType<typeof startApp>>;
before(async () => { app = await startApp(); });
after(async () => { await app.close(); });
const mcp = () => `${app.url}/mcp`;

test('without a token: initialize and tools/list answer, with the real server info and every tool', async () => {
  const init = await rpc(mcp(), call(1, 'initialize', INIT));
  assert.equal(init.status, 200);
  assert.equal(init.json.result.serverInfo.name, 'aimyear');
  assert.ok(init.json.result.instructions?.length > 50, 'initialize carries instructions');
  const list = await rpc(mcp(), call(2, 'tools/list'));
  assert.equal(list.status, 200);
  assert.equal(list.json.result.tools.length, Object.keys(TOOLS).length);
  const prompts = await rpc(mcp(), call(3, 'prompts/list'));
  assert.equal(prompts.status, 200);
});

test('without a token: tools/call is 401 with a WWW-Authenticate header that points to OAuth discovery', async () => {
  const r = await rpc(mcp(), call(1, 'tools/call', { name: 'get_goal', arguments: {} }));
  assert.equal(r.status, 401);
  assert.match(r.headers.get('www-authenticate') ?? '', /^Bearer resource_metadata="http:\/\/localhost:1\/\.well-known\/oauth-protected-resource\/mcp"$/);
});

test('a batch that smuggles tools/call behind initialize is refused as a whole', async () => {
  const r = await rpc(mcp(), [call(1, 'initialize', INIT), call(2, 'tools/call', { name: 'get_goal', arguments: {} })]);
  assert.equal(r.status, 401);
});

test('an unknown or bad token is 401 with error="invalid_token", never anonymous access', async () => {
  const stubProvider = await rpc(mcp(), call(1, 'tools/call', { name: 'get_goal', arguments: {} }), { Authorization: 'Bearer nope' });
  // The stub provider has no database, so verification fails closed.
  assert.equal(stubProvider.status, 401);
  assert.match(stubProvider.headers.get('www-authenticate') ?? '', /error="invalid_token"/);
});

test('empty or unparseable bodies are not public', async () => {
  assert.equal((await rpc(mcp(), '')).status, 401);
  assert.equal((await rpc(mcp(), '{nope')).status, 400); // express rejects malformed JSON before the gate
});

test('version negotiation answers a version the server implements, never an echo', async () => {
  const r = await rpc(mcp(), call(1, 'initialize', { ...INIT, protocolVersion: 'banana' }));
  assert.equal(r.status, 200);
  assert.notEqual(r.json.result.protocolVersion, 'banana');
});

test('Origin: none and known clients are allowed; a random site is refused', async () => {
  assert.equal((await rpc(mcp(), call(1, 'initialize', INIT))).status, 200);
  assert.equal((await rpc(mcp(), call(1, 'initialize', INIT), { Origin: 'https://claude.ai' })).status, 200);
  assert.equal((await rpc(mcp(), call(1, 'initialize', INIT), { Origin: 'https://example.com' })).status, 403);
});

test('OAuth discovery documents answer without a token', async () => {
  const as = await (await fetch(`${app.url}/.well-known/oauth-authorization-server`)).json();
  assert.equal(as.issuer, 'http://localhost:1/');
  assert.ok(as.registration_endpoint && as.token_endpoint && as.authorization_endpoint);
  assert.deepEqual(as.code_challenge_methods_supported, ['S256']);
  const pr = await (await fetch(`${app.url}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(pr.resource, 'http://localhost:1/mcp');
});

test('the menu bar endpoints take the static token only from the Authorization header', async () => {
  assert.equal((await fetch(`${app.url}/now`)).status, 401);
  assert.equal((await fetch(`${app.url}/now`, { headers: { Authorization: 'Bearer wrong' } })).status, 401);
  assert.equal((await fetch(`${app.url}/pull`, { method: 'POST', headers: { Authorization: 'Bearer wrong' } })).status, 401);
  // The token never goes in a URL: Cloud Run logs every request URL.
  assert.equal((await fetch(`${app.url}/now/t`)).status, 404);
  assert.equal((await fetch(`${app.url}/pull/t`, { method: 'POST' })).status, 404);
  assert.equal((await fetch(`${app.url}/tick/t`, { method: 'POST' })).status, 404);
  assert.equal((await rpc(`${app.url}/c/t/mcp`, call(1, 'initialize', INIT))).status, 404);
});

test('/tick refuses the static token and anything the scheduler check does not accept', async () => {
  assert.equal((await fetch(`${app.url}/tick`, { method: 'POST' })).status, 401);
  assert.equal((await fetch(`${app.url}/tick`, { method: 'POST', headers: { Authorization: 'Bearer t' } })).status, 401);
});

test('the Google tick check fails closed: no invoker configured, or a token Google did not sign', async () => {
  assert.equal(await googleTickVerifier(new URL('http://localhost:1'), '')('anything'), false);
  assert.equal(await googleTickVerifier(new URL('http://localhost:1'), 'tick@example.iam.gserviceaccount.com')('not.a.jwt'), false);
});

test('every response carries the security headers (HSTS, nosniff, referrer, no framing)', async () => {
  const r = await fetch(`${app.url}/health`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('strict-transport-security'), 'max-age=31536000');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.headers.get('x-powered-by'), null);
});
