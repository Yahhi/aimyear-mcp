import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routinesFor } from '../src/v4/plan.js';
import { V4Plans } from '../src/v4/plan.js';
import { FakeJev, no, setup, sureJev, yes } from './v4-fakes.js';

test('set_plan needs exactly one main step once there is an aim, and says when it is preparation', async () => {
  const s = setup({ jev: new FakeJev(id => id === 'main_hard' ? no() : yes()) });
  const p = new V4Plans(s.svc);
  let r = await p.setPlan({ items: [{ title: 'Update the CV' }] }) as any;
  assert.equal(r.result, 'needs_changes');
  assert.match(r.requests[0].problem, /main step/);
  r = await p.setPlan({ items: [{ title: 'Update the CV', main: true }, { title: 'Yoga' }] }) as any;
  assert.equal(r.result, 'done');
  assert.equal(r.main_hard, false);
  assert.match(r.speak, /preparation, not the hard part/);
  const b = await s.svc.getBrief() as any;
  assert.equal(b.plan.main.title, 'Update the CV');
  assert.match(b.speak, /Today's main step: "Update the CV"/);
});

test('edit_plan_item: done with what records an entry; ticking alone does not', async () => {
  const s = setup({ jev: sureJev() });
  const p = new V4Plans(s.svc);
  const r0 = await p.setPlan({ items: [{ title: 'Email 10 people from the waitlist', main: true }, { title: 'Groceries' }] }) as any;
  const [main, other] = r0.plan.items;
  let r = await p.editPlanItem({ id: other.id, done: true }) as any;
  assert.equal(r.entry, undefined);
  assert.equal(s.store.entries.size, 0);
  r = await p.editPlanItem({ id: main.id, done: true, what: 'emailed 10 people from the waitlist; 2 replied' }) as any;
  assert.equal(r.entry.result, 'done');
  assert.equal(s.store.entries.size, 1);
  assert.equal((await p.editPlanItem({ id: main.id, remove: true }) as any).result, 'done', 'a done main step can go');
  assert.equal((await p.editPlanItem({ id: 'nope' }) as any).code, 'not_found');
});

test('routines: weekday ones on their days, per-week ones until the count is met; ticks keep the level', async () => {
  const s = setup({ jev: sureJev() });
  const p = new V4Plans(s.svc);
  const r = await p.setRoutines({ routines: [{ title: 'Talk with one person on Reddit', days: [1, 2, 3, 4, 5], minimum: 'read one thread' }, { title: 'Talk to 5 people', per_week: 2 }] }) as any;
  assert.equal(r.result, 'done');
  assert.equal(r.routines[0].toward_aim, true);
  const [daily, weekly] = s.store.routines;
  // 2026-12-09 is a Wednesday; 2026-12-12 a Saturday.
  assert.deepEqual(routinesFor(s.store.routines, '2026-12-12', []).map(x => x.title), ['Talk to 5 people']);
  await p.editPlanItem({ id: `routine:${daily.id}`, done: true, level: 'minimum' });
  await p.editPlanItem({ id: `routine:${weekly.id}`, done: true });
  await p.editPlanItem({ id: `routine:${weekly.id}`, date: '2026-12-08', done: true });
  const b = await s.svc.getBrief() as any;
  assert.equal(b.plan.routines.find((x: any) => x.title.startsWith('Talk with')).level, 'minimum');
  const plans = [...s.store.plans.values()];
  assert.deepEqual(routinesFor(s.store.routines, '2026-12-10', plans).map(x => x.title), ['Talk with one person on Reddit'], 'the weekly count is met');
  assert.equal((await p.setRoutines({ routines: [{ title: 'x', days: [9] }] }) as any).result, 'needs_changes');
});
