import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { BatchResponse, Message, MulticastMessage } from 'firebase-admin/messaging';
import { createV4App } from '../src/v4/http.js';
import { MemoryPending } from '../src/v4/pending.js';
import { v4Tick } from '../src/v4/tick.js';
import { deviceId, morningPendingId, registerDevice, reminderAt, reportLive, standupPendingId, sundayPendingId, unregisterDevice, type PushDeps, type PushSender } from '../src/v4/push.js';
import { createPro } from '../src/pro.js';
import { FirestoreOAuthProvider } from '../src/oauth.js';
import { NOW, setup, sureJev } from './v4-fakes.js';

class FakeSender implements PushSender {
  multi: MulticastMessage[] = [];
  single: Message[] = [];
  gone = new Set<string>();
  async multicast(m: MulticastMessage): Promise<BatchResponse> {
    this.multi.push(m);
    const responses = m.tokens.map(t => this.gone.has(t) ? { success: false, error: Object.assign(new Error('gone'), { code: 'messaging/registration-token-not-registered' }) } : { success: true, messageId: 'm' });
    return { responses, successCount: responses.filter(r => r.success).length, failureCount: responses.filter(r => !r.success).length } as unknown as BatchResponse;
  }
  async send(m: Message) { this.single.push(m); return 'id'; }
}

function world(isPro = true) {
  const sender = new FakeSender();
  const pending = new MemoryPending();
  const deps: PushDeps = { sender, pending };
  const { syncTimer } = PUSH;
  const s = setup({ jev: sureJev(), isPro, onTimer: svc => syncTimer(svc, deps) });
  return { ...s, sender, pending, deps };
}
const PUSH = await import('../src/v4/push.js');
const tickDeps = (w: ReturnType<typeof world>) => ({ pending: w.pending, serviceFor: () => w.svc, posting: { clients: {} as any, pending: w.pending }, weekly: () => { throw new Error('no email in tests'); }, push: () => w.deps });

test('reminders: a stand-up at the end of each 25-minute block up to 3 hours, then the stop reminder every hour, until 8 hours', () => {
  assert.deepEqual([1, 2, 7, 8, 9].map(reminderAt), [25, 50, 175, 235, 295]);
});

test('timer: start shows on every phone (Live Activity start, Android data) and queues the stand-up; stop ends it and drops it', async () => {
  const w = world();
  await registerDevice(w.svc, w.deps, { token: 'ios-token-1', platform: 'ios', live_start_token: 'start-1' }, NOW);
  await registerDevice(w.svc, w.deps, { token: 'android-token-1', platform: 'android' }, NOW);
  assert.ok(w.pending.items.get(morningPendingId('u1')), 'the morning nudge is queued once a device exists');
  assert.ok(w.pending.items.get(sundayPendingId('u1')));
  w.sender.multi = []; w.sender.single = [];
  const started = await w.svc.startWork({ what: 'Write the press page for aimyear.com' }) as any;
  assert.equal(started.result, 'done');
  const live = w.sender.single.find(m => (m as any).apns?.payload?.aps?.event === 'start') as any;
  assert.ok(live, 'push-to-start');
  assert.equal(live.apns.liveActivityToken, 'start-1');
  assert.equal(live.apns.payload.aps['content-state'].task, 'Write the press page for aimyear.com');
  assert.equal(live.apns.payload.aps['attributes-type'], 'AimTimerAttributes');
  const android = w.sender.multi.find(m => m.data?.kind === 'timer')!;
  assert.deepEqual(android.tokens, ['android-token-1']);
  assert.equal(android.data!.running, '1');
  assert.equal(android.notification, undefined, 'a data message: the app draws the ongoing notification');
  const st = w.pending.items.get(standupPendingId('u1'))!;
  assert.equal(st.due_at, new Date(NOW.getTime() + 25 * 60_000).toISOString());
  // The phone reports its activity token: updates go to it.
  await reportLive(w.svc, w.deps, 'ios-token-1', { activity_token: 'act-1' }, NOW);
  w.sender.single = []; w.sender.multi = [];
  w.setNow(new Date(NOW.getTime() + 40 * 60_000));
  const stop = await w.svc.stopWork({ what: 'Wrote and published the press page: one paragraph, three screenshots, my story' }) as any;
  assert.ok(['done', 'done_with_changes'].includes(stop.result), stop.speak);
  assert.equal((w.sender.single[0] as any).apns.payload.aps.event, 'end');
  assert.equal(w.sender.multi.find(m => m.data?.kind === 'timer')!.data!.running, '0');
  assert.equal(w.pending.items.has(standupPendingId('u1')), false);
  assert.equal((await w.store.listDevices()).find(d => d.platform === 'ios')!.live_token, null);
});

