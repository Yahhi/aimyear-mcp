import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { V4Account } from '../src/v4/account.js';
import { createV4App } from '../src/v4/http.js';
import { createPro } from '../src/pro.js';
import { FirestoreOAuthProvider } from '../src/oauth.js';
import { FakeAccountBackend } from './fake-account.js';
import { call, rpc } from './helpers.js';
import { setup, sureJev } from './v4-fakes.js';

const CHECKOUT = { env: 'sandbox' as const, clientToken: 'test_x', prices: { yearly: 'pri_a', monthly: 'pri_b' }, key: Buffer.from('k'.repeat(40)), userIdField: 'app_user_id' };

test('list_agents and delete_agent: the person\'s own agents, in the envelope', async () => {
  const b = new FakeAccountBackend();
  b.clients.set('c-claude', { client_id: 'c-claude', client_name: 'Claude' });
  b.addToken('u1', 'c-claude', '2026-12-01T10:00:00Z');
  b.addToken('u2', 'c-other', '2026-12-01T10:00:00Z');
  const acc = new V4Account('u1', 'c-claude', { backend: b, isPro: async () => false, checkout: null, checkoutBase: new URL('https://x.test') });
  const l = await acc.listAgents() as any;
  assert.equal(l.result, 'done');
  assert.deepEqual(l.agents.map((a: any) => [a.name, a.current]), [['Claude', true]]);
  assert.equal((await acc.deleteAgent('c-other') as any).code, 'not_found', 'not someone else\'s');
  const d = await acc.deleteAgent('c-claude') as any;
  assert.equal(d.result, 'done');
  assert.match(d.speak, /disconnected.*That was this connection/);
  assert.equal(b.tokens.size, 1);
});

test('get_pro_link: a signed one-hour link, or none with Pro or without the web checkout', async () => {
  const deps = { backend: new FakeAccountBackend(), isPro: async () => false, checkout: CHECKOUT, checkoutBase: new URL('https://mcp.aimyear.test'), now: () => new Date('2026-12-09T15:00:00Z') };
  const r = await new V4Account('u1', undefined, deps).getProLink() as any;
  assert.match(r.url, /^https:\/\/mcp\.aimyear\.test\/pro\/checkout\?t=u1\./);
  assert.equal(r.test_mode, true);
  assert.equal(r.expires_at, '2026-12-09T16:00:00.000Z');
  assert.equal((await new V4Account('u1', undefined, { ...deps, isPro: async () => true }).getProLink() as any).url, null);
  assert.match((await new V4Account('u1', undefined, { ...deps, checkout: null }).getProLink() as any).speak, /not sold on the web/);
});

test('/revenuecat/webhook writes Pro through the v4 checker and runs afterProChange; wrong auth is refused', async () => {
  const saved = new Map<string, any>();
  const pro = createPro({ env: {}, fetch: (async () => { throw new Error('no network in tests'); }) as any, now: () => new Date('2026-12-09T15:00:00Z'), getStatus: async uid => saved.get(uid) ?? null, saveStatus: async (uid, s) => { saved.set(uid, s); } });
  const after: string[] = [];
  const { svc } = setup({ jev: sureJev() });
  let server!: Server;
  await new Promise<void>(resolve => {
    const app = createV4App({ tokens: new Map(), baseUrl: new URL('http://localhost:1'), provider: new FirestoreOAuthProvider(new URL('http://localhost:1/mcp'), {} as any), serviceFor: () => svc, pro, webhookAuth: 'Bearer hook', checkout: null, paddleWebhook: null, afterProChange: async uid => { after.push(uid); } });
    server = app.listen(0, () => resolve());
  });
  const url = `http://localhost:${(server.address() as AddressInfo).port}`;
  try {
    const body = { event: { type: 'INITIAL_PURCHASE', app_user_id: 'u9', entitlement_ids: ['AimYear Pro'], expiration_at_ms: Date.parse('2027-12-09T00:00:00Z'), event_timestamp_ms: Date.parse('2026-12-09T14:00:00Z') } };
    const bad = await fetch(`${url}/revenuecat/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer nope' }, body: JSON.stringify(body) });
    assert.equal(bad.status, 401);
    const ok = await fetch(`${url}/revenuecat/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer hook' }, body: JSON.stringify(body) });
    assert.equal(ok.status, 200);
    assert.equal(saved.get('u9')?.active, true);
    assert.deepEqual(after, ['u9']);
    assert.equal((await fetch(`${url}/pro/checkout?t=x`)).status, 404, 'no web checkout configured');
    assert.equal((await fetch(`${url}/paddle/webhook`, { method: 'POST', body: '{}' })).status, 404);
    // The account tools are listed.
    const r = await rpc(`${url}/mcp`, call(1, 'tools/list'));
    for (const n of ['list_agents', 'delete_agent', 'get_pro_link']) assert.ok(r.json.result.tools.some((t: any) => t.name === n), n);
  } finally { await new Promise<void>(r => server.close(() => r())); }
});
