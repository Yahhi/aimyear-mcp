/** Fixes from the first day of real use (2026-12-07). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judge, pickFallback, stepCandidates, staleStages } from '../src/v4/review.js';
import { rules } from '../src/v4/rules.js';
import type { Path } from '../src/v4/types.js';
import { AIM, FakeReviewer, setup, sureJev } from './v4-fakes.js';

const stage = (id: string, o: Partial<Path['stages'][number]> = {}): Path['stages'][number] => ({ id, track: null, title: `Stage ${id}`, kind: 'steps', metric: null, target: null, value: null, due: null, status: 'todo', done_note: null, stop_reason: null, ended_at: null, ...o });
const step = (id: string, st: string, o: Partial<Path['steps'][number]> = {}): Path['steps'][number] => ({ id, stage: st, title: `Step ${id}`, status: 'todo', hard: true, done_note: null, stop_reason: null, replaced_by: null, ended_at: null, ...o });

// Her path on 2026-12-07: the current stage holds only preparation and is overdue; the next stage holds the hard Bluesky steps.
const HERS: Path = {
  tracks: [], updated_at: '',
  stages: [stage('pro', { title: 'Pro sellable in the stores', due: '2026-12-05' }), stage('dec', { title: 'December launch' })],
  steps: [step('ms', 'pro', { title: 'Reserve AimYear in Microsoft Partner Center', hard: false }), step('bs', 'dec', { title: 'Post 3 build updates on Bluesky', hard: true }), step('rl', 'dec', { title: 'Post the reel', hard: true })],
};

test('the verdict sees every open step of the track, and moves a hard step forward when the current stage has none', () => {
  const c = stepCandidates(HERS);
  assert.deepEqual(c.map(x => [x.id, x.current, x.next]), [['ms', true, true], ['bs', false, true], ['rl', false, false]]);
  assert.equal(pickFallback(c)!.id, 'bs');
  assert.deepEqual(staleStages(HERS, '2026-12-09'), [{ id: 'pro', title: 'Pro sellable in the stores', why: 'overdue' }]);
  const notDue = { ...HERS, stages: [stage('pro', { title: 'Pro sellable in the stores' }), HERS.stages[1]] };
  assert.equal(staleStages(notDue, '2026-12-09')[0].why, 'no_hard_step');
  // A hard next step in the current stage wins over a later one.
  const withHard = { ...HERS, steps: [step('x', 'pro', { hard: true }), ...HERS.steps] };
  assert.equal(pickFallback(stepCandidates(withHard))!.id, 'x');
});

test('get_brief without a model: push the moved-forward hard step and say the current stage looks stale', async () => {
  const s = setup({ jev: sureJev(), isPro: true });
  s.store.aim = { ...AIM, set_at: '2026-12-08T10:00:00Z' };
  s.store.path = structuredClone(HERS);
  const b = await s.svc.getBrief() as any;
  assert.equal(b.push_first.step.id, 'bs');
  assert.equal(b.push_first.step.later, true);
  assert.match(b.push_first.why, /moves forward/);
  assert.match(b.verdict.words, /"Pro sellable in the stores" is past its due date: it looks done or stale/);
  const j = judge({ today: '2026-12-09', tz: 'Europe/Madrid', aim: s.store.aim, aimStart: '2026-12-08', path: HERS, entries: [], progress: [], vault: [], weeklyTarget: 4, settings: rules().settings });
  assert.equal(j.label, 'behind');
  assert.deepEqual(j.reasons, ['stage_overdue']);
});

test('the model is told about later stages and stale stages', async () => {
  const reviewer = new FakeReviewer({ opus: () => ({ words: 'w', step_id: 'rl', idea_id: null, question: '', why: 'y' }) });
  const s = setup({ jev: sureJev(), reviewer, isPro: true });
  s.store.aim = { ...AIM, set_at: '2026-12-08T10:00:00Z' };
  s.store.path = structuredClone(HERS);
  const r = await s.svc.getReview({}) as any;
  const input = reviewer.calls.at(-1)!.input as any;
  assert.equal(input.steps.length, 3);
  assert.equal(input.stale_stages[0].why, 'overdue');
  assert.match(reviewer.calls.at(-1)!.system, /Never say a step is the only open one/);
  assert.equal(r.verdict.push_first.step.id, 'rl');
});

test('a current stage with no open step: the brief asks for its next step', async () => {
  const s = setup({ jev: sureJev() });
  s.store.path = { tracks: [], updated_at: '', stages: [stage('w', { title: '10 company conversations', kind: 'count', metric: 'conversations', target: 10, value: 9 })], steps: [step('d', 'w', { status: 'done' })] };
  const b = await s.svc.getBrief() as any;
  assert.equal(b.path.current[0].needs_next_step, true);
  assert.match(b.speak, /"10 company conversations" has no open step: ask the person what its next step is/);
});

test('ended_on: a step done earlier is recorded as a move on that day, or not at all when an entry covers it', async () => {
  const s = setup({ jev: sureJev() });
  await s.svc.setPath({ stages: [{ title: 'Twenty company conversations', steps: [{ title: 'Email 10 companies' }, { title: 'Call 3 companies' }, { title: 'Send 5 pilot offers' }] }] });
  const [a, b, c] = s.store.path.steps;
  let r = await s.svc.editStep({ id: a.id, status: 'done', done_note: 'all 10 emailed, 3 replied', ended_on: '2026-12-02' }) as any;
  assert.equal(r.entry.date, '2026-12-02');
  assert.equal(s.store.path.steps[0].ended_at!.slice(0, 10), '2026-12-02');
  assert.equal((await s.svc.getBrief() as any).today_entries.length, 0, 'nothing faked today');
  s.store.entries.set('x', { id: 'x', what: 'Called 3 companies', at: '2026-12-03T10:00:00Z', date: '2026-12-03', minutes: null, ended_at: null, toward_aim: true, hard: true, step: b.id, project: null, area: null, judged_by: 'jev', rationale: null, source: 'added', created_at: '', updated_at: '' });
  r = await s.svc.editStep({ id: b.id, status: 'done', done_note: '2 of 3 answered the phone', ended_on: '2026-12-04' }) as any;
  assert.equal(r.entry, undefined);
  r = await s.svc.editStep({ id: c.id, status: 'stopped', stop_reason: 'no pilot budget before January', ended_on: '2026-12-05' }) as any;
  assert.equal(s.store.path.steps.find(x => x.id === c.id)!.ended_at!.slice(0, 10), '2026-12-05');
  assert.equal((await s.svc.editStep({ id: c.id, ended_on: '2026-12-05' } as any) as any).result, 'needs_changes');
  const fresh = setup({ jev: sureJev() });
  await fresh.svc.setPath({ stages: [{ title: 'Twenty company conversations', steps: [{ title: 'Email 10 companies' }] }] });
  assert.match((await fresh.svc.editStep({ id: fresh.store.path.steps[0].id, status: 'done', done_note: 'all 10 emailed, 3 replied', ended_on: '2026-12-30' }) as any).requests[0].problem, /today or earlier/);
});

test('an entry can serve a later stage\'s step: the gate sees it, marked later, and edit_entry accepts it (2026-12-08)', async () => {
  const { openStepsForJudging } = await import('../src/v4/path.js');
  const open = openStepsForJudging(HERS);
  assert.deepEqual(open.map(x => [x.id, !!x.later]), [['ms', false], ['bs', true], ['rl', true]]);
  const { FakeJev, pick, yes } = await import('./v4-fakes.js');
  const jev = new FakeJev(id => id === 'step' ? pick('rl') : yes());
  const s = setup({ jev });
  s.store.path = structuredClone(HERS);
  const r = await s.svc.addEntry({ what: 'Recorded the missed-Tuesday reel, 45 s; not posted yet' }) as any;
  assert.equal(r.result, 'done');
  const crit = (jev.calls[0].questions.step as any).criteria;
  assert.match(crit.rl, /a later stage: December launch/);
  assert.equal(jev.calls[0].state && (jev.calls[0].state as any).open_steps.find((x: any) => x.id === 'rl').later_stage, true);
  assert.equal(r.entry.step, 'rl');
  assert.equal(r.entry.toward_aim, true);
  const e2 = await s.svc.addEntry({ what: 'Wrote the Bluesky post texts, 3 drafts' }) as any;
  const fixed = await s.svc.editEntry({ id: e2.entry.id, step: 'bs' }) as any;
  assert.equal(fixed.result, 'done');
  assert.equal(fixed.entry.step, 'bs');
});