test('tick: the stand-up goes to every device and the next is queued; a run that ended sends nothing', async () => {
  const w = world();
  await registerDevice(w.svc, w.deps, { token: 'ios-token-1', platform: 'ios' }, NOW);
  await w.svc.startWork({ what: 'Pitch three resolution-app roundup authors' });
  w.pending.items.delete(morningPendingId('u1')); w.pending.items.delete(sundayPendingId('u1'));
  w.sender.multi = [];
  const at = new Date(NOW.getTime() + 25 * 60_000);
  const r = await v4Tick(tickDeps(w), at);
  assert.equal(r.pushes.sent, 1);
  const m = w.sender.multi[0];
  assert.equal(m.notification!.title, 'Stand up');
  assert.match(m.notification!.body!, /25 minutes on "Pitch three/);
  assert.equal(m.data!.kind, 'standup');
  assert.equal(w.pending.items.get(standupPendingId('u1'))!.due_at, new Date(NOW.getTime() + 50 * 60_000).toISOString());
  // Late in the run the reminder asks to stop.
  const late = new Date(NOW.getTime() + 235 * 60_000);
  await w.pending.save({ ...w.pending.items.get(standupPendingId('u1'))!, ref: `${NOW.toISOString()}#8`, due_at: late.toISOString() });
  w.sender.multi = [];
  await v4Tick(tickDeps(w), late);
  assert.equal(w.sender.multi[0].notification!.title, 'Still working?');
  assert.equal(w.sender.multi[0].data!.kind, 'stop_reminder');
  // The timer stopped but a stale reminder is still queued: nothing is sent.
  w.setNow(new Date(NOW.getTime() + 240 * 60_000));
  await w.svc.stopWork({ what: 'Sent the three roundup pitches to Digital Trends, Techlicious and The Muse' });
  await w.pending.save({ id: standupPendingId('u1'), uid: 'u1', kind: 'standup', ref: `${NOW.toISOString()}#9`, due_at: late.toISOString() });
  w.sender.multi = [];
  const after = await v4Tick(tickDeps(w), new Date(NOW.getTime() + 300 * 60_000));
  assert.equal(after.pushes.skipped, 1);
  assert.equal(w.sender.multi.length, 0);
});

test('nudges: the morning step, then nothing more that day; the Sunday verdict; Free gets nothing', async () => {
  const w = world();
  w.store.setSteps([{ id: 's1', title: 'Pitch the Digital Trends roundup author', status: 'todo' }]);
  await registerDevice(w.svc, w.deps, { token: 'android-token-1', platform: 'android' }, NOW);
  w.pending.items.delete(standupPendingId('u1'));
  const morning = w.pending.items.get(morningPendingId('u1'))!;
  // NOW is Wednesday 2026-12-09 16:00 in Madrid: the next morning is Thursday 08:00 (07:00Z).
  assert.equal(morning.due_at, '2026-12-10T07:00:00.000Z');
  w.sender.multi = [];
  const thu = new Date('2026-12-10T07:00:30Z');
  w.setNow(thu);
  await v4Tick(tickDeps(w), thu);
  const sent = w.sender.multi.filter(m => m.data?.kind === 'morning');
  assert.equal(sent.length, 1, 'the morning step was pushed');
  {
    assert.equal(sent[0].notification!.title, 'Push this first');
    assert.equal(sent[0].notification!.body, 'Pitch the Digital Trends roundup author');
    // Tomorrow's morning push replaces this one on the phone instead of piling up.
    assert.equal(sent[0].apns!.headers!['apns-collapse-id'], 'aimyear-morning');
    assert.equal(sent[0].android!.notification!.tag, 'aimyear-morning');
    // A second nudge the same day is held back.
    await w.pending.save({ id: sundayPendingId('u1'), uid: 'u1', kind: 'sunday_verdict', ref: '2026-12-10', due_at: thu.toISOString() });
    w.sender.multi = [];
    await v4Tick(tickDeps(w), new Date('2026-12-10T08:00:00Z'));
    assert.equal(w.sender.multi.length, 0, 'one nudge a day');
  }
  assert.equal(w.pending.items.get(morningPendingId('u1'))!.due_at, '2026-12-11T07:00:00.000Z', 're-armed for Friday');
  // Sunday 19:00 Madrid: the verdict.
  const sun = new Date('2026-12-13T18:00:30Z');
  w.setNow(sun);
  await w.pending.save({ id: sundayPendingId('u1'), uid: 'u1', kind: 'sunday_verdict', ref: '2026-12-13', due_at: '2026-12-13T18:00:00.000Z' });
  w.sender.multi = [];
  await v4Tick(tickDeps(w), sun);
  const v = w.sender.multi.find(m => m.data?.kind === 'sunday_verdict')!;
  assert.ok(v, 'the Sunday verdict');
  assert.match(v.notification!.body!, /of 4 days toward the aim this week/);
  assert.equal(v.apns!.headers!['apns-collapse-id'], 'aimyear-week');
  // Free: no pushes even with a device left over.
  const f = world(false);
  await f.store.saveDevice({ id: deviceId('x-token-123'), token: 'x-token-123', platform: 'android' } as any);
  await f.pending.save({ id: morningPendingId('u1'), uid: 'u1', kind: 'morning', ref: '2026-12-10', due_at: thu.toISOString() });
  await v4Tick(tickDeps(f), thu);
  assert.equal(f.sender.multi.length, 0);
});

test('a token that is gone is dropped; unregistering the last device clears the queue', async () => {
  const w = world();
  await registerDevice(w.svc, w.deps, { token: 'android-gone-1', platform: 'android' }, NOW);
  await registerDevice(w.svc, w.deps, { token: 'android-good-1', platform: 'android' }, NOW);
  w.sender.gone.add('android-gone-1');
  await w.svc.startWork({ what: 'Record the one-minute project video' });
  assert.deepEqual((await w.store.listDevices()).map(d => d.token), ['android-good-1']);
  await unregisterDevice(w.svc, w.deps, 'android-good-1', NOW);
  assert.equal(w.pending.items.size, 0);
});

test('tick: an automatic WIP todo due hours ago is not posted; the weekly email is skipped while it is off', async () => {
  const w = world();
  const old = new Date(NOW.getTime() - 3 * 3600_000).toISOString();
  await w.store.saveAutoPost({ id: 'a1', key: 'k', project: null, hashtag: null, parts: ['x'], text: 'x', entries: [], status: 'queued', post_at: old, attempts: 0, post_id: null, url: null, error: null, created_at: old, updated_at: old });
  await w.pending.save({ id: 'auto-post-u1-a1', uid: 'u1', kind: 'auto_post', ref: 'a1', due_at: old });
  await w.pending.save({ id: 'weekly-review-u1', uid: 'u1', kind: 'weekly_review', ref: '2026-12-07', due_at: old });
  const r = await v4Tick(tickDeps(w), NOW);
  assert.equal(r.auto_posts.skipped, 1);
  assert.equal((await w.store.getAutoPost('a1'))!.status, 'cancelled');
  assert.equal(r.reviews.skipped, 1);
  assert.equal(r.errors, 0);
});

test('routes: /devices is the app\'s and Pro\'s; POST /tick needs the scheduler\'s token', async () => {
  const w = world();
  const proEnv: Record<string, string> = {};
  const pro = createPro({ env: proEnv, fetch: (async () => { throw new Error('no network'); }) as any, getStatus: async () => null, saveStatus: async () => {} });
  const verifyIdToken = async (t: string) => { if (t === 'eyJh.app-u1.sig') return { uid: 'u1', firebase: { sign_in_provider: 'google.com' } } as any; throw new Error('bad'); };
  let server!: Server;
  await new Promise<void>(resolve => {
    server = createV4App({ tokens: new Map([['tok', 'u1']]), baseUrl: new URL('http://localhost:1'), provider: new FirestoreOAuthProvider(new URL('http://localhost:1/mcp'), {} as any), serviceFor: () => w.svc, verifyIdToken, pro, push: w.deps, posting: { clients: {} as any, pending: w.pending }, verifyTick: async t => t === 'google-id-token', checkout: null, paddleWebhook: null }).listen(0, () => resolve());
  });
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const post = (path: string, auth: string | null, body: unknown) => fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body) });
  try {
    assert.equal((await post('/devices', 'tok', { token: 'ios-token-1', platform: 'ios' })).status, 403, 'an agent cannot register a device');
    const free = await post('/devices', 'eyJh.app-u1.sig', { token: 'ios-token-1', platform: 'ios' });
    assert.equal(free.status, 402);
    assert.equal((await free.json()).code, 'pro_required');
    assert.equal((await post('/devices', 'eyJh.app-u1.sig', { token: 'ios-token-1', platform: 'windows' })).status, 400);
    proEnv.AIMYEAR_PRO_UIDS = 'u1'; pro.forget('u1');
    const ok = await post('/devices', 'eyJh.app-u1.sig', { token: 'ios-token-1', platform: 'ios', live_start_token: 'start-1' });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, devices: 1 });
    const live = await post('/devices/live-activity', 'eyJh.app-u1.sig', { token: 'ios-token-1', activity_token: 'act-1' });
    assert.equal(live.status, 200);
    assert.equal((await live.json()).activity, true);
    assert.equal((await post('/devices/live-activity', 'eyJh.app-u1.sig', { token: 'unknown-token-1', activity_token: 'a' })).status, 404);
    assert.deepEqual(await (await post('/devices/unregister', 'eyJh.app-u1.sig', { token: 'ios-token-1' })).json(), { ok: true, devices: 0 });
    assert.equal((await post('/tick', null, {})).status, 401);
    assert.equal((await post('/tick', 'not-google', {})).status, 401);
    const t = await post('/tick', 'google-id-token', {});
    assert.equal(t.status, 200);
    assert.ok('pushes' in (await t.json()));
  } finally { await new Promise<void>(r => server.close(() => r())); }
});

