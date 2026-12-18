/**
 * Connecting WIP and Bluesky on the web (src/v4/social-web.ts), and the surface OpenAI's review
 * asked for (2026-12-17): no tool takes a login, open-world and destructive hints, no checkout
 * link for ChatGPT.
 */
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createV4App } from '../src/v4/http.js';
import { FirestoreOAuthProvider } from '../src/oauth.js';
import type { NetworkClient } from '../src/social/clients.js';
import { open } from '../src/social/crypto.js';
import { MemoryPending } from '../src/v4/pending.js';
import { socialLink, verifySignedToken, type SocialWebConfig } from '../src/v4/social-web.js';
import { call, INIT, rpc } from './helpers.js';
import { setup, sureJev } from './v4-fakes.js';

before(() => { process.env.AIMYEAR_SOCIAL_KEY = randomBytes(32).toString('base64'); });

class FakeNet implements NetworkClient {
  opened: Record<string, string>[] = [];
  constructor(private handle: string) {}
  async open(secret: Record<string, string>) {
    this.opened.push(secret);
    if (secret.apiKey === 'bad' || secret.accessToken === 'expired') throw Object.assign(new Error('x'), { name: 'Error' });
    return { handle: this.handle, recent: async () => [], post: async () => ({ id: 'p1', url: 'https://x.test/1' }) };
  }
}

const BASE = 'http://localhost:1';
const KEY = Buffer.from('k'.repeat(40));

