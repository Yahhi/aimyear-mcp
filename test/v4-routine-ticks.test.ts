import { test } from 'node:test';
import assert from 'node:assert/strict';
import { V4Plans } from '../src/v4/plan.js';
import type { Routine } from '../src/v4/types.js';
import { FakeReviewer, NOW, setup, sureJev , gateCalls } from './v4-fakes.js';

// Rule routine.from_entry (her ask, 2026-12-10): finishing work that did a routine ticks it.
const ROUTINES: Routine[] = [
  { id: 'cc', title: 'r/ClaudeCode: 1 comment on a post under 3 h old', minimum: 'Reply to one comment on your own post there', days: [1, 2, 3, 4, 5], per_week: null, area: null, toward_aim: true },
  { id: 'ih', title: 'r/indiehackers: 1 comment', minimum: null, days: [1, 2, 3, 4, 5], per_week: null, area: null, toward_aim: true },
  { id: 'mcp', title: 'r/mcp: 1 comment', minimum: null, days: [1, 2, 3, 4, 5], per_week: null, area: null, toward_aim: true },
];
const today = '2026-12-09';

test('stop_work ticks the open routines the work did; done and unmentioned ones are left alone', async () => {
  const reviewer = new FakeReviewer({ haiku: c => ((c.input as any).routines ? { done: [{ id: 'routine:cc', level: 'full' }, { id: 'routine:mcp', level: 'full' }, { id: 'routine:nope', level: 'full' }] } : { text: '' }) });
  const s = setup({ jev: sureJev(), reviewer });
  s.store.routines = ROUTINES;
  await new V4Plans(s.svc).editPlanItem({ id: 'routine:mcp', done: true });
  await s.svc.startWork({ what: 'Reddit and Product Hunt replies' });
  s.setNow(new Date(NOW.getTime() + 40 * 60_000));
  const r = await s.svc.stopWork({ what: 'commented on 2 posts in cloud code; 1 reply came back' });
  assert.ok(['done', 'done_with_changes'].includes(r.result), r.speak);
  assert.deepEqual((r as any).routines_ticked, ['routine:cc']);
  assert.match(r.speak, /Ticked "r\/ClaudeCode/);
  const asked = reviewer.calls.find(c => (c.input as any).routines);
  assert.deepEqual((asked!.input as any).routines.map((x: any) => x.id), ['routine:cc', 'routine:ih'], 'only the open ones are asked about');
  const plan = await s.store.getPlan(today);
  assert.deepEqual(Object.keys(plan!.ticks).sort(), ['cc', 'mcp']);
});

test('no open routine: no extra model call; edit_plan_item with what does not match again; a failing model saves the entry anyway', async () => {
  const reviewer = new FakeReviewer({ haiku: () => new Error('down') });
  const s = setup({ jev: sureJev(), reviewer });
  const a = await s.svc.addEntry({ what: 'emailed 3 founders about a pilot; 1 replied' });
  assert.ok(['done', 'done_with_changes'].includes(a.result));
  assert.equal(gateCalls(reviewer).length, 0, 'no routines: nothing asked');
  s.store.routines = ROUTINES;
  const b = await s.svc.addEntry({ what: 'commented on r/indiehackers with my sign-up numbers' });
  assert.ok(['done', 'done_with_changes'].includes(b.result), 'the entry is saved even when the match fails');
  assert.equal((b as any).routines_ticked, undefined);
  const before = gateCalls(reviewer).length;
  await new V4Plans(s.svc).editPlanItem({ id: 'routine:ih', done: true, what: 'one comment on r/indiehackers about activation; 2 upvotes' });
  assert.equal(gateCalls(reviewer).length, before, 'the routine was ticked by hand: no match call');
});

test('a move that says the aim\'s number moved offers the new total; nothing is counted until the person says so', async () => {
  const reviewer = new FakeReviewer({ haiku: c => /the aim's number moved/.test(c.system) ? { moved: true, value: 1, note: 'the first studio paid for Pro' } : new Error('down') });
  const s = setup({ jev: sureJev(), reviewer });
  const r = await s.svc.addEntry({ what: 'The first studio paid for 1 year of Pro' }) as any;
  assert.deepEqual(r.progress_suggestion, { target: 'aim', value: 1, date: r.entry.date, note: 'the first studio paid for Pro' });
  assert.match(r.speak, /It says the aim's number moved: 1 paying customers/);
  assert.equal(s.store.aim!.value, undefined, 'not counted yet');
  const input = reviewer.calls.at(-1)!.input as any;
  assert.equal(input.aim.metric, 'paying customers');

  // No number in the words: no extra model call.
  const before = reviewer.calls.length;
  const q = await s.svc.addEntry({ what: 'Wrote the onboarding email for studios' }) as any;
  assert.equal(q.progress_suggestion, undefined);
  assert.equal(reviewer.calls.length, before);
});
