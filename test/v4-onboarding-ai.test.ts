import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createV4App, onboardingQuotaFromEnv } from '../src/v4/http.js';
import { FirestoreOAuthProvider } from '../src/oauth.js';
import { call, rpc } from './helpers.js';
import { setup, sureJev } from './v4-fakes.js';

const toolJson = (r: { json: any }) => JSON.parse(r.json.result.content[0].text);

test('onboarding allowance: reasoned answers without Pro up to the limit, then pro_required as for anyone without Pro', async () => {
  const s = setup({ jev: sureJev(), isPro: false });
  const plain = await s.svc.getReview({}) as any;
  assert.equal(plain.pro_required, true, 'outside onboarding: Pro only');
  assert.equal(s.store.onboardingAiUsed, 0);
  const ob = s.svc.withOnboarding(2);
  for (let i = 1; i <= 2; i++) {
    const r = await ob.getReview({}) as any;
    assert.equal(r.pro_required, undefined, `answer ${i} is within the allowance`);
    assert.ok(r.verdict?.label, 'a full verdict');
    assert.equal(s.store.onboardingAiUsed, i);
  }
  const over = await ob.getReview({}) as any;
  assert.equal(over.pro_required, true);
  assert.equal(over.feature, 'verdict');
  assert.equal(over.verdict, null);
  const brief = await ob.getBrief() as any;
  assert.deepEqual(brief.pro_required, ['verdict', 'push_first']);
  assert.equal(s.store.onboardingAiUsed, 2, 'used up stays at the limit');
});

test('onboarding allowance: Pro never touches it; 0 turns it off', async () => {
  const pro = setup({ jev: sureJev(), isPro: true });
  assert.ok((await pro.svc.withOnboarding(5).getReview({}) as any).verdict);
  assert.equal(pro.store.onboardingAiUsed, 0);
  const off = setup({ jev: sureJev(), isPro: false });
  assert.equal((await off.svc.withOnboarding(0).getReview({}) as any).pro_required, true);
});

test('V4_ONBOARDING_AI_QUOTA: a whole number, else 30', () => {
  assert.equal(onboardingQuotaFromEnv({}), 30);
  assert.equal(onboardingQuotaFromEnv({ V4_ONBOARDING_AI_QUOTA: '100' }), 100);
  assert.equal(onboardingQuotaFromEnv({ V4_ONBOARDING_AI_QUOTA: '0' }), 0);
  assert.equal(onboardingQuotaFromEnv({ V4_ONBOARDING_AI_QUOTA: 'lots' }), 30);
  assert.equal(onboardingQuotaFromEnv({ V4_ONBOARDING_AI_QUOTA: '-3' }), 30);
});

test('x-aimyear-context: onboarding counts only with the app\'s Firebase sign-in, never for an agent', async () => {
  const s = setup({ jev: sureJev(), isPro: false });
  const verifyIdToken = async (t: string) => { if (t === 'eyJh.app-u1.sig') return { uid: 'u1', firebase: { sign_in_provider: 'google.com' } } as any; throw new Error('bad'); };
  let server!: Server;
  await new Promise<void>(resolve => {
    server = createV4App({ tokens: new Map([['tok', 'u1']]), baseUrl: new URL('http://localhost:1'), provider: new FirestoreOAuthProvider(new URL('http://localhost:1/mcp'), {} as any), serviceFor: () => s.svc, verifyIdToken, onboardingQuota: 1, checkout: null, paddleWebhook: null }).listen(0, () => resolve());
  });
  const url = `http://localhost:${(server.address() as AddressInfo).port}/mcp`;
  const review = (bearer: string, extra: Record<string, string> = {}) => rpc(url, call(1, 'tools/call', { name: 'get_review', arguments: {} }), { authorization: `Bearer ${bearer}`, ...extra });
  try {
    assert.equal(toolJson(await review('tok', { 'x-aimyear-context': 'onboarding' })).pro_required, true, 'an agent token gets no allowance');
    assert.equal(toolJson(await review('eyJh.app-u1.sig')).pro_required, true, 'the app outside onboarding: Pro only');
    assert.equal(s.store.onboardingAiUsed, 0);
    const ok = toolJson(await review('eyJh.app-u1.sig', { 'x-aimyear-context': 'onboarding' }));
    assert.equal(ok.pro_required, undefined);
    assert.ok(ok.verdict?.label);
    assert.equal(s.store.onboardingAiUsed, 1);
    assert.equal(toolJson(await review('eyJh.app-u1.sig', { 'x-aimyear-context': 'onboarding' })).pro_required, true, 'used up: the paywall');
  } finally { await new Promise<void>(r => server.close(() => r())); }
});
