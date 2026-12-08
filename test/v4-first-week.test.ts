/** Day 7: get_review period first_week, the week against the onboarding's "before" (rule verdict.first_week). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Entry } from '../src/v4/types.js';
import { FakeReviewer, NOW, setup, sureJev } from './v4-fakes.js';

const AIM_ARGS = { title: '15 paying customers for AimYear Pro', metric: 'paying customers', baseline: 0, target: 15, deadline: '2027-06-30' };
let n = 0;
const entry = (date: string, what: string, o: Partial<Entry> = {}): Entry => ({
  id: `e${++n}`, what, at: `${date}T10:00:00+01:00`, date, minutes: null, ended_at: null, toward_aim: true, hard: false, step: null,
  project: null, area: null, judged_by: 'jev', rationale: null, source: 'added', created_at: `${date}T10:00:00Z`, updated_at: `${date}T10:00:00Z`, ...o,
});
const verdictOut = { words: 'Five days toward the aim against one the week before, and two hard entries where there were none for months. Nothing came back yet.', step_id: null, idea_id: null, question: '', why: 'The offer has been sent; the replies decide the next step.' };

async function week(o: { isPro?: boolean; reviewer?: FakeReviewer | null; start?: Date } = {}) {
  const s = setup({ aim: null, jev: sureJev(), isPro: o.isPro ?? false, reviewer: o.reviewer ?? null, now: o.start });
  await s.svc.setAim(AIM_ARGS); // day 1: Wednesday 2026-12-09
  await s.svc.setSettings({ onboarding: { reason: 'ideas', version: 2, source: null, before: { days_last_week: 1, hard_last_done: 'longer', open_ideas: 14, control: 2 } } });
  return s;
}

test('first_week: the 7 days from the aim next to the "before", the numbers and what came back', async () => {
  const reviewer = new FakeReviewer({ opus: () => verdictOut });
  const s = await week({ reviewer });
  for (const e of [
    entry('2026-12-09', 'Built the booking page and a price list; nothing came back yet'),
    entry('2026-12-10', 'Emailed the price list to 6 past clients', { hard: true }),
    entry('2026-12-11', 'Asked 2 clients on a call to try the booking page', { hard: true }),
    entry('2026-12-12', 'Wrote 3 posts about the booking page'),
    entry('2026-12-14', 'Fixed the calendar sync'),
    entry('2026-12-13', 'Family lunch', { toward_aim: false, hard: false, project: 'family' }),
    entry('2026-12-16', 'After the week: not counted'),
    entry('2026-12-08', 'Before the aim: not counted'),
  ]) s.store.entries.set(e.id, e);
  s.store.vault.set('i1', { id: 'i1', kind: 'idea', text: 'A referral discount', name: null, source: 'agent', stage: null, track: null, fit: '', placed_by: null, people: [], status: 'waiting', step: null, judged_by: 'code', created_at: '', updated_at: '' });
  await s.svc.setSettings({ onboarding: { control_after: 4 } });
  s.setNow(new Date('2026-12-15T12:00:00Z')); // day 7, Tuesday
  const r = await s.svc.getReview({ period: 'first_week' }) as any;
  assert.equal(r.result, 'done');
  const w = r.first_week;
  assert.equal(w.from, '2026-12-09');
  assert.equal(w.to, '2026-12-15');
  assert.equal(w.day, 7);
  assert.equal(w.ended, false);
  assert.deepEqual(w.days_toward_aim, { before: 1, week: 5 });
  assert.deepEqual(w.hard, { before_last_done: 'longer', week: 2, first_on: '2026-12-10' });
  assert.equal(w.came_back.entries.length, 5, 'only the week\'s entries toward the aim');
  assert.match(w.came_back.entries[0].what, /nothing came back yet/);
  assert.deepEqual(w.control, { before: 2, after: 4 });
  assert.deepEqual(w.by_reason, { reason: 'ideas', question: 'open_ideas', before: 14, week: 1 });
  assert.equal(r.facts.period, 'first_week');
  assert.equal(r.verdict.words, verdictOut.words, 'the free week gives the verdict');
  assert.equal(r.verdict.id, 'first-week', 'kept apart from the day\'s verdict');
  assert.match(r.speak, /5 days toward the aim, against 1 the week before: 4 more/);
  assert.match(r.speak, /In control of the week: 2 of 5 before, 4 now/);
  const opus = reviewer.calls.at(-1)!;
  assert.match(opus.system, /rule verdict\.first_week/);
  assert.match(opus.system, /No cheerleading/);
  assert.deepEqual((opus.input as any).first_week.days_toward_aim, { before: 1, week: 5 });
  assert.equal(s.store.reviews.get('2026-12-15'), undefined, 'the day\'s verdict is not overwritten');
});

test('first_week: a bad week is said as it was, and labelled behind, not "on track, too early"', async () => {
  const s = await week({ reviewer: null });
  s.store.entries.set('x', entry('2026-12-10', 'Polished the logo'));
  s.setNow(new Date('2026-12-15T12:00:00Z'));
  const r = await s.svc.getReview({ period: 'first_week' }) as any;
  assert.equal(r.verdict.label, 'behind');
  assert.deepEqual(r.verdict.reasons, ['week_short'], 'day 7 is in the next calendar week: last week was short');
  assert.equal(r.verdict.judged_by, 'code');
  assert.match(r.verdict.words, /1 day toward the aim, the same as the week before/);
  assert.match(r.verdict.words, /Nothing on the hard part \(before: last done longer ago\)/);
  assert.match(r.verdict.words, /No step done and the number did not move/);
  assert.doesNotMatch(r.verdict.words, /great|well done|good start|on track/i);
  // A first week inside one calendar week (Monday to Sunday) would be "on track, too early" by
  // the general rules; under the weekly target it is behind.
  const mon = await week({ reviewer: null, start: new Date('2026-12-07T09:00:00Z') });
  mon.store.entries.set('y', entry('2026-12-08', 'Emailed the price list to 6 past clients', { hard: true }));
  mon.setNow(new Date('2026-12-13T12:00:00Z'));
  const m = await mon.svc.getReview({ period: 'first_week' }) as any;
  assert.equal(m.first_week.day, 7);
  assert.equal(m.verdict.label, 'behind');
  assert.deepEqual(m.verdict.reasons, ['first_week_short']);
  assert.match(m.verdict.words, /the first week had fewer days toward the aim than the weekly target/);
  // Before day 7 the week is not over: the label stands.
  mon.setNow(new Date('2026-12-09T12:00:00Z'));
  const early = await mon.svc.getReview({ period: 'first_week' }) as any;
  assert.equal(early.first_week.day, 3);
  assert.equal(early.verdict.label, 'on_track');
  assert.deepEqual(early.verdict.reasons, ['first_week']);
  const full = await week({ reviewer: null, start: new Date('2026-12-07T09:00:00Z') });
  for (const d of ['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10']) full.store.entries.set(d, entry(d, `Called 2 clients about the price on ${d}`, { hard: true }));
  full.setNow(new Date('2026-12-13T12:00:00Z'));
  const f = await full.svc.getReview({ period: 'first_week' }) as any;
  assert.equal(f.verdict.label, 'on_track');
  assert.deepEqual(f.verdict.reasons, ['first_week']);
  assert.match(f.verdict.words, /4 days toward the aim, against 1 the week before: 3 more/);
});

test('first_week after the week, without Pro: the verdict is made once, late, then the same one again; never a new one', async () => {
  const reviewer = new FakeReviewer({ opus: () => verdictOut });
  const s = await week({ reviewer });
  s.setNow(new Date('2026-12-17T12:00:00Z'));
  assert.equal((await s.svc.getReview({}) as any).pro_required, true, 'other verdicts: Pro');
  const r = await s.svc.getReview({ period: 'first_week' }) as any;
  assert.equal(r.first_week.ended, true);
  assert.equal(r.first_week.day, 7);
  assert.deepEqual(r.first_week.days_toward_aim, { before: 1, week: 0 });
  assert.equal(r.pro_required, undefined);
  assert.equal(r.late_verdict, true);
  assert.equal(r.verdict.words, verdictOut.words);
  assert.equal(reviewer.calls.length, 1);
  assert.equal(s.store.lateVerdictAt, '2026-12-17T12:00:00.000Z');
  // An entry later changes nothing: the stored one comes back, no new model call.
  s.store.entries.set('late', entry('2026-12-16', 'Called 2 clients', { hard: true }));
  s.setNow(new Date('2026-12-20T12:00:00Z'));
  const again = await s.svc.getReview({ period: 'first_week' }) as any;
  assert.equal(again.late_verdict, true);
  assert.deepEqual(again.verdict, r.verdict);
  assert.equal(reviewer.calls.length, 1, 'never a new one');
  // Nothing stored but the one already taken (a delete, a race): as without Pro.
  s.store.reviews.delete('first-week');
  const gone = await s.svc.getReview({ period: 'first_week' }) as any;
  assert.equal(gone.pro_required, true);
  assert.equal(gone.verdict, null);
});

test('first_week after the week: the verdict seen on day 7 is the one given again, and spends nothing', async () => {
  const reviewer = new FakeReviewer({ opus: () => verdictOut });
  const s = await week({ reviewer });
  s.setNow(new Date('2026-12-15T12:00:00Z'));
  const day7 = await s.svc.getReview({ period: 'first_week' }) as any;
  assert.equal(day7.late_verdict, undefined);
  s.setNow(new Date('2026-12-18T12:00:00Z'));
  const later = await s.svc.getReview({ period: 'first_week' }) as any;
  assert.deepEqual(later.verdict, day7.verdict);
  assert.equal(later.late_verdict, true);
  assert.equal(reviewer.calls.length, 1);
  assert.equal(s.store.lateVerdictAt, null);
  // Real Pro after the week: a fresh one, as for any Pro answer.
  const pro = await week({ isPro: true, reviewer: new FakeReviewer({ opus: () => verdictOut }) });
  pro.setNow(new Date('2026-12-17T12:00:00Z'));
  const p = await pro.svc.getReview({ period: 'first_week' }) as any;
  assert.ok(p.verdict);
  assert.equal(p.late_verdict, undefined);
});

test('first_week: no aim, refused; without onboarding answers there is no "before"', async () => {
  const none = setup({ aim: null, jev: sureJev() });
  assert.equal((await none.svc.getReview({ period: 'first_week' }) as any).code, 'no_aim');
  const s = setup({ aim: null, jev: sureJev(), isPro: true });
  await s.svc.setAim(AIM_ARGS);
  s.setNow(new Date(NOW.getTime() + 3 * 86400_000));
  const r = await s.svc.getReview({ period: 'first_week' }) as any;
  assert.equal(r.first_week.from, '2026-12-09');
  assert.equal(r.first_week.day, 4);
  assert.equal(r.first_week.before, null);
  assert.deepEqual(r.first_week.days_toward_aim, { before: null, week: 0 });
  assert.equal(r.first_week.by_reason, null);
});
