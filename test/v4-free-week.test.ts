/** The free first week (docs/pricing.md 2026-12-08) and the onboarding's "before" on the account. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { BatchResponse, Message, MulticastMessage } from 'firebase-admin/messaging';
import { createV4App } from '../src/v4/http.js';
import { createPro } from '../src/pro.js';
import { FirestoreOAuthProvider } from '../src/oauth.js';
import { freeWeekStart, freeWeekView } from '../src/v4/free-week.js';
import { MemoryPending } from '../src/v4/pending.js';
import { registerDevice, syncTimer, type PushDeps, type PushSender } from '../src/v4/push.js';
import { call, rpc } from './helpers.js';
import { AIM, FakeReviewer, NOW, setup, sureJev } from './v4-fakes.js';

const AIM_ARGS = { title: '15 paying customers for AimYear Pro', metric: 'paying customers', baseline: 0, target: 15, deadline: '2027-06-30' };
const DAY = 86400_000;
const toolJson = (r: { json: any }) => JSON.parse(r.json.result.content[0].text);

test('the week: day 1 is the local day the aim was set, it ends at the midnight that starts day 8', () => {
  // 2026-12-09 23:30 in Madrid is 22:30Z.
  const w = freeWeekStart(new Date('2026-12-09T22:30:00Z'), 'Europe/Madrid');
  assert.equal(w.start_date, '2026-12-09');
  assert.deepEqual(freeWeekView(w, new Date('2026-12-09T22:40:00Z')), { started_at: '2026-12-09T22:30:00.000Z', ends_at: '2026-12-15T23:00:00.000Z', day: 1, ended: false });
  assert.equal(freeWeekView(w, new Date('2026-12-09T23:10:00Z')).day, 2, 'past local midnight: day 2');
  assert.equal(freeWeekView(w, new Date('2026-12-15T22:59:00Z')).day, 7);
  assert.deepEqual(freeWeekView(w, new Date('2026-12-15T23:00:00Z')), { started_at: '2026-12-09T22:30:00.000Z', ends_at: '2026-12-15T23:00:00.000Z', day: 7, ended: true });
});

test('free week: the first saved aim starts it once, whoever saved it; Pro answers for 7 days, then exactly as without Pro', async () => {
  const s = setup({ aim: null, jev: sureJev(), isPro: false });
  assert.equal((await s.svc.getReview({}) as any).pro_required, true, 'no aim, no week');
  // The first aim, from the app or an agent alike: day 1.
  const set = await s.svc.setAim(AIM_ARGS) as any;
  assert.equal(set.result, 'done');
  assert.equal(set.free_week.day, 1);
  assert.equal(s.store.freeWeek!.start_date, '2026-12-09');
  // Changing or replacing the aim never restarts it.
  s.setNow(new Date(NOW.getTime() + 2 * DAY));
  const again = await s.svc.setAim({ ...AIM_ARGS, title: '20 paying customers for AimYear Pro', target: 20 }) as any;
  assert.equal(again.free_week, undefined);
  assert.equal(s.store.freeWeek!.start_date, '2026-12-09');
  // During the week: reasoned answers for the app and for an agent's token alike, without touching the onboarding allowance.
  const review = await s.svc.getReview({}) as any;
  assert.equal(review.pro_required, undefined);
  assert.ok(review.verdict?.label);
  const brief = await s.svc.getBrief() as any;
  assert.equal(brief.access, 'free_week');
  assert.equal(brief.free_week.day, 3);
  assert.equal(brief.free_week.ended, false);
  assert.equal(brief.pro_required, undefined);
  assert.equal(s.store.onboardingAiUsed, 0);
  const settings = await s.svc.getSettings() as any;
  assert.equal(settings.access, 'free_week');
  assert.match(settings.speak, /Day 3 of 7 of the free first week/);
  // After the 7 days: as for anyone without Pro.
  s.setNow(new Date('2026-12-15T23:00:00Z'));
  const after = await s.svc.getReview({}) as any;
  assert.equal(after.pro_required, true);
  assert.equal(after.feature, 'verdict');
  assert.equal(after.verdict, null);
  const late = await s.svc.getBrief() as any;
  assert.deepEqual(late.pro_required, ['verdict', 'push_first']);
  assert.equal(late.access, 'free');
  assert.deepEqual(late.free_week, { started_at: NOW.toISOString(), ends_at: '2026-12-15T23:00:00.000Z', day: 7, ended: true });
  assert.equal(await s.svc.hasPro('u1'), false);
});

test('free week: an aim saved before 0.18.0 counts from its own first date; a later set_aim stores that date, never a new week', async () => {
  const old = setup({ jev: sureJev(), isPro: false, aim: { ...AIM, set_at: new Date(NOW.getTime() - 10 * DAY).toISOString() } });
  const b = await old.svc.getBrief() as any;
  assert.equal(b.access, 'free');
  assert.equal(b.free_week.ended, true);
  assert.deepEqual(b.pro_required, ['verdict', 'push_first']);
  assert.equal(old.store.freeWeek, null, 'a read writes nothing');
  await old.svc.setAim({ ...AIM_ARGS, title: '20 paying customers for AimYear Pro', target: 20 });
  assert.equal(old.store.freeWeek!.start_date, '2026-11-29', 'the aim\'s own first date, kept');
  assert.equal((await old.svc.getSettings() as any).access, 'free');
  const recent = setup({ jev: sureJev(), isPro: false, aim: { ...AIM, set_at: new Date(NOW.getTime() - 3 * DAY).toISOString() } });
  const r = await recent.svc.getSettings() as any;
  assert.equal(r.access, 'free_week');
  assert.equal(r.free_week.day, 4);
  assert.ok((await recent.svc.getReview({}) as any).verdict, 'the rest of its week has Pro');
});

test('free week: real Pro wins; an account that never started one is free with free_week null', async () => {
  const pro = setup({ aim: null, jev: sureJev(), isPro: true });
  await pro.svc.setAim(AIM_ARGS);
  const b = await pro.svc.getBrief() as any;
  assert.equal(b.access, 'pro');
  assert.equal(b.free_week.day, 1, 'the week is still shown, but real Pro is what counts');
  const none = setup({ jev: sureJev(), isPro: false, aim: null });
  const s = await none.svc.getSettings() as any;
  assert.equal(s.access, 'free');
  assert.equal(s.free_week, null);
});

class FakeSender implements PushSender {
  multi: MulticastMessage[] = [];
  single: Message[] = [];
  async multicast(m: MulticastMessage): Promise<BatchResponse> { this.multi.push(m); return { responses: m.tokens.map(() => ({ success: true })), successCount: m.tokens.length, failureCount: 0 } as unknown as BatchResponse; }
  async send(m: Message) { this.single.push(m); return 'id'; }
}

test('free week: the timer\'s pushes go out during the week and stop after it', async () => {
  const sender = new FakeSender();
  const deps: PushDeps = { sender, pending: new MemoryPending() };
  const s = setup({ aim: null, jev: sureJev(), isPro: false, onTimer: svc => syncTimer(svc, deps) });
  await s.svc.setAim(AIM_ARGS);
  await registerDevice(s.svc, deps, { token: 'android-token-1', platform: 'android' }, NOW);
  sender.multi = [];
  await s.svc.startWork({ what: 'Write the pilot offer' });
  assert.equal(sender.multi.filter(m => m.data?.kind === 'timer').length, 1, 'Android gets the timer');
  s.setNow(new Date('2026-12-16T09:00:00Z'));
  sender.multi = [];
  await s.svc.startWork({ what: 'Send the pilot offer to 3 companies' });
  assert.equal(sender.multi.length, 0, 'after the week: none, as without Pro');
});

test('free week over HTTP: an agent\'s set_aim starts it like the app\'s; POST /devices is open during the week, 402 after', async () => {
  const s = setup({ aim: null, jev: sureJev(), isPro: false });
  const pro = createPro({ env: {}, fetch: (async () => { throw new Error('no network'); }) as any, getStatus: async () => null, saveStatus: async () => {} });
  const verifyIdToken = async (t: string) => { if (t === 'eyJh.app-u1.sig') return { uid: 'u1', firebase: { sign_in_provider: 'apple.com' } } as any; throw new Error('bad'); };
  const sender = new FakeSender();
  let server!: Server;
  await new Promise<void>(resolve => {
    server = createV4App({ tokens: new Map([['tok', 'u1']]), baseUrl: new URL('http://localhost:1'), provider: new FirestoreOAuthProvider(new URL('http://localhost:1/mcp'), {} as any), serviceFor: () => s.svc, verifyIdToken, pro, push: { sender, pending: new MemoryPending() }, posting: { clients: {} as any, pending: new MemoryPending() }, checkout: null, paddleWebhook: null }).listen(0, () => resolve());
  });
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const tool = (bearer: string, name: string, args: unknown) => rpc(`${base}/mcp`, call(1, 'tools/call', { name, arguments: args }), { authorization: `Bearer ${bearer}` });
  const device = () => fetch(`${base}/devices`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer eyJh.app-u1.sig' }, body: JSON.stringify({ token: 'ios-token-1', platform: 'ios' }) });
  try {
    assert.equal((await device()).status, 402, 'no aim, no free week yet');
    const r = toolJson(await tool('tok', 'set_aim', AIM_ARGS));
    assert.equal(r.result, 'done');
    assert.equal(r.free_week.day, 1, 'an agent\'s aim starts it too');
    assert.equal(toolJson(await tool('eyJh.app-u1.sig', 'set_aim', AIM_ARGS)).free_week, undefined, 'the app\'s later aim does not restart it');
    assert.equal((await device()).status, 200);
    const agentReview = toolJson(await tool('tok', 'get_review', {}));
    assert.ok(agentReview.verdict, 'the same account through an agent: the same Pro answers');
    s.setNow(new Date('2026-12-16T09:00:00Z'));
    const late = await device();
    assert.equal(late.status, 402);
    assert.equal((await late.json()).code, 'pro_required');
  } finally { await new Promise<void>(res => server.close(() => res())); }
});

test('onboarding: set_settings keeps reason, version, source and the "before", merged as answered; checked in code only, never by a model', async () => {
  const reviewer = new FakeReviewer({});
  const s = setup({ jev: sureJev(), reviewer });
  let r = await s.svc.setSettings({ onboarding: { reason: 'ideas', version: 2, source: 'onboarding-v2' } }) as any;
  assert.equal(r.result, 'done');
  r = await s.svc.setSettings({ onboarding: { before: { days_last_week: 1, hard_last_done: 'longer' } } }) as any;
  r = await s.svc.setSettings({ onboarding: { before: { open_ideas: 14, control: 2 } } }) as any;
  const got = (await s.svc.getSettings() as any).settings.onboarding;
  assert.equal(got.reason, 'ideas');
  assert.equal(got.version, 2);
  assert.equal(got.source, 'onboarding-v2');
  assert.deepEqual({ ...got.before, answered_at: undefined }, { days_last_week: 1, hard_last_done: 'longer', open_ideas: 14, control: 2, answered_at: undefined });
  r = await s.svc.setSettings({ onboarding: { control_after: 4 } }) as any;
  assert.equal(r.settings.onboarding.control_after, 4);
  assert.equal(r.settings.onboarding.before.control, 2, 'the "before" stays');
  assert.equal(r.settings.weekly_target, 4, 'other settings stay');
  // Day 7 seen on one device: kept on the account, and its first time stays.
  r = await s.svc.setSettings({ onboarding: { day7_seen: true } }) as any;
  assert.equal(r.settings.onboarding.day7_seen, true);
  const seenAt = r.settings.onboarding.day7_seen_at;
  assert.ok(seenAt);
  r = await s.svc.setSettings({ onboarding: { day7_seen: true } }) as any;
  assert.equal(r.settings.onboarding.day7_seen_at, seenAt, 'seen once, the first time kept');
  assert.equal(reviewer.calls.length, 0, 'no model saw the answers');
  // Types and ranges.
  const bad = async (onboarding: unknown, field: string) => {
    const x = await s.svc.setSettings({ onboarding } as any) as any;
    assert.equal(x.result, 'needs_changes', JSON.stringify(onboarding));
    assert.equal(x.requests[0].field, field);
  };
  await bad({ reason: 'bored' }, 'onboarding.reason');
  await bad({ version: 6 }, 'onboarding.version');
  await bad({ before: { days_last_week: 8 } }, 'onboarding.before.days_last_week');
  await bad({ before: { days_last_week: 1.5 } }, 'onboarding.before.days_last_week');
  await bad({ before: { hard_last_done: 'yesterday' } }, 'onboarding.before.hard_last_done');
  await bad({ before: { control: 0 } }, 'onboarding.before.control');
  await bad({ before: { free_hours_week: 200 } }, 'onboarding.before.free_hours_week');
  await bad({ before: { mood: 3 } }, 'onboarding.before.mood');
  await bad({ control_after: 9 }, 'onboarding.control_after');
  await bad({ day7_seen: false }, 'onboarding.day7_seen');
  await bad({ favourite: 'x' }, 'onboarding.favourite');
  assert.equal((await s.svc.getSettings() as any).settings.onboarding.control_after, 4, 'nothing wrong was saved');
});