async function start(opts: { pro?: boolean; wip?: boolean; challenge?: string } = {}) {
  const { svc, store } = setup({ jev: sureJev(), isPro: opts.pro ?? true });
  const clients = { wip: new FakeNet('val'), bluesky: new FakeNet('val.bsky.social') };
  const socialWeb: SocialWebConfig = { key: KEY, wip: opts.wip ? { clientId: 'cid', clientSecret: 'csecret' } : null };
  const tokenCalls: URLSearchParams[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    if (String(url) === 'https://wip.co/oauth/token') {
      const body = new URLSearchParams(String(init?.body));
      tokenCalls.push(body);
      if (body.get('code') === 'nope') return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      const n = tokenCalls.length;
      return new Response(JSON.stringify({ access_token: `at${n}`, refresh_token: `rt${n}`, expires_in: 7200 }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;
  let server!: Server;
  await new Promise<void>(resolve => {
    const app = createV4App({
      tokens: new Map([['tok', 'u1']]), baseUrl: new URL(BASE), provider: new FirestoreOAuthProvider(new URL(`${BASE}/mcp`), {} as any),
      serviceFor: () => svc, pro: { isPro: async () => opts.pro ?? true } as any, posting: { clients, pending: new MemoryPending() },
      socialWeb, fetchFn, openaiChallenge: opts.challenge,
    });
    server = app.listen(0, () => resolve());
  });
  const url = `http://localhost:${(server.address() as AddressInfo).port}`;
  const token = new URL(socialLink(new URL(BASE), KEY, 'u1', new Date())!.url).searchParams.get('t')!;
  return { url, store, clients, token, tokenCalls, svc, close: () => new Promise<void>(r => server.close(() => r())) };
}

const post = (url: string, body: Record<string, string>) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body).toString(), redirect: 'manual' });

test('no tool takes a login; hints as OpenAI asked; ChatGPT gets no get_pro_link', async () => {
  const s = await start();
  try {
    const tools = (await rpc(`${s.url}/mcp`, call(1, 'tools/list'))).json.result.tools as { name: string; inputSchema: any; annotations: any }[];
    assert.ok(!tools.some(t => t.name === 'connect_social'));
    for (const t of tools) {
      const props = Object.keys(t.inputSchema?.properties ?? {});
      assert.ok(!props.some(p => /api_key|password|secret|token/i.test(p)), `${t.name} takes ${props.join(',')}`);
      for (const h of ['readOnlyHint', 'destructiveHint', 'openWorldHint']) assert.equal(typeof t.annotations[h], 'boolean', `${t.name} ${h}`);
    }
    const a = (n: string) => tools.find(t => t.name === n)!.annotations;
    for (const n of ['add_entry', 'stop_work', 'add_post', 'edit_auto_post']) assert.equal(a(n).openWorldHint, true, n);
    for (const n of ['get_brief', 'start_work', 'set_path']) assert.equal(a(n).openWorldHint, false, n);
    for (const n of ['record_progress', 'set_aim', 'set_plan', 'describe_day']) assert.equal(a(n).destructiveHint, true, n);
    assert.ok(tools.some(t => t.name === 'get_pro_link'));

    const gpt = { 'User-Agent': 'openai-mcp/1.0.0' };
    const gtools = (await rpc(`${s.url}/mcp`, call(2, 'tools/list'), gpt)).json.result.tools as { name: string }[];
    assert.ok(!gtools.some(t => t.name === 'get_pro_link'));
    const init = (await rpc(`${s.url}/mcp`, call(3, 'initialize', INIT), gpt)).json.result.instructions as string;
    assert.doesNotMatch(init, /get_pro_link/);
    assert.match(init, /no link and no offer to buy/);
    assert.doesNotMatch(init, /calendar/i);
  } finally { await s.close(); }
});

test('posting with nothing connected: the answer carries connect_url, a link to the page', async () => {
  const s = await start();
  try {
    await s.svc.addEntry({ what: 'emailed 3 founders about a pilot; 1 replied' });
    const r = JSON.parse((await rpc(`${s.url}/mcp`, call(1, 'tools/call', { name: 'add_post', arguments: {} }), { Authorization: 'Bearer tok' })).json.result.content[0].text);
    assert.equal(r.code, 'not_connected');
    assert.match(r.speak, /AimYear page/);
    assert.equal(verifySignedToken(KEY, 'social_connect:v1', new URL(r.connect_url).searchParams.get('t'), new Date()), 'u1');
    const d = JSON.parse((await rpc(`${s.url}/mcp`, call(2, 'tools/call', { name: 'get_post_draft', arguments: {} }), { Authorization: 'Bearer tok' })).json.result.content[0].text);
    assert.ok(d.connect_url);
  } finally { await s.close(); }
});

test('the page: a signed link only; Bluesky and WIP key forms connect, seal and never echo; disconnect', async () => {
  const s = await start();
  try {
    assert.equal((await fetch(`${s.url}/social?t=u1.9999999999.forged`)).status, 400);
    const page = await fetch(`${s.url}/social?t=${encodeURIComponent(s.token)}`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-security-policy') ?? '', /form-action 'self'/);
    const html = await page.text();
    assert.match(html, /name="app_password"/);
    assert.match(html, /name="api_key"/, 'no WIP OAuth yet: the key form');

    const bad = await (await post(`${s.url}/social/connect`, { t: s.token, network: 'bluesky', handle: 'val', app_password: 'my-real-password' })).text();
    assert.match(bad, /not a Bluesky app password/);
    assert.equal(s.store.social.size, 0);
    const ok = await (await post(`${s.url}/social/connect`, { t: s.token, network: 'bluesky', handle: 'val', app_password: 'abcd-efgh-ijkl-mnop' })).text();
    assert.match(ok, /Connected as <strong>val\.bsky\.social<\/strong>/);
    assert.doesNotMatch(ok, /abcd-efgh/);
    await post(`${s.url}/social/connect`, { t: s.token, network: 'wip', api_key: 'wip_sk_1' });
    assert.equal(s.store.social.size, 2);
    assert.doesNotMatch(JSON.stringify([...s.store.social.values()]), /wip_sk_1|abcd-efgh/);

    assert.equal((await post(`${s.url}/social/connect`, { t: 'u2.9999999999.x', network: 'wip', api_key: 'k' })).status, 400);
    const forged = await fetch(`${s.url}/social/connect`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://evil.test' }, body: new URLSearchParams({ t: s.token, network: 'wip', api_key: 'k' }).toString() });
    assert.equal(forged.status, 400);

    const off = await (await post(`${s.url}/social/disconnect`, { t: s.token, network: 'bluesky' })).text();
    assert.match(off, /Bluesky disconnected/);
    assert.equal(s.store.social.size, 1);
  } finally { await s.close(); }
});

test('without Pro the page says so and shows no forms', async () => {
  const s = await start({ pro: false });
  try {
    const html = await (await fetch(`${s.url}/social?t=${encodeURIComponent(s.token)}`)).text();
    assert.match(html, /part of AimYear Pro/);
    assert.doesNotMatch(html, /app_password|api_key/);
  } finally { await s.close(); }
});

test('WIP OAuth: start redirects with a signed state; the callback seals the token; an expired one is refreshed', async () => {
  const s = await start({ wip: true });
  try {
    const html = await (await fetch(`${s.url}/social?t=${encodeURIComponent(s.token)}`)).text();
    assert.match(html, /\/social\/wip\/start\?t=/);
    assert.doesNotMatch(html, /name="api_key"/);
    const go = await fetch(`${s.url}/social/wip/start?t=${encodeURIComponent(s.token)}`, { redirect: 'manual' });
    assert.equal(go.status, 302);
    const to = new URL(go.headers.get('location')!);
    assert.equal(to.origin + to.pathname, 'https://wip.co/oauth/authorize');
    assert.equal(to.searchParams.get('client_id'), 'cid');
    assert.equal(to.searchParams.get('redirect_uri'), `${BASE}/social/wip/callback`);
    assert.equal(to.searchParams.get('scope'), 'public write');
    const state = to.searchParams.get('state')!;
    assert.equal(verifySignedToken(KEY, 'social_connect:v1', state, new Date()), null, 'a state is not a page link');

    assert.equal((await fetch(`${s.url}/social/wip/callback?code=c1&state=forged`)).status, 400);
    const refused = await (await fetch(`${s.url}/social/wip/callback?code=nope&state=${encodeURIComponent(state)}`)).text();
    assert.match(refused, /WIP refused the sign-in \(invalid_grant\)/);
    const done = await (await fetch(`${s.url}/social/wip/callback?code=c1&state=${encodeURIComponent(state)}`)).text();
    assert.match(done, /WIP connected as val/);
    assert.equal(s.tokenCalls.at(-1)!.get('client_secret'), 'csecret');
    const acc = s.store.social.get('wip')!;
    const sealed = open(acc.secret, 'u1', 'wip');
    assert.equal(sealed.accessToken, 'at2');
    assert.doesNotMatch(JSON.stringify(acc), /at2|rt2/);

    // Expired: the next post refreshes it first and keeps the new token.
    s.store.social.set('wip', { ...acc, secret: (await import('../src/social/crypto.js')).seal({ ...sealed, expiresAt: '2020-01-01T00:00:00Z' }, 'u1', 'wip') });
    await s.svc.addEntry({ what: 'emailed 3 founders about a pilot; 1 replied' });
    const r = JSON.parse((await rpc(`${s.url}/mcp`, call(1, 'tools/call', { name: 'add_post', arguments: { networks: ['wip'] } }), { Authorization: 'Bearer tok' })).json.result.content[0].text);
    assert.equal(r.results[0].status, 'posted');
    assert.equal(s.tokenCalls.at(-1)!.get('grant_type'), 'refresh_token');
    assert.equal(s.tokenCalls.at(-1)!.get('refresh_token'), 'rt2');
    assert.equal(open(s.store.social.get('wip')!.secret, 'u1', 'wip').accessToken, 'at3');
    assert.equal(s.clients.wip.opened.at(-1)!.accessToken, 'at3');
  } finally { await s.close(); }
});

test('POST /social/link: signed in only; the OpenAI domain token as plain text', async () => {
  const s = await start({ challenge: 'tok-123' });
  try {
    assert.equal((await fetch(`${s.url}/social/link`, { method: 'POST' })).status, 401);
    const r = await fetch(`${s.url}/social/link`, { method: 'POST', headers: { Authorization: 'Bearer tok' } }).then(x => x.json()) as any;
    assert.equal(verifySignedToken(KEY, 'social_connect:v1', new URL(r.url).searchParams.get('t'), new Date()), 'u1');
    const c = await fetch(`${s.url}/.well-known/openai-apps-challenge`);
    assert.equal(await c.text(), 'tok-123');
  } finally { await s.close(); }
});
