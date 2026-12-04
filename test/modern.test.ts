/**
 * Protocol revision 2026-07-28 and the Skills extension (src/modern.ts): server/discover,
 * skills/list, skills/get, the skill files over resources/read, the sign-in gate for the new
 * methods, the call log, and every 2025-era flow answering as before. Firestore is a fake.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/http.js';
import { METHODS, isPublicBody, levelOfMethod } from '../src/access.js';
import { INSTRUCTIONS } from '../src/tools.js';
import { VERSION } from '../src/version.js';
import { MODERN_VERSION, skills } from '../src/modern.js';
import { FakeStore } from './fake-store.js';
import { FakeAccountBackend } from './fake-account.js';
import { rpc, call, INIT } from './helpers.js';

const FILE = readFileSync(new URL('../skills/aim/SKILL.md', import.meta.url));
const sha256 = (b: Uint8Array | string) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const TOKEN = 'static-token-modern';

let url = '';
let close: () => Promise<void>;
const stores = new Map<string, FakeStore>();
before(async () => {
  const app = createApp({
    tokens: new Map([[TOKEN, 'u1']]), baseUrl: new URL('http://localhost:1'),
    provider: { verifyAccessToken: async () => { throw new Error('invalid'); }, clientsStore: { getClient: async () => undefined } } as any,
    storeFor: uid => { if (!stores.has(uid)) stores.set(uid, new FakeStore()); return stores.get(uid)! as any; },
    accountBackend: new FakeAccountBackend(), socialDeps: { clients: {} as any, isPro: async () => false },
    verifyIdToken: async () => { throw new Error('no firebase in this test'); },
  });
  let server!: Server;
  await new Promise<void>(r => { server = app.listen(0, () => r()); });
  url = `http://localhost:${(server.address() as AddressInfo).port}/mcp`;
  close = () => new Promise<void>(r => server.close(() => r()));
});
after(async () => { await close(); });

const META = {
  'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
  'io.modelcontextprotocol/clientInfo': { name: 'modern-test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};
/** A 2026-07-28 request: the envelope in params._meta and the headers the HTTP binding requires. */
function modern(method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const name = (params.name ?? params.uri) as string | undefined;
  const h: Record<string, string> = { 'MCP-Protocol-Version': MODERN_VERSION, 'Mcp-Method': method, ...headers };
  if (name && ['tools/call', 'resources/read', 'prompts/get'].includes(method)) h['Mcp-Name'] = name;
  return rpc(url, { jsonrpc: '2.0', id: 7, method, params: { ...params, _meta: META } }, h);
}
const frontmatter = () => {
  const block = FILE.toString('utf8').match(/^---\n([\s\S]*?)\n---\n/)![1];
  return Object.fromEntries(block.split('\n').map(l => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]));
};

// ---------- server/discover ----------

test('server/discover answers without sign-in: 2026-07-28, resources, the skills extension, the same name, version and instructions', async () => {
  const r = await modern('server/discover');
  assert.equal(r.status, 200);
  const d = r.json.result;
  assert.equal(d.resultType, 'complete');
  assert.ok(d.supportedVersions.includes(MODERN_VERSION));
  assert.ok(d.capabilities.resources, 'the Skills extension needs the resources capability');
  assert.ok(d.capabilities.tools && d.capabilities.prompts);
  assert.deepEqual(d.capabilities.extensions['io.modelcontextprotocol/skills'], { directoryRead: true });
  assert.equal(d.capabilities.tools.listChanged, false, 'the lists never change at run time: no subscriptions/listen stream needed');
  assert.deepEqual(d._meta['io.modelcontextprotocol/serverInfo'], { name: 'aimyear', version: VERSION });
  assert.equal(d.instructions, INSTRUCTIONS);
  assert.equal(typeof d.ttlMs, 'number');
  assert.ok(['public', 'private'].includes(d.cacheScope));
});

// ---------- skills/list, skills/get ----------

test('skills/list publishes the aim skill at skill://aim/SKILL.md, with the frontmatter, size and digest of the file served', async () => {
  const r = await modern('skills/list');
  assert.equal(r.status, 200);
  const res = r.json.result;
  assert.equal(res.resultType, 'complete');
  assert.deepEqual(res.skills.map((s: any) => s.uri), ['skill://aim/SKILL.md']);
  const [aim] = res.skills;
  assert.deepEqual(aim.frontmatter, frontmatter(), 'frontmatter is the SKILL.md frontmatter, verbatim');
  assert.equal(aim.frontmatter.name, 'aim', 'the name is the folder name');
  assert.deepEqual(aim.resources, [{ uri: 'skill://aim/SKILL.md', digest: sha256(FILE), size: FILE.byteLength }]);
  assert.match(aim.resources[0].digest, /^sha256:[0-9a-f]{64}$/);
  assert.ok(FILE.byteLength < 100 * 1024, 'Claude Code reads text files up to 100 KB');
  assert.equal(res.ttlMs, 300000);
  assert.equal(res.cacheScope, 'public');
  assert.equal(res.nextCursor, undefined);
});

