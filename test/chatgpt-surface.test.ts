/**
 * ChatGPT's plugin directory forbids checkout links and upgrade offers (rule 5.1). A ChatGPT
 * client gets the same tools minus get_pro_link, refusals without pro_link or "Get Pro", and
 * instructions that say so. Every other client keeps the web checkout. Also the domain check
 * file OpenAI's dashboard fetches.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer, createApp, isChatGptClient } from '../src/http.js';
import { checkoutConfig, proOffer } from '../src/checkout.js';
import { FirestoreOAuthProvider } from '../src/oauth.js';
import { INSTRUCTIONS, INSTRUCTIONS_NO_COMMERCE, withoutPurchaseHint } from '../src/tools.js';
import { FakeStore } from './fake-store.js';
import { rpc, call } from './helpers.js';

const ENV = {
  PADDLE_ENV: 'sandbox', PADDLE_CLIENT_TOKEN: 'test_fake_client_token_0000', PADDLE_PRICE_YEARLY: 'pri_fakeyearly01', PADDLE_PRICE_MONTHLY: 'pri_fakemonthly01',
  CHECKOUT_LINK_SECRET: 'a-checkout-link-secret-for-tests-only-0123456789',
};
const BASE = new URL('http://localhost:1');
const offer = () => proOffer('u1', BASE, checkoutConfig(ENV, () => {})!, async () => false);

async function client(noCommerce: boolean, uid: string | null = 'u1') {
  const store = new FakeStore();
  const server = buildServer(uid, 'agent-1', 'desktop', { clients: {} as any, isPro: async () => false },
    { storeFor: () => store as any, proOffer: offer(), noCommerce });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const c = new Client({ name: 't', version: '1' });
  await c.connect(b);
  return c;
}
const names = async (c: Client) => (await c.listTools()).tools.map(t => t.name);

test('isChatGptClient: the user agent ChatGPT sends, or an OAuth client registered as ChatGPT', () => {
  assert.equal(isChatGptClient('openai-mcp/1.0.0'), true);
  assert.equal(isChatGptClient('Mozilla/5.0 ... ChatGPT-User/1.0'), true);
  assert.equal(isChatGptClient('claude-code/2.1.0', 'ChatGPT'), true);
  assert.equal(isChatGptClient('claude-code/2.1.0', 'Claude Code'), false);
  assert.equal(isChatGptClient(undefined), false);
  assert.equal(isChatGptClient('python-httpx/0.27'), false);
});

test('ChatGPT gets no get_pro_link, signed in or not; other clients keep it', async () => {
  for (const uid of ['u1', null]) {
    const gpt = await client(true, uid);
    const other = await client(false, uid);
    try {
      const g = await names(gpt), o = await names(other);
      assert.ok(!g.includes('get_pro_link'));
      assert.ok(o.includes('get_pro_link'));
      assert.deepEqual(o.filter(n => n !== 'get_pro_link'), g, 'nothing else differs');
    } finally { await gpt.close(); await other.close(); }
  }
});

test('a Pro refusal to ChatGPT says it is Pro, with no link and no "Get Pro"', async () => {
  const gpt = await client(true);
  try {
    const r = await gpt.callTool({ name: 'add_post', arguments: {} });
    const out = JSON.parse((r.content as any)[0].text);
    assert.equal(r.isError, true);
    assert.equal(out.code, 'pro_required');
    assert.equal(out.pro_link, undefined);
    assert.match(out.speak, /part of AimYear Pro/);
    assert.doesNotMatch(out.speak, /Get Pro|http|aimyear\.com/);
  } finally { await gpt.close(); }
});

test('instructions for ChatGPT drop the checkout sentence and nothing else', () => {
  assert.match(INSTRUCTIONS, /get_pro_link/);
  assert.doesNotMatch(INSTRUCTIONS_NO_COMMERCE, /get_pro_link|pro_link|checkout/);
  assert.match(INSTRUCTIONS_NO_COMMERCE, /no link and no offer to buy/);
  assert.ok(Math.abs(INSTRUCTIONS.length - INSTRUCTIONS_NO_COMMERCE.length) < 200);
  assert.equal(withoutPurchaseHint('Posting is part of AimYear Pro. Get Pro on aimyear.com or in the app.'), 'Posting is part of AimYear Pro.');
});

async function app() {
  const a = createApp({
    tokens: new Map([['static-token-1', 'u1']]), baseUrl: BASE, provider: new FirestoreOAuthProvider(new URL('/mcp', BASE), {} as any),
    storeFor: () => new FakeStore() as any, pro: { isPro: async () => false } as any, socialDeps: { clients: {} as any, isPro: async () => false },
    checkout: checkoutConfig(ENV, () => {}), emailOf: async () => 'u1@example.test',
  });
  let server!: Server;
  await new Promise<void>(r => { server = a.listen(0, () => r()); });
  return { url: `http://localhost:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>(r => server.close(() => r())) };
}

test('over HTTP: the openai-mcp user agent gets the no-commerce list, anonymous too', async () => {
  const a = await app();
  try {
    const list = async (headers: Record<string, string>) =>
      (await rpc(`${a.url}/mcp`, call(1, 'tools/list', {}), headers)).json.result.tools.map((t: { name: string }) => t.name);
    assert.ok(!(await list({ 'User-Agent': 'openai-mcp/1.0.0' })).includes('get_pro_link'));
    assert.ok(!(await list({ 'User-Agent': 'openai-mcp/1.0.0', Authorization: 'Bearer static-token-1' })).includes('get_pro_link'));
    assert.ok((await list({ 'User-Agent': 'claude-code/2.1.0', Authorization: 'Bearer static-token-1' })).includes('get_pro_link'));
  } finally { await a.close(); }
});

test('GET /.well-known/openai-apps-challenge: the token as plain text, 404 when unset', async () => {
  const before = process.env.OPENAI_APPS_CHALLENGE;
  const a = await app();
  try {
    delete process.env.OPENAI_APPS_CHALLENGE;
    assert.equal((await fetch(`${a.url}/.well-known/openai-apps-challenge`)).status, 404);
    process.env.OPENAI_APPS_CHALLENGE = 'tok-123\n';
    const r = await fetch(`${a.url}/.well-known/openai-apps-challenge`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type') ?? '', /text\/plain/);
    assert.equal(await r.text(), 'tok-123');
  } finally {
    if (before === undefined) delete process.env.OPENAI_APPS_CHALLENGE; else process.env.OPENAI_APPS_CHALLENGE = before;
    await a.close();
  }
});