test('get_brief queues nothing (it is read-only); an entry or a settings change queues the Sunday email and the nudges', async () => {
  const { armSchedules } = await import('../src/v4/weekly.js');
  const { reviewPendingId } = await import('../src/v4/pending.js');
  const pending = new MemoryPending();
  const s = setup({ jev: sureJev(), isPro: true,
    onEntry: async (_e, st, svc) => { await armSchedules(svc, pending, st, NOW); return null; },
    onSettings: async (st, svc) => { await armSchedules(svc, pending, st, NOW); } });
  await s.store.saveDevice({ id: deviceId('android-token-9'), token: 'android-token-9', platform: 'android' } as any);
  await s.svc.getBrief();
  assert.equal(pending.items.size, 0, 'get_brief wrote nothing to the queue');
  await s.svc.addEntry({ what: 'Emailed 3 founders from the waitlist; 1 replied' });
  assert.ok(pending.items.get(morningPendingId('u1')), 'the morning nudge is queued after an entry');
  assert.ok(pending.items.get(sundayPendingId('u1')), 'the Sunday verdict is queued');
  assert.ok(pending.items.get(reviewPendingId('u1')), 'the Sunday email is queued');
  pending.items.clear();
  await s.svc.setSettings({ weekly_review_email: false } as any);
  assert.ok(pending.items.get(morningPendingId('u1')), 'a settings change queues the nudges again');
  assert.equal(pending.items.get(reviewPendingId('u1')), undefined, 'the email stays off when turned off');
});

