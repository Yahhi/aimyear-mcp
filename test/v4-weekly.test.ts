import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { EmailMessage } from '../src/review/deliver.js';
import { MemoryPending } from '../src/v4/pending.js';
import { v4Tick } from '../src/v4/tick.js';
import { armWeeklyReview, deliverWeekly, type WeeklyDeps } from '../src/v4/weekly.js';
import { FakeReviewer, setup, sureJev } from './v4-fakes.js';
import type { NetworkClient } from '../src/social/clients.js';
import { V4Posting } from '../src/v4/posting.js';

before(() => { process.env.AIMYEAR_SOCIAL_KEY = randomBytes(32).toString('base64'); });

const SUNDAY_EVENING = new Date('2026-12-13T18:30:00Z'); // 19:30 in Madrid

function world(o: { isPro?: boolean; fail?: boolean } = {}) {
  const reviewer = new FakeReviewer({ opus: () => ({ words: 'One day toward the aim this week.', step_id: null, idea_id: null, question: '', why: '' }) });
  const s = setup({ jev: sureJev(), reviewer, isPro: o.isPro ?? true });
  const pending = new MemoryPending();
  const mails: EmailMessage[] = [];
  const deps: WeeklyDeps = {
    serviceFor: () => s.svc, pending, isPro: async () => o.isPro ?? true, emailOf: async () => 'val@example.test',
    sender: { send: async m => { if (o.fail) throw Object.assign(new Error('x'), { name: 'Throttling' }); mails.push(m); return { messageId: `m${mails.length}` }; } },
    baseUrl: new URL('https://mcp.aimyear.test'), key: Buffer.from('u'.repeat(32)), from: 'AimYear <review@aimyear.com>',
  };
  return { ...s, pending, mails, deps };
}

test('armed for Sunday 19:00 local; turning the email off drops it', async () => {
  const w = world();
  const due = await armWeeklyReview(w.svc, w.pending, await w.svc.settings(), new Date('2026-12-09T15:00:00Z'));
  assert.equal(due, '2026-12-13T18:00:00.000Z');
  assert.equal(w.pending.items.size, 1);
  await armWeeklyReview(w.svc, w.pending, { ...(await w.svc.settings()), weekly_review_email: false }, new Date());
  assert.equal(w.pending.items.size, 0);
});

test('the Sunday email: the week\'s facts and the verdict, once per week, with a one-click unsubscribe', async () => {
  const w = world();
  w.setNow(new Date('2026-12-09T10:00:00Z'));
  await w.svc.addEntry({ what: 'emailed 3 founders about a pilot; 1 replied' });
  w.setNow(SUNDAY_EVENING);
  await armWeeklyReview(w.svc, w.pending, await w.svc.settings(), new Date('2026-12-09T15:00:00Z'));
  const r = await v4Tick({ pending: w.pending, serviceFor: () => w.svc, posting: { clients: {} as any, pending: w.pending }, weekly: () => w.deps, emailOn: true }, SUNDAY_EVENING);
  assert.equal(r.reviews.sent, 1);
  const m = w.mails[0];
  assert.match(m.subject, /^On track: 1 of 4 days toward "15 paying/);
  assert.match(m.text, /On track\. One day toward the aim this week\./);
  assert.match(m.headers['List-Unsubscribe'], /^<https:\/\/mcp\.aimyear\.test\/email\/unsubscribe\?t=/);
  assert.equal(w.store.emails.get('2026-12-07')?.status, 'sent');
  assert.equal([...w.pending.items.values()][0].due_at, '2026-12-20T18:00:00.000Z', 'next Sunday queued');
  // A second run the same week sends nothing.
  const again = await deliverWeekly({ id: 'x', uid: 'u1', kind: 'weekly_review', ref: '', due_at: '' }, w.deps, SUNDAY_EVENING);
  assert.match(again.reason!, /already sent/);
  assert.equal(w.mails.length, 1);
});

test('no email without Pro, or when off; a refused send is tried again that evening', async () => {
  const free = world({ isPro: false });
  free.setNow(SUNDAY_EVENING);
  assert.equal((await deliverWeekly({ id: 'x', uid: 'u1', kind: 'weekly_review', ref: '', due_at: '' }, free.deps, SUNDAY_EVENING)).reason, 'not Pro');
  const off = world();
  off.setNow(SUNDAY_EVENING);
  await off.svc.setSettings({ weekly_review_email: false });
  assert.equal((await deliverWeekly({ id: 'x', uid: 'u1', kind: 'weekly_review', ref: '', due_at: '' }, off.deps, SUNDAY_EVENING)).reason, 'weekly review email is off');
  const failing = world({ fail: true });
  failing.setNow(SUNDAY_EVENING);
  const r = await deliverWeekly({ id: 'weekly-review-u1', uid: 'u1', kind: 'weekly_review', ref: '', due_at: '' }, failing.deps, SUNDAY_EVENING);
  assert.equal(r.failed, 1);
  assert.equal(r.continued, '2026-12-13T18:45:00.000Z');
  assert.equal(failing.store.emails.get('2026-12-07')?.status, 'failed');
});

test('/tick sends a due automatic WIP todo and leaves one not yet due', async () => {
  const s = setup({ jev: sureJev(), isPro: true });
  const pending = new MemoryPending();
  const posted: string[] = [];
  const wip: NetworkClient = { open: async () => ({ handle: 'val', recent: async () => [], post: async (t: string) => { posted.push(t); return { id: 'p1' }; } }) };
  const posting = { clients: { wip, bluesky: wip }, pending };
  const p = new V4Posting(s.svc, posting);
  await p.connect({ network: 'wip', api_key: 'k' });
  await s.svc.setSettings({ public_work: { aim: true, aim_hashtag: 'aimyear', projects: [] } });
  const e = (await s.svc.addEntry({ what: 'called 2 founders from the waitlist; both want a demo' }) as any).entry;
  await p.onEntry(s.store.entries.get(e.id)!, await s.svc.settings());
  const deps = { pending, serviceFor: () => s.svc, posting, weekly: () => { throw new Error('not due'); } };
  let r = await v4Tick(deps, new Date('2026-12-09T15:05:00Z'));
  assert.equal(r.auto_posts.posted, 0);
  r = await v4Tick(deps, new Date('2026-12-09T15:11:00Z'));
  assert.equal(r.auto_posts.posted, 1);
  assert.deepEqual(posted, ['Called 2 founders from the waitlist; both want a demo. #aimyear']);
});
