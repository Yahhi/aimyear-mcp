/**
 * Gifts (src/gift.ts): the order check, codes, Paddle's gift events, the emails on /tick,
 * redeeming and refunds, and the routes. Paddle, RevenueCat and SES are fakes: no network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createApp } from '../src/http.js';
import { checkoutConfig } from '../src/checkout.js';
import {
  GiftError, MemoryGifts, revenueCatPromo, giftConfig, giftEvent, giftService, newCode, newGift, normalizeCode, orderCustomData, parseOrder,
  buyerEmail, cardUrl, redeemUrl, type GiftDeps, type GiftOrder, type Promo,
} from '../src/gift.js';
import { CARD_DESIGNS, CARD_DIR, qrRows } from '../src/giftcard.js';
import type { EmailMessage } from '../src/review/deliver.js';
import { FirestoreOAuthProvider } from '../src/oauth.js';
import { FakeStore } from './fake-store.js';

const ENV = {
  PADDLE_ENV: 'sandbox', PADDLE_CLIENT_TOKEN: 'test_fake_client_token_0000', PADDLE_PRICE_YEARLY: 'pri_fakeyearly01', PADDLE_PRICE_MONTHLY: 'pri_fakemonthly01',
  CHECKOUT_LINK_SECRET: 'a-checkout-link-secret-for-tests-only-0123456789', PADDLE_PRICE_GIFT: 'pri_fakegift01',
};
const checkout = () => checkoutConfig(ENV, () => {})!;
const cfg = () => giftConfig(checkout(), ENV, () => {})!;
const NOW = new Date('2026-12-01T12:00:00Z');
const BASE = new URL('http://localhost:1');

const ORDER: GiftOrder = { to_name: 'Ana', to_email: 'ana@example.com', deliver_on: '2026-12-24', tz: 'America/Argentina/Buenos_Aires', from_name: 'Val', from_email: 'val@example.com', message: 'For your year!' };

function deps(over: Partial<GiftDeps> = {}) {
  const store = new MemoryGifts();
  const sent: EmailMessage[] = [];
  const promo = { granted: [] as string[], revoked: [] as string[], fail: false, during: null as null | (() => Promise<unknown>) };
  const synced: string[] = [];
  const fakePromo: Promo = {
    grant: async uid => {
      // `during` runs while RevenueCat is answering: what else happens to the gift in that moment.
      if (promo.during) { const f = promo.during; promo.during = null; await f(); }
      if (promo.fail) throw new Error('RevenueCat answered 500'); promo.granted.push(uid); return '2027-03-01T12:00:00.000Z';
    },
    revoke: async uid => { promo.revoked.push(uid); },
  };
  const pros = new Set<string>();
  const d: GiftDeps = {
    cfg: cfg(), store, promo: fakePromo, baseUrl: BASE, now: () => NOW,
    sender: { send: async m => { sent.push(m); return { messageId: `m${sent.length}` }; } },
    isPro: async uid => pros.has(uid), afterProChange: async uid => { synced.push(uid); },
    ...over,
  };
  return { d, store, sent, promo, synced, pros };
}

test('giftConfig: off without the gift price or the web checkout; never a subscription price', () => {
  const warned: string[] = [];
  assert.equal(giftConfig(checkout(), { ...ENV, PADDLE_PRICE_GIFT: '' }, m => warned.push(m)), null);
  assert.deepEqual(warned, [], 'quiet when not set up');
  assert.equal(giftConfig(null, ENV, m => warned.push(m)), null);
  assert.equal(giftConfig(checkout(), { ...ENV, PADDLE_PRICE_GIFT: 'pri_fakeyearly01' }, m => warned.push(m)), null);
  assert.equal(giftConfig(checkout(), { ...ENV, PADDLE_PRICE_GIFT: 'gift' }, m => warned.push(m)), null);
  assert.equal(warned.length, 3);
  assert.equal(cfg().price, 'pri_fakegift01');
});

test('parseOrder: checks every field; empty recipient email means the code goes to the buyer', () => {
  const ok = parseOrder(orderCustomData(ORDER), NOW);
  assert.ok(ok.ok); assert.deepEqual(ok.order, ORDER);
  const self = parseOrder({ ...orderCustomData(ORDER), gift_to_email: '' }, NOW);
  assert.ok(self.ok && self.order.to_email === null);
  const bad = (patch: Record<string, string>) => parseOrder({ ...orderCustomData(ORDER), ...patch }, NOW).ok;
  assert.equal(bad({ gift_to_name: '' }), false);
  assert.equal(bad({ gift_from_email: 'val' }), false);
  assert.equal(bad({ gift_to_email: 'ana@' }), false);
  assert.equal(bad({ gift_message: 'x'.repeat(401) }), false);
  assert.equal(bad({ gift_deliver_on: '2026-11-01' }), false, 'a month ago');
  assert.equal(bad({ gift_deliver_on: '2028-01-01' }), false, 'more than a year ahead');
  const tz = parseOrder({ ...orderCustomData(ORDER), gift_tz: 'Mars/Olympus' }, NOW);
  assert.ok(tz.ok && tz.order.tz === 'UTC');
  const noDay = parseOrder({ ...orderCustomData(ORDER), gift_deliver_on: '' }, NOW);
  assert.ok(noDay.ok && noDay.order.deliver_on === '2026-12-01', 'empty day: today in the buyer\'s timezone');
});

test('parseOrder with repair: a paid order always makes a gift', () => {
  const r = parseOrder({ gift_to_email: 'nope', gift_from_email: 'also nope', gift_deliver_on: '1999-01-01', gift_message: 'x'.repeat(500) }, NOW, true);
  assert.ok(r.ok);
  assert.equal(r.order.to_email, null);
  assert.equal(r.order.from_email, '');
  assert.equal(r.order.deliver_on, '2026-12-01');
  assert.equal(r.order.message.length, 400);
  assert.equal(r.order.to_name, 'a friend');
});

test('codes: readable alphabet, typed any way back to the same code', () => {
  const c = newCode();
  assert.match(c, /^AIM-[A-HJKMNP-TV-Z2-9]{4}-[A-HJKMNP-TV-Z2-9]{4}-[A-HJKMNP-TV-Z2-9]{4}$/);
  assert.equal(normalizeCode(c.toLowerCase().replace(/-/g, ' ')), c);
  assert.equal(normalizeCode(c.slice(4)), c, 'without the AIM prefix');
  assert.equal(normalizeCode('AIM-0000-1111-OOOO'), null, 'letters we never use');
  assert.equal(normalizeCode('AIM-ABCD'), null);
  assert.equal(normalizeCode(42), null);
  assert.notEqual(newCode(), newCode());
});

const paddleTxn = (over: { price?: string; custom?: Record<string, string> | null; type?: string } = {}) => ({
  event_type: over.type ?? 'transaction.completed',
  data: { id: 'txn_gift01', status: 'completed', billed_at: NOW.toISOString(), custom_data: over.custom === undefined ? orderCustomData(ORDER) : over.custom, items: [{ price: { id: over.price ?? 'pri_fakegift01' }, quantity: 1 }] },
});
const refund = (over: Record<string, unknown> = {}) => ({ event_type: 'adjustment.updated', data: { id: 'adj_01', action: 'refund', status: 'approved', type: 'full', transaction_id: 'txn_gift01', ...over } });

test('giftEvent: only the gift price makes a gift; approved full refunds and chargebacks', () => {
  const c = cfg();
  const g = giftEvent(paddleTxn(), c, NOW);
  assert.ok(g && g.kind === 'paid' && g.txn === 'txn_gift01' && g.order.to_name === 'Ana');
  assert.equal(giftEvent(paddleTxn({ price: 'pri_fakeyearly01' }), c, NOW), null, 'Pro yearly is not a gift');
  assert.equal(giftEvent(paddleTxn({ price: 'pri_readyforagents' }), c, NOW), null, 'another product, even with gift custom data');
  assert.equal(giftEvent(paddleTxn({ type: 'transaction.paid' }), c, NOW), null);
  assert.deepEqual(giftEvent(refund(), c, NOW), { kind: 'refunded', txn: 'txn_gift01' });
  assert.deepEqual(giftEvent(refund({ action: 'chargeback' }), c, NOW), { kind: 'refunded', txn: 'txn_gift01' });
  assert.equal(giftEvent(refund({ status: 'pending_approval' }), c, NOW), null);
  assert.equal(giftEvent(refund({ type: 'partial' }), c, NOW), null);
  assert.equal(giftEvent(refund({ action: 'credit' }), c, NOW), null);
});

test('a paid gift: one record however often Paddle sends it; buyer email at once, recipient on the day at 09:00 local', async () => {
  const { d, store, sent } = deps();
  const svc = giftService(d);
  const ev = giftEvent(paddleTxn(), d.cfg, NOW)!;
  assert.equal(await svc.handle(ev), 'created');
  assert.equal(await svc.handle(ev), 'exists');
  const g = (await store.get('txn_gift01'))!;
  assert.equal(g.status, 'paid');
  assert.equal(g.deliverAt, '2026-12-24T12:00:00.000Z', '09:00 in Buenos Aires (UTC-3)');

  assert.deepEqual(await svc.sendDue(), { sent: 1, failed: 0 });
  assert.equal(sent[0].to, 'val@example.com');
  assert.ok(sent[0].text.includes(g.code) && sent[0].text.includes('December 24, 2026'));
  assert.deepEqual(await svc.sendDue(), { sent: 0, failed: 0 }, 'sent once');

  const onTheDay = giftService({ ...d, now: () => new Date('2026-12-24T12:01:00Z') });
  assert.deepEqual(await onTheDay.sendDue(), { sent: 1, failed: 0 });
  assert.equal(sent[1].to, 'ana@example.com');
  assert.ok(sent[1].subject.includes('Val gave you 3 months'));
  assert.ok(sent[1].text.includes('For your year!') && sent[1].text.includes(g.code));
  assert.ok(sent[1].html.includes('/gift/redeem?code='));
  assert.equal((await store.get('txn_gift01'))!.deliverAt, null);
});

test('code to the buyer only: no recipient email is ever sent', async () => {
  const { d, store, sent } = deps();
  await store.create(newGift('txn_self', { ...ORDER, to_email: null }, NOW, 'AIM-AAAA-BBBB-CCCC'));
  await giftService({ ...d, now: () => new Date('2027-06-01T00:00:00Z') }).sendDue();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'val@example.com');
  assert.ok(sent[0].text.includes('give it yourself'));
});

test('a failed email stays due and goes on the next tick', async () => {
  const { d, store } = deps();
  await store.create(newGift('txn_x', ORDER, NOW, 'AIM-AAAA-BBBB-CCCC'));
  let fail = true;
  const sent: string[] = [];
  const svc = giftService({ ...d, sender: { send: async m => { if (fail) throw new Error('SES down'); sent.push(m.to); return { messageId: 'x' }; } } });
  assert.deepEqual(await svc.sendDue(), { sent: 0, failed: 1 });
  fail = false;
  assert.deepEqual(await svc.sendDue(), { sent: 1, failed: 0 });
  assert.deepEqual(sent, ['val@example.com']);
});

test('redeem: grants Pro once, syncs the app, cancels the pending recipient email', async () => {
  const { d, store, promo, synced, sent } = deps();
  await store.create(newGift('txn_r', ORDER, NOW, 'AIM-AAAA-BBBB-CCCC'));
  const svc = giftService(d);
  const r = await svc.redeem('uid_ana', ' aim aaaa bbbb cccc ');
  assert.equal(r.pro_until, '2027-03-01T12:00:00.000Z');
  assert.match(r.speak, /Pro is on until March 1, 2027/);
  assert.deepEqual(promo.granted, ['uid_ana']);
  assert.deepEqual(synced, ['uid_ana']);
  const g = (await store.get('txn_r'))!;
  assert.equal(g.status, 'redeemed'); assert.equal(g.redeemedBy, 'uid_ana'); assert.equal(g.deliverAt, null);

  await assert.rejects(svc.redeem('uid_ana', 'AIM-AAAA-BBBB-CCCC'), (e: GiftError) => e.code === 'already_redeemed' && /already redeemed this code/.test(e.message));
  await assert.rejects(svc.redeem('uid_bob', 'AIM-AAAA-BBBB-CCCC'), (e: GiftError) => e.code === 'already_redeemed');
  assert.deepEqual(promo.granted, ['uid_ana'], 'granted once');
  await giftService({ ...d, now: () => new Date('2026-12-25T00:00:00Z') }).sendDue();
  assert.ok(!sent.some(m => m.to === 'ana@example.com'), 'no "you got a gift" email after it was redeemed');
});

test('redeem: refuses wrong codes and accounts that already have Pro, without using the code', async () => {
  const { d, store, promo, pros } = deps();
  await store.create(newGift('txn_p', ORDER, NOW, 'AIM-AAAA-BBBB-CCCC'));
  const svc = giftService(d);
  await assert.rejects(svc.redeem('uid_ana', 'hello'), (e: GiftError) => e.code === 'invalid_code');
  await assert.rejects(svc.redeem('uid_ana', 'AIM-ZZZZ-ZZZZ-ZZZZ'), (e: GiftError) => e.code === 'invalid_code');
  pros.add('uid_pro');
  await assert.rejects(svc.redeem('uid_pro', 'AIM-AAAA-BBBB-CCCC'), (e: GiftError) => e.code === 'already_pro');
  assert.equal((await store.get('txn_p'))!.status, 'paid', 'still unused');
  assert.deepEqual(promo.granted, []);
});

test('redeem: when RevenueCat fails, the code is free again', async () => {
  const { d, store, promo } = deps();
  await store.create(newGift('txn_f', ORDER, NOW, 'AIM-AAAA-BBBB-CCCC'));
  promo.fail = true;
  await assert.rejects(giftService(d).redeem('uid_ana', 'AIM-AAAA-BBBB-CCCC'), /RevenueCat/);
  const g = (await store.get('txn_f'))!;
  assert.equal(g.status, 'paid'); assert.equal(g.redeemedBy, null);
  promo.fail = false;
  await giftService(d).redeem('uid_ana', 'AIM-AAAA-BBBB-CCCC');
  assert.equal((await store.get('txn_f'))!.status, 'redeemed');
});

test('redeem: two at once, one wins; a claim left behind frees itself after the lease', async () => {
  const { d, store } = deps();
  await store.create(newGift('txn_c', ORDER, NOW, 'AIM-AAAA-BBBB-CCCC'));
  await store.claim('AIM-AAAA-BBBB-CCCC', 'uid_crashed', NOW);
  await assert.rejects(giftService(d).redeem('uid_ana', 'AIM-AAAA-BBBB-CCCC'), (e: GiftError) => e.code === 'busy');
  const later = giftService({ ...d, now: () => new Date(NOW.getTime() + 3 * 60_000) });
  await later.redeem('uid_ana', 'AIM-AAAA-BBBB-CCCC');
  assert.equal((await store.get('txn_c'))!.redeemedBy, 'uid_ana');
});

test('refund: an unused code stops working; a used one loses its Pro', async () => {
  const { d, store, promo, synced } = deps();
  const svc = giftService(d);
  await store.create(newGift('txn_u', ORDER, NOW, 'AIM-AAAA-BBBB-CCCC'));
  assert.equal(await svc.handle({ kind: 'refunded', txn: 'txn_u' }), 'voided');
  assert.equal((await store.get('txn_u'))!.deliverAt, null);
  await assert.rejects(svc.redeem('uid_ana', 'AIM-AAAA-BBBB-CCCC'), (e: GiftError) => e.code === 'refunded');

  await store.create(newGift('txn_v', ORDER, NOW, 'AIM-DDDD-EEEE-FFFF'));
  await svc.redeem('uid_bob', 'AIM-DDDD-EEEE-FFFF');
  assert.equal(await svc.handle({ kind: 'refunded', txn: 'txn_v' }), 'voided');
  assert.deepEqual(promo.revoked, ['uid_bob']);
  assert.deepEqual(synced, ['uid_bob', 'uid_bob']);
  assert.equal(await svc.handle({ kind: 'refunded', txn: 'txn_v' }), 'nothing', 'a replayed refund');
  assert.equal(await svc.handle({ kind: 'refunded', txn: 'txn_unknown' }), 'nothing');
});

test('refund during the grant: the gift stays void and the Pro is taken back (KwalitAI, 2026-12-04)', async () => {
  const { d, store, promo, synced } = deps();
  const svc = giftService(d);
  await store.create(newGift('txn_race', ORDER, NOW, 'AIM-AAAA-BBBB-CCCC'));
  promo.during = () => svc.handle({ kind: 'refunded', txn: 'txn_race' });
  await assert.rejects(svc.redeem('uid_ana', 'AIM-AAAA-BBBB-CCCC'), (e: GiftError) => e.code === 'refunded');
  assert.equal((await store.get('txn_race'))!.status, 'void', 'not overwritten with "redeemed"');
  assert.deepEqual(promo.granted, ['uid_ana']);
  assert.deepEqual(promo.revoked, ['uid_ana', 'uid_ana'], 'the refund revokes the claim it finds, redeem() revokes its grant');
  assert.deepEqual(synced, ['uid_ana', 'uid_ana']);
  await assert.rejects(svc.redeem('uid_bob', 'AIM-AAAA-BBBB-CCCC'), (e: GiftError) => e.code === 'refunded');
});

test('refund during a grant that fails: the code does not come back to life', async () => {
  const { d, store, promo } = deps();
  const svc = giftService(d);
  await store.create(newGift('txn_race2', ORDER, NOW, 'AIM-AAAA-BBBB-CCCC'));
  promo.fail = true;
  promo.during = () => svc.handle({ kind: 'refunded', txn: 'txn_race2' });
  await assert.rejects(svc.redeem('uid_ana', 'AIM-AAAA-BBBB-CCCC'), /RevenueCat/);
  assert.equal((await store.get('txn_race2'))!.status, 'void', 'not set back to "paid"');
  promo.fail = false;
  await assert.rejects(svc.redeem('uid_ana', 'AIM-AAAA-BBBB-CCCC'), (e: GiftError) => e.code === 'refunded');
  assert.deepEqual(promo.granted, []);
});

test('a grant slower than the lease: the newer claim wins, the old grant is taken back', async () => {
  const { d, store, promo } = deps();
  await store.create(newGift('txn_slow', ORDER, NOW, 'AIM-AAAA-BBBB-CCCC'));
  promo.during = () => store.claim('AIM-AAAA-BBBB-CCCC', 'uid_bob', new Date(NOW.getTime() + 3 * 60_000));
  await assert.rejects(giftService(d).redeem('uid_ana', 'AIM-AAAA-BBBB-CCCC'), (e: GiftError) => e.code === 'busy');
  const g = (await store.get('txn_slow'))!;
  assert.equal(g.status, 'redeeming'); assert.equal(g.redeemedBy, 'uid_bob');
  assert.deepEqual(promo.revoked, ['uid_ana']);
});

test('refund: a revoke that fails leaves the gift as it was, so the retry tries again', async () => {
  const { d, store, promo } = deps();
  let down = true;
  const svc = giftService({ ...d, promo: { ...d.promo, revoke: async uid => { if (down) throw new Error('RevenueCat answered 503'); promo.revoked.push(uid); } } });
  await store.create(newGift('txn_retry', ORDER, NOW, 'AIM-AAAA-BBBB-CCCC'));
  await svc.redeem('uid_ana', 'AIM-AAAA-BBBB-CCCC');
  await assert.rejects(svc.handle({ kind: 'refunded', txn: 'txn_retry' }), /503/);
  assert.equal((await store.get('txn_retry'))!.status, 'redeemed');
  down = false;
  assert.equal(await svc.handle({ kind: 'refunded', txn: 'txn_retry' }), 'voided');
  assert.deepEqual(promo.revoked, ['uid_ana']);
  assert.equal((await store.get('txn_retry'))!.status, 'void');
});

// ---- the routes ----

const HOOK = { secret: 'pdl_ntfset_fake_secret_for_tests', rcKey: 'fake_rc_paddle_public_key' };
const sign = (body: string, ts = Math.floor(Date.now() / 1000)) => `ts=${ts};h1=${createHmac('sha256', HOOK.secret).update(`${ts}:${body}`).digest('hex')}`;

async function startApp(over: { gifts?: GiftDeps | null } = {}) {
  const { d, store, sent, promo } = deps({ now: () => new Date() });
  const rc: string[] = [];
  const app = createApp({
    tokens: new Map([['tick-token', 'u0']]), baseUrl: BASE, provider: new FirestoreOAuthProvider(new URL('/mcp', BASE), {} as any),
    storeFor: () => new FakeStore() as any, pro: { isPro: async () => false, forget: () => {} } as any,
    socialDeps: { clients: {} as any, isPro: async () => false }, checkout: checkout(), emailOf: async () => null,
    paddleWebhook: HOOK, gifts: over.gifts === null ? null : () => over.gifts ?? d,
    verifyIdToken: (async (t: string) => { if (t !== 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1aWRfYW5hIn0.c2ln') throw new Error('bad'); return { uid: 'uid_ana', firebase: { sign_in_provider: 'google.com' } }; }) as any,
    notifications: () => ({ due: async () => [], dueDesktop: async () => [] }) as any,
    reviews: () => ({}) as any,
    fetchFn: (async (url: string) => { rc.push(url); return new Response('{}', { status: 200 }); }) as any,
  });
  const server: Server = await new Promise(r => { const s = app.listen(0, () => r(s)); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, store, sent, promo, rc, close: () => new Promise(r => server.close(r)) };
}

test('POST /paddle/webhook: a gift purchase makes a gift and never reaches RevenueCat; Pro still does', async () => {
  const t = await startApp();
  try {
    const body = JSON.stringify(paddleTxn({ custom: { ...orderCustomData({ ...ORDER, deliver_on: '' }) } }));
    const r = await fetch(`${t.url}/paddle/webhook`, { method: 'POST', headers: { 'paddle-signature': sign(body), 'content-type': 'application/json' }, body });
    assert.equal(r.status, 200);
    assert.equal(t.store.all.size, 1);
    assert.deepEqual(t.rc, [], 'nothing posted to RevenueCat');
    const pro = JSON.stringify({ event_type: 'transaction.completed', data: { id: 'txn_pro01', custom_data: { app_user_id: 'u1' }, items: [{ price: { id: 'pri_fakeyearly01' } }] } });
    const p = await fetch(`${t.url}/paddle/webhook`, { method: 'POST', headers: { 'paddle-signature': sign(pro) }, body: pro });
    assert.equal(p.status, 200);
    assert.equal(t.rc.length, 1, 'the Pro purchase still goes to RevenueCat');
    const bad = await fetch(`${t.url}/paddle/webhook`, { method: 'POST', headers: { 'paddle-signature': sign(body + ' ') }, body });
    assert.equal(bad.status, 401);
  } finally { await t.close(); }
});

test('GET /gift and /gift/redeem: the pages; off without the gift price', async () => {
  const t = await startApp();
  try {
    const g = await fetch(`${t.url}/gift`);
    assert.equal(g.status, 200);
    const html = await g.text();
    assert.ok(html.includes('pri_fakegift01') && html.includes('Test mode'));
    assert.match(g.headers.get('content-security-policy') ?? '', /cdn\.paddle\.com/);
    const r = await fetch(`${t.url}/gift/redeem?code=AIM-AAAA-BBBB-CCCC`);
    assert.equal(r.status, 200);
    const page = await r.text();
    assert.ok(page.includes('"code":"AIM-AAAA-BBBB-CCCC"'));
    const x = await fetch(`${t.url}/gift/redeem?code=${encodeURIComponent('</script><script>alert(1)</script>')}`);
    assert.ok(!(await x.text()).includes('</script><script>alert(1)'), 'the code never breaks out of its JSON');
  } finally { await t.close(); }
  const off = await startApp({ gifts: null });
  try { assert.equal((await fetch(`${off.url}/gift`)).status, 404); } finally { await off.close(); }
});

test('POST /gift/redeem: sign-in required; answers with a code clients can key on', async () => {
  const t = await startApp();
  try {
    await t.store.create(newGift('txn_h', ORDER, new Date(), 'AIM-AAAA-BBBB-CCCC'));
    const post = (auth: string | null, code: string) => fetch(`${t.url}/gift/redeem`, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify({ code }) });
    assert.equal((await post(null, 'AIM-AAAA-BBBB-CCCC')).status, 401);
    const bad = await post('eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1aWRfYW5hIn0.c2ln', 'AIM-ZZZZ-ZZZZ-ZZZZ');
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).code, 'invalid_code');
    const ok = await post('eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ1aWRfYW5hIn0.c2ln', 'AIM-AAAA-BBBB-CCCC');
    assert.equal(ok.status, 200);
    const j = await ok.json();
    assert.equal(j.ok, true); assert.equal(j.months, 3);
    assert.deepEqual(t.promo.granted, ['uid_ana']);
  } finally { await t.close(); }
});

test('revenueCatPromo: creates the customer first, then grants three months; revoke', async () => {
  const calls: string[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? 'GET'} ${url}${init?.body ? ' ' + init.body : ''}`);
    if (url.endsWith('/promotional')) return new Response(JSON.stringify({ subscriber: { entitlements: { 'AimYear Pro': { expires_date: '2027-03-02T17:43:20Z' } } } }), { status: 201 });
    return new Response('{}', { status: url.includes('/subscribers/') ? 201 : 200 });
  }) as any;
  const p = revenueCatPromo(f, 'sk_fake', 'AimYear Pro', () => NOW);
  assert.equal(await p.grant('uid_ana'), '2027-03-02T17:43:20.000Z');
  assert.deepEqual(calls, [
    'GET https://api.revenuecat.com/v1/subscribers/uid_ana',
    'POST https://api.revenuecat.com/v1/subscribers/uid_ana/entitlements/AimYear%20Pro/promotional {"duration":"three_month"}',
  ]);
  await p.revoke('uid_ana');
  assert.equal(calls[2], 'POST https://api.revenuecat.com/v1/subscribers/uid_ana/entitlements/AimYear%20Pro/revoke_promotionals {}');
  await assert.rejects(revenueCatPromo(f, undefined, 'AimYear Pro').grant('uid_ana'), /no RevenueCat key/);
});

test('the postcard: ten pictures on disk, each with a text box inside it; a QR code of the redeem link', async () => {
  const { existsSync } = await import('node:fs');
  const { join } = await import('node:path');
  assert.equal(CARD_DESIGNS.length, 10);
  assert.equal(new Set(CARD_DESIGNS.map(d => d.id)).size, 10);
  for (const d of CARD_DESIGNS) {
    assert.ok(existsSync(join(CARD_DIR, `${d.id}.jpg`)) && existsSync(join(CARD_DIR, `${d.id}-thumb.jpg`)), `${d.id}: picture missing`);
    const [l, t, r, b] = d.box;
    assert.ok(0 <= l && l < r && r <= 1 && 0 <= t && t < b && b <= 1, `${d.id}: box`);
  }
  const rows = qrRows(redeemUrl(BASE, 'AIM-AAAA-BBBB-CCCC'));
  assert.ok(rows.length >= 21 && rows.length % 2 === 1);
  assert.ok(rows.every(r => r.length === rows.length && /^[01]+$/.test(r)));
  assert.deepEqual(qrRows(redeemUrl(BASE, 'AIM-AAAA-BBBB-CCCC')), rows, 'same link, same code');
});

test('buyer email: links the postcard, and the no-email case no longer says to forward the email', () => {
  const both = buyerEmail(newGift('txn_c1', ORDER, NOW, 'AIM-AAAA-BBBB-CCCC'), BASE, 'x@y');
  assert.ok(both.text.includes(cardUrl(BASE, 'AIM-AAAA-BBBB-CCCC')) && both.html.includes('Make it a postcard'));
  const self = buyerEmail(newGift('txn_c2', { ...ORDER, to_email: null }, NOW, 'AIM-AAAA-BBBB-CCCC'), BASE, 'x@y');
  assert.match(self.text, /Send Ana the postcard in any chat/);
  assert.doesNotMatch(self.text, /forward this email/);
});

test('GET /gift/card: the card for a known code (typed any way); 404 unknown, 410 refunded; the pictures', async () => {
  const t = await startApp();
  try {
    const g = newGift('txn_card01', { ...ORDER, to_name: '</script><b>Ana', message: 'Hi <img src=x onerror=alert(1)>' }, new Date(), 'AIM-AAAA-BBBB-CCCC');
    await t.store.create(g);
    const r = await fetch(`${t.url}/gift/card?code=aim-aaaa-bbbb-cccc&d=winter`);
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.ok(html.includes('"code":"AIM-AAAA-BBBB-CCCC"') && html.includes('"start":"winter"'));
    assert.ok(!html.includes('</script><b>Ana') && !html.includes('<img src=x'), 'the buyer\'s words never become HTML');
    const csp = r.headers.get('content-security-policy') ?? '';
    assert.match(csp, /script-src 'nonce-[^']+'/);
    assert.match(csp, /img-src 'self' blob:/);
    assert.ok(!csp.includes('unsafe-eval'));
    assert.equal((await fetch(`${t.url}/gift/card?code=AIM-ZZZZ-ZZZZ-ZZZZ`)).status, 404);
    assert.equal((await fetch(`${t.url}/gift/card`)).status, 404);
    await t.store.update(g.id, { status: 'void' });
    assert.equal((await fetch(`${t.url}/gift/card?code=AIM-AAAA-BBBB-CCCC`)).status, 410);
    const img = await fetch(`${t.url}/gift/cards/sunrise.jpg`);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/jpeg');
    assert.match(img.headers.get('cache-control') ?? '', /max-age=2592000/);
    assert.ok((await img.arrayBuffer()).byteLength > 100_000);
    assert.equal((await fetch(`${t.url}/gift/cards/nope.jpg`)).status, 404);
    assert.ok([403, 404].includes((await fetch(`${t.url}/gift/cards/..%2f..%2fpackage.json`)).status), 'no way out of the pictures folder');
  } finally { await t.close(); }
});
