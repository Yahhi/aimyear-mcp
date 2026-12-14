/** Step 4: the verdict's label in code (rules verdict.*), the facts of a period, get_review and the verdict in get_brief (Pro). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expectedNow, judge, periodFacts, periodRange } from '../src/v4/review.js';
import { rules } from '../src/v4/rules.js';
import type { Entry, Path, Progress, V4Aim, VaultItem } from '../src/v4/types.js';
import { AIM, FakeReviewer, setup, sureJev } from './v4-fakes.js';

const TZ = 'Europe/Madrid';
const TODAY = '2026-12-09'; // a Wednesday; this week starts 2026-12-07
const S = rules().settings;
let n = 0;
const move = (date: string, o: Partial<Entry> = {}): Entry => ({ id: `e${n++}`, what: 'x', at: `${date}T10:00:00+01:00`, date, minutes: null, ended_at: null, toward_aim: true, hard: true, step: null, project: null, area: null, judged_by: 'jev', rationale: null, source: 'added', created_at: '', updated_at: '', ...o });
const weekOfMoves = (monday: string, days: number, o: Partial<Entry> = {}) => Array.from({ length: days }, (_, i) => move(new Date(Date.parse(`${monday}T12:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10), o));
const stage = (id: string, o: Partial<Path['stages'][number]> = {}): Path['stages'][number] => ({ id, track: null, title: `Stage ${id}`, kind: 'steps', metric: null, target: null, value: null, due: null, status: 'todo', done_note: null, stop_reason: null, ended_at: null, ...o });
const step = (id: string, st: string, o: Partial<Path['steps'][number]> = {}): Path['steps'][number] => ({ id, stage: st, title: `Step ${id}`, status: 'todo', hard: true, done_note: null, stop_reason: null, replaced_by: null, ended_at: null, ...o });
const PATH: Path = { tracks: [], stages: [stage('s1'), stage('s2')], steps: [step('a', 's1', { hard: false }), step('b', 's1'), step('c', 's2')], updated_at: '' };
const aim = (o: Partial<V4Aim> = {}): V4Aim => ({ ...AIM, value: 6, set_at: '2026-10-01T10:00:00Z', ...o });
const base = { today: TODAY, tz: TZ, aimStart: '2026-10-01', path: PATH, progress: [] as Progress[], vault: [] as VaultItem[], weeklyTarget: 4, settings: S };
// 15 by 2027-06-30 from 0 on 2026-10-01: about 3.8 expected by 2026-12-09.

test('on track: last week met the target, the number is on the line, no stage overdue', () => {
  const j = judge({ ...base, aim: aim(), entries: [...weekOfMoves('2026-11-30', 4), ...weekOfMoves('2026-11-23', 4), ...weekOfMoves('2026-11-16', 4)], progress: [{ id: 'p', target: 'aim', value: 6, date: '2026-12-01', note: null, at: '' }] });
  assert.equal(j.label, 'on_track');
  assert.deepEqual(j.reasons, ['fine']);
  assert.equal(j.fallback_step!.id, 'a', 'the next step of the current stage: path order wins over a later hard step');
});

test('behind: a short week, below the line, or a current stage past its due date; each said as a reason', () => {
  const full = [...weekOfMoves('2026-11-23', 4), ...weekOfMoves('2026-11-16', 4)];
  const moved: Progress[] = [{ id: 'p', target: 'aim', value: 6, date: '2026-12-01', note: null, at: '' }];
  assert.deepEqual(judge({ ...base, aim: aim(), entries: [...full, ...weekOfMoves('2026-11-30', 2)], progress: moved }).reasons, ['week_short']);
  assert.deepEqual(judge({ ...base, aim: aim({ value: 1 }), entries: [...full, ...weekOfMoves('2026-11-30', 4)], progress: moved }).reasons, ['below_line']);
  const overdue = { ...PATH, stages: [stage('s1', { due: '2026-12-01' }), stage('s2')] };
  const j = judge({ ...base, path: overdue, aim: aim(), entries: [...full, ...weekOfMoves('2026-11-30', 4)], progress: moved });
  assert.equal(j.label, 'behind');
  assert.deepEqual(j.reasons, ['stage_overdue']);
});

test('not working: effort in each of the last 3 full weeks and the number did not move', () => {
  const entries = [...weekOfMoves('2026-11-16', 2), ...weekOfMoves('2026-11-23', 1), ...weekOfMoves('2026-11-30', 3)];
  const idea: VaultItem = { id: 'i1', kind: 'idea', text: 'Sell to agencies instead of founders', name: null, source: 'agent', stage: null, track: null, fit: '', placed_by: null, people: [], status: 'waiting', step: null, judged_by: 'jev', created_at: '', updated_at: '' };
  const j = judge({ ...base, aim: aim({ value: 6 }), entries, progress: [{ id: 'p', target: 'aim', value: 6, date: '2026-11-01', note: null, at: '' }], vault: [idea] });
  assert.equal(j.label, 'not_working');
  assert.equal(j.track!.weeks, 3);
  assert.deepEqual(j.ideas.map(i => i.id), ['i1']);
  // The same effort with the number moving inside those weeks: not "not working".
  const moved = judge({ ...base, aim: aim({ value: 7 }), entries, progress: [{ id: 'p', target: 'aim', value: 6, date: '2026-11-01', note: null, at: '' }, { id: 'q', target: 'aim', value: 7, date: '2026-11-25', note: 'Ana paid', at: '' }] });
  assert.notEqual(moved.label, 'not_working');
  // A week without effort breaks it; so does an aim younger than 3 weeks.
  assert.notEqual(judge({ ...base, aim: aim(), entries: [...weekOfMoves('2026-11-16', 2), ...weekOfMoves('2026-11-30', 3)], progress: [] }).label, 'not_working');
  assert.notEqual(judge({ ...base, aim: aim({ set_at: '2026-11-25T10:00:00Z' }), aimStart: '2026-11-25', entries, progress: [] }).label, 'not_working');
});

test('not working is per track: only effort on a track\'s steps counts for it', () => {
  const path: Path = { tracks: [{ id: 't1', title: 'AimYear Pro', reach: 'r' }, { id: 't2', title: 'Worklore pilots', reach: 'r' }], stages: [stage('s1', { track: 't1' }), stage('s2', { track: 't2' })], steps: [step('a', 's1'), step('c', 's2')], updated_at: '' };
  const onT2 = [...weekOfMoves('2026-11-16', 1, { step: 'c' }), ...weekOfMoves('2026-11-23', 1, { step: 'c' }), ...weekOfMoves('2026-11-30', 1, { step: 'c' })];
  const j = judge({ ...base, path, aim: aim(), entries: onT2, progress: [{ id: 'p', target: 'aim', value: 6, date: '2026-11-01', note: null, at: '' }] });
  assert.equal(j.label, 'not_working');
  assert.equal(j.track!.title, 'Worklore pilots');
  assert.deepEqual(j.steps.map(s => s.id), ['c']);
});

test('the first week of an aim is on track: not enough record to judge', () => {
  const j = judge({ ...base, aim: aim({ value: 0, set_at: '2026-12-08T10:00:00Z' }), aimStart: '2026-12-08', entries: [], progress: [] });
  assert.equal(j.label, 'on_track');
  assert.deepEqual(j.reasons, ['too_early']);
});

test('period facts: hard share by entries, moves and sessions counted alike, months span their weeks', () => {
  const entries = [move('2026-12-07'), move('2026-12-08', { hard: false }), move('2026-12-08', { minutes: 30, ended_at: '2026-12-08T09:30:00Z', at: '2026-12-08T09:00:00Z' }), move('2026-12-09', { toward_aim: false })];
  const f = periodFacts({ period: 'week', date: TODAY, today: TODAY, tz: TZ, aim: aim(), path: PATH, entries, progress: [], weeklyTarget: 4, minSession: 2, quiet: true, aimStart: '2026-10-01' });
  assert.equal(f.days_toward_aim, 2);
  assert.equal(f.entries_toward_aim, 3);
  assert.equal(f.hard_share, 0.67);
  assert.equal(f.minutes_toward_aim, undefined, 'quiet: no minutes');
  assert.equal(f.aim!.expected_now, 3.8, '15 x 69 / 272 days');
  assert.deepEqual(periodRange('month', '2026-12-09'), { from: '2026-12-01', to: '2026-12-31' });
  const m = periodFacts({ period: 'month', date: TODAY, today: TODAY, tz: TZ, aim: aim(), path: PATH, entries, progress: [], weeklyTarget: 4, minSession: 2, quiet: false, aimStart: '2026-10-01' });
  assert.equal(m.weeks.length, 5);
  assert.equal(m.minutes_toward_aim, 30);
});

const VERDICT = (label: string) => ({ words: `Words for ${label}.`, step_id: null as string | null, idea_id: null as string | null, question: '', why: 'It is the hard part.' });

test('get_review: the facts are free; the verdict and push_first are Pro', async () => {
  const reviewer = new FakeReviewer({ opus: c => ({ ...VERDICT('x'), step_id: (c as any).input.steps[0]?.id ?? null }) });
  const free = setup({ jev: sureJev(), reviewer, isPro: false });
  await free.svc.setPath({ stages: [{ title: 'First stage of five', steps: [{ title: 'Email 10 people from the waitlist' }] }] });
  let r = await free.svc.getReview({}) as any;
  assert.equal(r.result, 'done');
  assert.equal(r.verdict, null);
  assert.equal(r.pro_required, true);
  assert.ok(r.facts);
  assert.equal(reviewer.calls.length, 0);

  const pro = setup({ jev: sureJev(), reviewer, isPro: true });
  pro.store.aim = { ...AIM, set_at: '2026-12-08T10:00:00Z' };
  await pro.svc.setPath({ stages: [{ title: 'First stage of five', steps: [{ title: 'Email 10 people from the waitlist' }] }] });
  r = await pro.svc.getReview({}) as any;
  assert.equal(r.verdict.label, 'on_track');
  assert.equal(r.verdict.judged_by, 'opus');
  assert.equal(r.verdict.push_first.step.title, 'Email 10 people from the waitlist');
  assert.match(r.speak, /Words for x\./);
  assert.ok(pro.store.reviews.has('2026-12-09'));
  assert.ok(pro.store.reviews.has('week-2026-12-07'));
  assert.equal(pro.log.records.at(-1)!.kind, 'reasoned:verdict');
});

test('the verdict: a step or idea the model made up is dropped; without a model the words come from code', async () => {
  const reviewer = new FakeReviewer({ opus: () => ({ ...VERDICT('x'), step_id: 'made-up' }) });
  const s = setup({ jev: sureJev(), reviewer, isPro: true });
  s.store.aim = { ...AIM, set_at: '2026-12-08T10:00:00Z' };
  await s.svc.setPath({ stages: [{ title: 'First stage of five', steps: [{ title: 'Email 10 people from the waitlist' }] }] });
  let r = await s.svc.getReview({}) as any;
  assert.equal(r.verdict.push_first.step.title, 'Email 10 people from the waitlist', 'the fallback, not the made-up id');
  (s.gate as any).deps.reviewer = null;
  r = await s.svc.getReview({}) as any;
  assert.equal(r.verdict.judged_by, 'code');
  assert.match(r.verdict.words, /On track \(the first week/);
});

test('get_brief: today\'s verdict, made once a day, with what to push first (Pro)', async () => {
  const reviewer = new FakeReviewer({ opus: c => ({ ...VERDICT('brief'), step_id: (c as any).input.steps[0]?.id ?? null }) });
  const s = setup({ jev: sureJev(), reviewer, isPro: true });
  s.store.aim = { ...AIM, set_at: '2026-12-08T10:00:00Z' };
  await s.svc.setPath({ stages: [{ title: 'First stage of five', steps: [{ title: 'Email 10 people from the waitlist' }] }] });
  const b1 = await s.svc.getBrief() as any;
  assert.equal(b1.verdict.label, 'on_track');
  assert.equal(b1.push_first.step.title, 'Email 10 people from the waitlist');
  // The label and its words only when asked (docs/app-data.md, 2026-12-09): the speak line pushes the step.
  assert.doesNotMatch(b1.speak, /Words for brief|Behind|On track/);
  assert.match(b1.speak, /Push first: "/);
  assert.equal(b1.verdict.words, "Words for brief.");
  const opusCalls = reviewer.tiers().filter(t => t === 'opus').length;
  await s.svc.getBrief();
  assert.equal(reviewer.tiers().filter(t => t === 'opus').length, opusCalls, 'the second brief of the day reuses the verdict');
  await s.svc.setPath({ stages: [{ id: b1.path.current[0].stage.id, title: 'First stage of five', steps: [{ id: b1.push_first.step.id, title: 'Email 10 people from the waitlist' }, { title: 'Call 3 people who replied' }] }] });
  await s.svc.getBrief();
  assert.equal(reviewer.tiers().filter(t => t === 'opus').length, opusCalls + 1, 'a changed path writes a new verdict the same day');
  const free = setup({ jev: sureJev(), isPro: false });
  const b2 = await free.svc.getBrief() as any;
  assert.equal(b2.verdict, null);
  assert.deepEqual(b2.pro_required, ['verdict', 'push_first']);
});

test('period all: the whole record behind the aim, from its first entry, with the entries from before the aim marked', () => {
  assert.deepEqual(periodRange('all', '2026-12-09', '2026-10-26'), { from: '2026-10-26', to: '2026-12-09' });
  assert.deepEqual(periodRange('all', '2026-12-09'), { from: '2026-12-09', to: '2026-12-09' });
  const entries = [move('2026-10-26', { what: 'Built the booking page. Came back: nothing yet', hard: false }), move('2026-11-16', { what: 'Posted in 2 groups. Came back: 11 likes, no sign-ups' }), move('2026-11-20', { toward_aim: false })];
  const f = periodFacts({ period: 'all', date: TODAY, today: TODAY, tz: TZ, aim: aim(), path: PATH, entries, progress: [], weeklyTarget: 4, minSession: 2, quiet: true, aimStart: '2026-12-08', allFrom: '2026-10-26' });
  assert.equal(f.entries_toward_aim, 2);
  assert.deepEqual(f.record!.map(e => [e.date, e.before_aim]), [['2026-10-26', true], ['2026-11-16', true]]);
});

test('get_review period all: a new aim with tries behind it is judged on them, never "too early" (rule verdict.record)', async () => {
  const reviewer = new FakeReviewer({ opus: c => ({ ...VERDICT('record'), step_id: (c as any).input.steps[0]?.id ?? null, idea_id: (c as any).input.ideas[0]?.id ?? null }) });
  const s = setup({ jev: sureJev(), reviewer, isPro: true });
  s.store.aim = { ...AIM, set_at: '2026-12-08T10:00:00Z' };
  await s.svc.setPath({ stages: [{ title: 'First stage of five', steps: [{ title: 'Call 5 salons and ask for a demo' }] }] });
  for (const e of [move('2026-10-26', { what: 'Built the booking page. Came back: nothing yet', hard: false }), move('2026-11-16', { what: 'Posted in 2 groomer groups. Came back: 11 likes, no sign-ups' })]) s.store.entries.set(e.id, e);
  s.store.vault.set('i1', { id: 'i1', kind: 'idea', text: 'Visit salons in person with a printed offer', name: null, source: 'agent', stage: null, track: null, fit: '', placed_by: null, people: [], status: 'waiting', step: null, judged_by: 'jev', created_at: '', updated_at: '' });

  const week = await s.svc.getReview({}) as any;
  assert.deepEqual(week.verdict.reasons, ['too_early'], 'the week alone has no entries');

  const r = await s.svc.getReview({ period: 'all' }) as any;
  assert.equal(r.facts.from, '2026-10-26');
  assert.equal(r.facts.record.length, 2);
  assert.match(r.speak, /^Since 2026-10-26: 2 entries toward the aim/);
  assert.equal(r.verdict.label, 'on_track');
  assert.deepEqual(r.verdict.reasons, ['past_record']);
  assert.equal(r.verdict.push_first.idea.text, 'Visit salons in person with a printed offer', 'an idea to try instead is a candidate outside not_working too');
  const call = reviewer.calls.at(-1) as any;
  assert.deepEqual(call.input.whole_record.entries.map((e: any) => e.before_aim), [true, true]);
  assert.match(call.system, /verdict\.record/);
  assert.match(call.system, /Never say the aim is too new/);

  (s.gate as any).deps.reviewer = null;
  const code = await s.svc.getReview({ period: 'all' }) as any;
  assert.doesNotMatch(code.verdict.words, /not enough record/);
  assert.match(code.verdict.words, /2 entries toward it since 2026-10-26/);
});

test('moves_from: no "below the line" before the number is expected to move; from then the line starts on that day', () => {
  const full = [...weekOfMoves('2026-11-23', 4), ...weekOfMoves('2026-11-16', 4), ...weekOfMoves('2026-11-30', 4)];
  const moved: Progress[] = [{ id: 'p', target: 'aim', value: 1, date: '2026-12-01', note: null, at: '' }];
  // Without it, 1 of 15 is below the line (about 3.8 expected by now).
  assert.deepEqual(judge({ ...base, aim: aim({ value: 1 }), entries: full, progress: moved }).reasons, ['below_line']);
  // The number starts moving after a launch on 2026-12-20: not behind on the number today.
  const before = judge({ ...base, aim: aim({ value: 1, moves_from: '2026-12-20' }), entries: full, progress: moved });
  assert.equal(before.label, 'on_track');
  assert.equal(expectedNow(aim({ moves_from: '2026-12-20' }), '2026-10-01', TODAY), null);
  // From that day the line runs from the baseline there to the target at the deadline: 0 on the day itself.
  assert.equal(expectedNow(aim({ moves_from: '2026-12-01' }), '2026-10-01', '2026-12-01'), 0);
  assert.ok(expectedNow(aim({ moves_from: '2026-12-01' }), '2026-10-01', TODAY)! < expectedNow(aim(), '2026-10-01', TODAY)!);
});

test('set_aim moves_from alone changes only the start date; a full set_aim keeps it; null clears it', async () => {
  const { setup, sureJev } = await import('./v4-fakes.js');
  const s = setup({ jev: sureJev() });
  await s.store.saveAim({ ...AIM, value: 1, set_at: '2026-10-01T10:00:00Z' });
  let r = await s.svc.setAim({ moves_from: '2026-12-20' }) as any;
  assert.equal(r.result, 'done', JSON.stringify(r));
  assert.match(r.speak, /start moving on 2026-12-20/);
  assert.equal((await s.store.getAim())!.moves_from, '2026-12-20');
  assert.equal((await s.store.getAim())!.title, AIM.title, 'the rest of the aim is untouched');
  r = await s.svc.setAim({ moves_from: '2099-01-01' }) as any;
  assert.equal(r.result, 'needs_changes', 'after the deadline');
  r = await s.svc.setAim({ moves_from: null }) as any;
  assert.equal(r.result, 'done');
  assert.equal((await s.store.getAim())!.moves_from, undefined);
});