test('morning push: none on a day off or a day marked none; none when today\'s main step is done; a step ticked today is not pushed', async () => {
  const { V4Plans } = await import('../src/v4/plan.js');
  const thu = new Date('2026-12-10T07:00:30Z');
  const fresh = async () => {
    const w = world();
    w.store.setSteps([{ id: 's1', title: 'Submit the app to store review', status: 'todo' }, { id: 's2', title: 'Pitch the Digital Trends roundup author', status: 'todo' }]);
    await registerDevice(w.svc, w.deps, { token: 'android-token-1', platform: 'android' }, NOW);
    w.pending.items.delete(standupPendingId('u1')); w.pending.items.delete(sundayPendingId('u1'));
    w.sender.multi = [];
    return w;
  };
  const morning = (w: Awaited<ReturnType<typeof fresh>>) => w.sender.multi.filter(m => m.data?.kind === 'morning');

  // Thursday is a day off: nothing, and the next morning is queued.
  let w = await fresh();
  assert.equal((await w.svc.describeWeek({ days_off: ['thu', 'sat'] }) as any).result, 'done');
  w.setNow(thu);
  assert.match((await w.svc.getBrief() as any).speak, /Today is a day off/);
  await v4Tick(tickDeps(w), thu);
  assert.equal(morning(w).length, 0, 'no push on a day off');
  assert.equal(w.pending.items.get(morningPendingId('u1'))!.due_at, '2026-12-11T07:00:00.000Z', 're-armed for Friday');
  // describe_week with blocks only keeps the days off.
  await w.svc.describeWeek({ blocks: [{ days: ['mon'], kind: 'free', from: '09:00', to: '11:00' }] });
  assert.deepEqual((await w.store.getWeekShape())!.days_off, ['thu', 'sat']);

  // A day marked none.
  w = await fresh();
  w.setNow(new Date('2026-12-09T20:00:00Z'));
  await w.svc.describeDay({ date: '2026-12-10', level: 'none' });
  w.setNow(thu);
  await v4Tick(tickDeps(w), thu);
  assert.equal(morning(w).length, 0, 'no push on a day marked none');

  // Today's main step was done before 08:00: nothing to push first.
  w = await fresh();
  w.setNow(new Date('2026-12-10T03:58:00Z'));
  const plans = new V4Plans(w.svc);
  const set = await plans.setPlan({ items: [{ title: 'Submit the app to store review', main: true, step: 's1' } as any, { title: 'Pitch the Digital Trends roundup author', step: 's2' } as any] }) as any;
  assert.equal(set.result, 'done');
  const items = (await w.svc.getBrief() as any).plan.items;
  await plans.editPlanItem({ id: items.find((i: any) => i.main).id, done: true, what: 'sent the app to Google Play review' });
  w.setNow(thu);
  await v4Tick(tickDeps(w), thu);
  assert.equal(morning(w).length, 0, 'no push when the main step is done');

  // The main step is open, but the verdict's pick was ticked today: the open main step is pushed instead.
  w = await fresh();
  w.setNow(new Date('2026-12-10T03:58:00Z'));
  const p2 = new V4Plans(w.svc);
  await p2.setPlan({ items: [{ title: 'Pitch the Digital Trends roundup author', main: true, step: 's2' } as any, { title: 'Submit the app to store review', step: 's1' } as any] });
  const it2 = (await w.svc.getBrief() as any).plan.items;
  await p2.editPlanItem({ id: it2.find((i: any) => !i.main).id, done: true, what: 'sent the app to Google Play review' });
  w.setNow(thu);
  await v4Tick(tickDeps(w), thu);
  const sent = morning(w);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].notification!.body, 'Pitch the Digital Trends roundup author');
});