test('skills/get returns the same entry; an unknown skill or a URI that is not a SKILL.md is -32602', async () => {
  const list = (await modern('skills/list')).json.result.skills[0];
  const r = await modern('skills/get', { uri: 'skill://aim/SKILL.md' });
  assert.equal(r.status, 200);
  assert.equal(r.json.result.resultType, 'complete');
  assert.deepEqual(r.json.result.skill, list);
  for (const uri of ['skill://nope/SKILL.md', 'skill://aim', 'aimyear://skill/aim']) {
    const bad = await modern('skills/get', { uri });
    assert.equal(bad.json.error?.code, -32602, uri);
  }
});

// ---------- the files ----------

test('resources/read of skill://aim/SKILL.md serves exactly the bytes the digest and size describe, the same as aimyear://skill/aim', async () => {
  const entry = (await modern('skills/list')).json.result.skills[0].resources[0];
  const r = await modern('resources/read', { uri: 'skill://aim/SKILL.md' });
  assert.equal(r.status, 200);
  const [c] = r.json.result.contents;
  assert.equal(c.uri, 'skill://aim/SKILL.md');
  assert.equal(c.mimeType, 'text/markdown');
  const bytes = Buffer.from(c.text, 'utf8');
  assert.equal(bytes.byteLength, entry.size);
  assert.equal(sha256(bytes), entry.digest);
  assert.ok(bytes.equals(FILE), 'the skill file on disk, unchanged');
  const old = await modern('resources/read', { uri: 'aimyear://skill/aim' });
  assert.equal(old.json.result.contents[0].text, c.text, 'one source: the old resource and the skill are the same text');
  const missing = await modern('resources/read', { uri: 'skill://aim/OTHER.md' });
  assert.equal(missing.json.error?.code, -32602);
});

test('resources/directory/read lists the skill folder: only SKILL.md', async () => {
  const r = await modern('resources/directory/read', { uri: 'skill://aim' });
  assert.deepEqual(r.json.result.resources.map((x: any) => x.uri), ['skill://aim/SKILL.md']);
  assert.equal((await modern('resources/directory/read', { uri: 'skill://aim/SKILL.md' })).json.error?.code, -32602);
});

test('the catalog is built from the same SKILL string: one entry, the file\'s own digest', async () => {
  const entries = (await skills()).entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0].resources !== 'dynamic' && entries[0].resources[0].digest, sha256(FILE));
});

// ---------- the sign-in gate on 2026-07-28 ----------

test('2026-07-28 without sign-in: tools/call and subscriptions/listen are 401 with the OAuth pointer; the lists are public', async () => {
  const r = await modern('tools/call', { name: 'get_goal', arguments: {} });
  assert.equal(r.status, 401);
  assert.match(r.headers.get('www-authenticate') ?? '', /resource_metadata="http:\/\/localhost:1\/\.well-known\/oauth-protected-resource\/mcp"/);
  assert.equal((await modern('subscriptions/listen', { notifications: {} })).status, 401);
  for (const m of ['tools/list', 'prompts/list', 'resources/list', 'resources/templates/list']) {
    const ok = await modern(m);
    assert.equal(ok.status, 200, m);
    assert.equal(ok.json.result.resultType, 'complete', m);
  }
  const tools = (await modern('tools/list')).json.result.tools;
  assert.ok(tools.some((t: any) => t.name === 'get_goal'));
  const resources = (await modern('resources/list')).json.result.resources.map((x: any) => x.uri).sort();
  assert.deepEqual(resources, ['aimyear://skill/aim', 'skill://aim/SKILL.md']);
});

test('2026-07-28 signed in: tools act as the person, through the same tools and store', async () => {
  const r = await modern('tools/call', { name: 'get_goal', arguments: {} }, { Authorization: `Bearer ${TOKEN}` });
  assert.equal(r.status, 200);
  assert.equal(r.json.result.resultType, 'complete');
  assert.match(JSON.parse(r.json.result.content[0].text).speak, /No goal set yet/);
  const s = await modern('tools/call', { name: 'set_settings', arguments: { weekly_target: 5 } }, { Authorization: `Bearer ${TOKEN}` });
  assert.equal(s.json.result.isError, undefined);
  assert.equal(stores.get('u1')!.profile.weeklyTarget, 5, 'written to the person\'s store');
  const bad = await modern('tools/call', { name: 'get_goal', arguments: {} }, { Authorization: 'Bearer wrong' });
  assert.equal(bad.status, 401);
  assert.match(bad.headers.get('www-authenticate') ?? '', /error="invalid_token"/);
});

test('2026-07-28 requests are logged like the others, with the client\'s name and the revision', async () => {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
  try {
    await modern('skills/list');
    await modern('tools/call', { name: 'get_goal', arguments: {} }, { Authorization: `Bearer ${TOKEN}` });
  } finally { console.log = log; }
  const rows = lines.filter(l => l.includes('"evt":"mcp_call"')).map(l => JSON.parse(l));
  const list = rows.find(r => r.method === 'skills/list');
  assert.equal(list.ok, true);
  assert.equal(list.proto, MODERN_VERSION);
  assert.equal(list.app, 'modern-test/1');
  assert.equal(list.auth, 'none');
  const tool = rows.find(r => r.method === 'tools/call');
  assert.equal(tool.tool, 'get_goal');
  assert.equal(tool.user, 'u1');
  assert.deepEqual(tool.args, { keys: [], len: 2 }, 'argument names and length only');
});

