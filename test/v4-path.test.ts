/** Step 2: the aim (set_aim), the path (set_path / get_path), finishing and stopping steps and stages, progress. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeJev, FakeReviewer, modelOut, no, setup, sureJev, yes } from './v4-fakes.js';

const PATH = {
  tracks: [{ title: 'AimYear Pro', reach: 'about 15 yearly plans sold by June' }, { title: 'Worklore pilots', reach: 'one company paying for a pilot' }],
  stages: [
    { track: 'AimYear Pro', title: '20 conversations with possible buyers', metric: 'conversations', target: 20, steps: [{ title: 'Email 10 people from the waitlist' }, { title: 'Post the pricing story on dev.to' }] },
    { track: 'AimYear Pro', title: 'First 5 paying customers', metric: 'paying customers', target: 5 },
    { track: 'Worklore pilots', title: 'One pilot agreed', steps: [{ title: 'Send the pilot offer to 3 companies' }] },
  ],
};

test('set_aim: one question at a time until the aim is good, then saved', async () => {
  const { svc, store } = setup({ aim: null, jev: sureJev() });
  let r = await svc.setAim({ title: '15 paying customers for AimYear Pro' }) as any;
  assert.equal(r.result, 'needs_changes');
  assert.equal(r.requests[0].field, 'metric');
  r = await svc.setAim({ title: '15 paying customers for AimYear Pro', metric: 'paying customers', baseline: 0, target: 15 }) as any;
  assert.equal(r.requests[0].field, 'deadline');
  r = await svc.setAim({ title: '15 paying customers for AimYear Pro', metric: 'paying customers', baseline: 0, target: 15, deadline: '2028-06-30' }) as any;
  assert.match(r.requests[0].problem, /12-month slice/);
  assert.equal(store.aim, null);
  r = await svc.setAim({ title: '15 paying customers for AimYear Pro', metric: 'paying customers', baseline: 0, target: 15, deadline: '2027-06-30' }) as any;
  assert.equal(r.result, 'done');
  assert.equal(store.aim!.target, 15);
  assert.match(r.speak, /Next: the path/);
});

test('set_aim: a wish is not saved; the model asks for the number', async () => {
  const jev = new FakeJev(() => no(0.9));
  const reviewer = new FakeReviewer({ haiku: () => modelOut({ decision: 'needs_changes', requests: [{ field: 'title', problem: 'A wish: what number will be different?', example: 'say the number of customers you want' }], broken_rules: ['aim.countable'] }) });
  const { svc, store, log } = setup({ aim: null, jev, reviewer });
  const r = await svc.setAim({ kind: 'done', title: 'Be healthier and calmer', deadline: '2027-06-30' }) as any;
  assert.equal(r.result, 'needs_changes');
  assert.equal(store.aim, null);
  assert.deepEqual(log.records[0].rules_broken, ['aim.countable']);
  assert.match(jev.calls[0].questions.countable.criteria.false, /wish/);
});

test('set_path: tracks, stages and steps in one call; get_path shows each track\'s current stage and next step', async () => {
  const { svc, store } = setup({ jev: new FakeJev(id => id.startsWith('h_') ? (id === 'h_1' ? no() : yes()) : yes()) });
  const r = await svc.setPath(PATH) as any;
  assert.equal(r.result, 'done', r.speak);
  assert.equal(store.path.tracks.length, 2);
  assert.equal(store.path.stages.length, 3);
  assert.equal(store.path.steps.length, 3);
  assert.equal(store.path.steps[0].hard, true);
  assert.equal(store.path.steps[1].hard, false);
  const g = await svc.getPath() as any;
  assert.equal(g.tracks[0].next_step, 'Email 10 people from the waitlist');
  assert.equal(g.tracks[1].next_step, 'Send the pilot offer to 3 companies');
  assert.match(g.speak, /2 tracks/);
  // The entry classifier now sees the open steps of the current stages.
  const steps = await store.getOpenSteps();
  assert.deepEqual(steps.map(s => s.title), ['Email 10 people from the waitlist', 'Post the pricing story on dev.to', 'Send the pilot offer to 3 companies']);
});

test('set_path: a stage that starts with preparation while a hard step waits is saved with a warning', async () => {
  const { svc } = setup({ jev: new FakeJev(id => id === 'h_0' ? no() : yes()) });
  const r = await svc.setPath({ stages: [{ title: 'First 5 paying customers', steps: [{ title: 'Rewrite the landing page copy' }, { title: 'Email 10 people from the waitlist' }] }] }) as any;
  assert.equal(r.result, 'done');
  assert.match(r.speak, /stage\.hard_first/);
  assert.equal(r.warnings.length, 1);
});

test('set_path: nothing ends silently; ids keep stages and steps; unchanged steps are not judged again', async () => {
  const jev = sureJev();
  const { svc, store } = setup({ jev });
  await svc.setPath(PATH);
  const [s0, s1, s2] = store.path.stages;
  const calls = jev.calls.length;
  // Leaving out an open stage is refused with the way to end it.
  let r = await svc.setPath({ tracks: store.path.tracks.map(t => ({ id: t.id, title: t.title, reach: t.reach })), stages: [{ id: s0.id, track: s0.track!, title: s0.title, metric: 'conversations', target: 20, steps: store.path.steps.filter(x => x.stage === s0.id).map(x => ({ id: x.id, title: x.title })) }] }) as any;
  assert.equal(r.result, 'needs_changes');
  assert.match(r.requests[0].problem, /Stop it first/);
  // Same path, same ids: saved, nothing to judge.
  const same = { tracks: store.path.tracks.map(t => ({ id: t.id, title: t.title, reach: t.reach })), stages: [s0, s1, s2].map(st => ({ id: st.id, track: st.track!, title: st.title, ...(st.kind === 'count' ? { metric: st.metric!, target: st.target! } : {}), steps: store.path.steps.filter(x => x.stage === st.id).map(x => ({ id: x.id, title: x.title })) })) };
  r = await svc.setPath(same) as any;
  assert.equal(r.result, 'done');
  assert.equal(jev.calls.length, calls, 'no new words, no new judgement');
  // An unknown id, a track that is not there, more than 3 tracks.
  assert.match((await svc.setPath({ stages: [{ id: 'nope', title: 'x stage' }] }) as any).requests[0].problem, /Unknown stage id/);
  assert.equal((await svc.setPath({ tracks: [1, 2, 3, 4].map(i => ({ title: `T${i}`, reach: 'reach the aim this way' })), stages: [] }) as any).requests[0].field, 'tracks');
});

test('set_path without an aim is refused: a path leads to an aim', async () => {
  const { svc } = setup({ aim: null });
  const r = await svc.setPath(PATH) as any;
  assert.equal(r.result, 'refused');
  assert.equal(r.code, 'no_aim');
});

test('edit_step done: a done note is required, the step becomes a move toward the aim, the next step comes up', async () => {
  const { svc, store } = setup({ jev: sureJev() });
  await svc.setPath(PATH);
  const step = store.path.steps[0];
  let r = await svc.editStep({ id: step.id, status: 'done' }) as any;
  assert.equal(r.result, 'needs_changes');
  assert.equal(r.requests[0].field, 'done_note');
  r = await svc.editStep({ id: step.id, status: 'done', done_note: '3 replied, 1 wants a call next week' }) as any;
  assert.equal(r.result, 'done');
  assert.equal(store.path.steps[0].status, 'done');
  assert.equal(r.entry.toward_aim, true);
  assert.equal(r.entry.step, step.id);
  assert.equal(r.next_step.title, 'Post the pricing story on dev.to');
  assert.match(r.speak, /Recorded as a move toward the aim/);
  assert.equal((await svc.getBrief() as any).week.days_toward_aim, 1);
  // History stays history.
  assert.equal((await svc.editStep({ id: step.id, status: 'todo' }) as any).code, 'history');
});

test('edit_step done: no second move when an entry already records the step', async () => {
  const { svc, store } = setup({ jev: sureJev() });
  await svc.setPath(PATH);
  const step = store.path.steps[0];
  store.entries.set('e1', { id: 'e1', what: 'Emailed 10 people', at: '2026-12-08T10:00:00Z', date: '2026-12-08', minutes: null, ended_at: null, toward_aim: true, hard: true, step: step.id, project: null, area: null, judged_by: 'jev', rationale: null, source: 'added', created_at: '', updated_at: '' });
  const r = await svc.editStep({ id: step.id, status: 'done', done_note: '3 replied, 1 wants a call' }) as any;
  assert.equal(r.entry, undefined);
  assert.equal(store.entries.size, 1);
});

test('edit_step stopped: a reason is required; replaced_by adds the new step right after; otherwise AimYear asks (free) or proposes (Pro)', async () => {
  const reviewer = new FakeReviewer({ opus: () => ({ proposal: 'Call 3 people from the waitlist', why: 'Email got no answer in 2 weeks; a call is harder to ignore.' }) });
  const { svc, store, log } = setup({ jev: sureJev(), reviewer, isPro: false });
  await svc.setPath(PATH);
  const [a, b] = store.path.steps;
  assert.equal((await svc.editStep({ id: a.id, status: 'stopped' }) as any).requests[0].field, 'stop_reason');
  let r = await svc.editStep({ id: a.id, status: 'stopped', stop_reason: 'nobody on the waitlist answered in 2 weeks', replaced_by: 'Call 3 people from the waitlist' }) as any;
  assert.equal(r.result, 'done');
  assert.equal(store.path.steps[1].title, 'Call 3 people from the waitlist');
  assert.equal(store.path.steps[0].replaced_by, store.path.steps[1].id);
  // Free: no model call, the question to ask.
  r = await svc.editStep({ id: b.id, status: 'stopped', stop_reason: 'dev.to is not where buyers read' }) as any;
  assert.deepEqual(r.proposal, { available: false, pro_required: true, feature: 'replace_stopped_step' });
  assert.match(r.speak, /Ask the person what replaces it/);
  assert.equal(reviewer.calls.length, 0);
  // Pro: AimYear proposes, logged as a reasoned answer.
  const pro = setup({ jev: sureJev(), reviewer, isPro: true });
  await pro.svc.setPath(PATH);
  r = await pro.svc.editStep({ id: pro.store.path.steps[0].id, status: 'stopped', stop_reason: 'nobody on the waitlist answered in 2 weeks' }) as any;
  assert.equal(r.proposal.value.proposal, 'Call 3 people from the waitlist');
  assert.match(r.speak, /AimYear proposes instead/);
  assert.equal(pro.log.records.at(-1)!.kind, 'reasoned:replace_stopped');
  assert.ok(log.records.length > 0);
});

test('edit_stage: stopped ends its open steps with the reason; the next stage of the track becomes current', async () => {
  const { svc, store } = setup({ jev: sureJev() });
  await svc.setPath(PATH);
  const s0 = store.path.stages[0];
  const r = await svc.editStage({ id: s0.id, status: 'stopped', stop_reason: 'buyers are not on the waitlist' }) as any;
  assert.equal(r.result, 'done');
  assert.equal(r.closed_steps.length, 2);
  assert.ok(store.path.steps.filter(x => x.stage === s0.id).every(x => x.status === 'stopped' && /the stage stopped/.test(x.stop_reason!)));
  assert.equal(r.current_stage.title, 'First 5 paying customers');
});

test('record_progress: the aim\'s number moves; a countable stage that reaches its target is done', async () => {
  const { svc, store } = setup({ jev: sureJev() });
  await svc.setPath(PATH);
  let r = await svc.recordProgress({ value: 2, note: 'Joey and Ana paid for the yearly plan' }) as any;
  assert.equal(r.result, 'done');
  assert.equal(store.aim!.value, 2);
  assert.match(r.speak, /2 paying customers/);
  const s0 = store.path.stages[0];
  r = await svc.recordProgress({ target: s0.id, value: 20, note: '20th call done' }) as any;
  assert.equal(store.path.stages[0].status, 'done');
  assert.match(r.speak, /the stage is done.*Current stage now: "First 5 paying customers"/);
  // Same date again corrects it; future dates and step stages are refused.
  await svc.recordProgress({ value: 3 });
  assert.equal(store.progress.size, 2);
  assert.equal(store.aim!.value, 3);
  assert.equal((await svc.recordProgress({ value: 4, date: '2026-12-10' }) as any).result, 'needs_changes');
  assert.match((await svc.recordProgress({ target: store.path.stages[2].id, value: 1 }) as any).requests[0].problem, /measured by its steps/);
});

test('get_brief carries the aim\'s number and the next step of each current stage', async () => {
  const { svc } = setup({ jev: sureJev() });
  await svc.setPath(PATH);
  const b = await svc.getBrief() as any;
  assert.equal(b.path.current.length, 2);
  assert.equal(b.path.current[0].next_step.title, 'Email 10 people from the waitlist');
  assert.equal(b.aim.value, 0);
  assert.match(b.speak, /Next: "Email 10 people from the waitlist"; "Send the pilot offer to 3 companies"/);
});