test('a modern envelope without the MCP-Protocol-Version header is refused by the 2026-07-28 rules, not served as 2025', async () => {
  const r = await rpc(url, { jsonrpc: '2.0', id: 1, method: 'skills/list', params: { _meta: META } });
  assert.equal(r.status, 400);
  assert.equal(r.json.error.code, -32020);
});

// ---------- the access table ----------

test('access: discover and the skills methods are public, nothing that reads a person is', () => {
  for (const m of ['server/discover', 'skills/list', 'skills/get', 'resources/read', 'resources/directory/read']) assert.equal(levelOfMethod(m), 'public', m);
  for (const m of ['tools/call', 'subscriptions/listen', 'tasks/get', 'completion/complete']) assert.equal(levelOfMethod(m), 'auth', m);
  assert.ok(isPublicBody({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: META } }));
  assert.equal(isPublicBody([{ method: 'skills/list' }, { method: 'tools/call' }]), false);
  for (const [m, e] of Object.entries(METHODS)) assert.ok(e.why.length > 10, `${m}: say why`);
});

// ---------- 2025-era clients see what they saw before ----------

test('2025-06-18 and 2025-11-25: initialize, the lists and the resource answer as before, with no skills and no 2026 fields', async () => {
  for (const protocolVersion of ['2025-06-18', '2025-11-25']) {
    const init = await rpc(url, call(1, 'initialize', { ...INIT, protocolVersion }));
    assert.equal(init.status, 200);
    const r = init.json.result;
    assert.equal(r.protocolVersion, protocolVersion);
    assert.deepEqual(r.serverInfo, { name: 'aimyear', version: VERSION });
    assert.equal(r.instructions, INSTRUCTIONS);
    assert.equal(r.capabilities.extensions, undefined, 'no 2026 extensions on the 2025 handshake');
    assert.equal(r.resultType, undefined, 'a 2025 answer, from the 1.x SDK');
    const h = { 'MCP-Protocol-Version': protocolVersion };
    const resources = await rpc(url, call(2, 'resources/list'), h);
    assert.deepEqual(resources.json.result.resources.map((x: any) => x.uri), ['aimyear://skill/aim']);
    assert.equal(resources.json.result.ttlMs, undefined);
    const read = await rpc(url, call(3, 'resources/read', { uri: 'aimyear://skill/aim' }), h);
    assert.equal(read.json.result.contents[0].text, FILE.toString('utf8'));
    const prompts = await rpc(url, call(4, 'prompts/list'), h);
    assert.ok(prompts.json.result.prompts.some((p: any) => p.name === 'aim'));
    // The skills methods are 2026-07-28 only; the 1.x server does not know them.
    assert.equal((await rpc(url, call(5, 'skills/list'), h)).json.error?.code, -32601);
  }
});

test('a 2025 call that names 2026-07-28 only in its header is served as 2025, not refused (Claude Code 2.1.333)', async () => {
  const h = { 'MCP-Protocol-Version': MODERN_VERSION };
  const list = await rpc(url, call(1, 'tools/list'), h);
  assert.equal(list.status, 200, JSON.stringify(list.json));
  assert.ok(list.json.result.tools.some((t: any) => t.name === 'get_goal'));
  const r = await rpc(url, call(2, 'tools/call', { name: 'get_goal', arguments: {} }), { ...h, Authorization: `Bearer ${TOKEN}` });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.result.resultType, undefined, 'a 2025 answer');
  // An unknown future version without the envelope too; a known 2025 version still passes as before.
  assert.equal((await rpc(url, call(3, 'tools/list'), { 'MCP-Protocol-Version': '2099-01-01' })).status, 200);
  assert.equal((await rpc(url, call(4, 'tools/list'), { 'MCP-Protocol-Version': '2025-06-18' })).status, 200);
});

test('2025-era signed-in calls still go through the 1.x SDK, and still need the token', async () => {
  const h = { 'MCP-Protocol-Version': '2025-06-18' };
  assert.equal((await rpc(url, call(1, 'tools/call', { name: 'get_goal', arguments: {} }), h)).status, 401);
  const r = await rpc(url, call(1, 'tools/call', { name: 'get_goal', arguments: {} }), { ...h, Authorization: `Bearer ${TOKEN}` });
  assert.equal(r.status, 200);
  assert.equal(r.json.result.resultType, undefined, 'a 2025 answer');
  assert.match(JSON.parse(r.json.result.content[0].text).speak, /No goal set yet/);
});

test('a 2025 client of the 1.x SDK connects, lists and calls as before', async () => {
  const client = new Client({ name: 'legacy-client', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
  assert.equal(client.getServerVersion()?.version, VERSION);
  assert.ok((await client.listTools()).tools.length > 50);
  const r = await client.callTool({ name: 'get_now', arguments: {} });
  assert.equal(r.isError, undefined);
  await client.close();
});
