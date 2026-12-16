/** The gate's four levels, cheapest first (proposals/backend-redesign.md, "The gate"), with fake JEV and Claude. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeJev, FakeReviewer, modelOut, no, pick, setup, sureJev, yes , gateCalls } from './v4-fakes.js';
import { DECISIONS, modelSchema } from '../src/v4/gate/gate.js';

const CONCRETE = 'Emailed 3 founders from the waitlist about a pilot; 1 replied';

test('level 1, code: a fail is answered at once, with no model call and nothing saved', async () => {
  const jev = sureJev(), reviewer = new FakeReviewer({});
  const { svc, store, log } = setup({ jev, reviewer });
  const r = await svc.addEntry({ what: 'hm' });
  assert.equal(r.result, 'needs_changes');
  assert.equal((r as any).requests[0].field, 'what');
  assert.ok((r as any).requests[0].example.length > 0, 'every request carries an example');
  assert.equal(jev.calls.length, 0);
  assert.equal(reviewer.calls.length, 0);
  assert.equal(store.entries.size, 0);
  assert.equal(log.records[0].level_reached, 'code');
  assert.deepEqual(log.records[0].rules_broken, ['entry.length']);
});

test('level 2, JEV: a confident "fits" is stored at once, without Claude', async () => {
  const jev = sureJev(), reviewer = new FakeReviewer({});
  const { svc, store, log } = setup({ jev, reviewer });
  const r = await svc.addEntry({ what: CONCRETE });
  assert.equal(r.result, 'done');
  assert.equal(gateCalls(reviewer).length, 0, 'Haiku is asked only after JEV');
  const e = [...store.entries.values()][0];
  assert.equal(e.toward_aim, true);
  assert.equal(e.hard, true);
  assert.equal(e.judged_by, 'jev');
  assert.match(e.rationale!, /^JEV: toward_aim yes/);
  assert.deepEqual(Object.keys(jev.calls[0].questions).sort(), ['concrete', 'hard', 'toward_aim']);
  // JEV's questions are the rules file's text, and it sees the aim.
  assert.match(jev.calls[0].questions.concrete.instructions, /says what changed/);
  assert.equal((jev.calls[0].state as any).aim.title, '15 paying customers for AimYear Pro');
  const rec = log.records[0];
  assert.equal(rec.level_reached, 'jev');
  assert.equal(rec.outcome, 'done');
  assert.deepEqual(rec.steps.map(s => `${s.level}:${s.did}`), ['code:passed_up', 'jev:settled']);
  assert.ok(rec.cost_usd > 0 && rec.cost_usd < 0.001);
});

test('JEV sure it is not toward the aim settles too: other work needs no concreteness', async () => {
  const jev = new FakeJev(id => id === 'toward_aim' ? no(0.97) : no(0.3));
  const reviewer = new FakeReviewer({});
  const { svc, store } = setup({ jev, reviewer });
  const r = await svc.addEntry({ what: 'Paid job: sprint planning', minutes: 60, project: 'paid job' });
  assert.equal(r.result, 'done');
  assert.equal(reviewer.calls.length, 0);
  const e = [...store.entries.values()][0];
  assert.equal(e.toward_aim, false);
  assert.equal(e.hard, false);
});

test('level 3, Haiku: asked when JEV is not confident, and its answers become the classification', async () => {
  const jev = new FakeJev(id => id === 'toward_aim' ? yes(0.6) : yes(0.9));
  const reviewer = new FakeReviewer({ haiku: () => modelOut({ answers: { toward_aim: 'yes', concrete: 'yes', hard: 'no' }, rationale: 'Builds the paywall the aim depends on.' }) });
  const { svc, store, log } = setup({ jev, reviewer });
  const r = await svc.addEntry({ what: 'Built the Paddle checkout page; test purchase went through' });
  assert.equal(r.result, 'done');
  assert.deepEqual(reviewer.tiers(), ['haiku']);
  const e = [...store.entries.values()][0];
  assert.equal(e.judged_by, 'haiku');
  assert.equal(e.hard, false);
  assert.equal(e.rationale, 'Builds the paywall the aim depends on.');
  assert.equal(log.records[0].level_reached, 'haiku');
  const haiku = log.records[0].steps.find(s => s.level === 'haiku')!;
  assert.equal(haiku.model, 'claude-haiku-5-5');
  // 3000 in + 200 out at $0.10 / $0.50 per million.
  assert.equal(haiku.cost_usd, 0.0004);
  // Haiku receives the whole rules file and the questions by id.
  const call = reviewer.calls[0];
  assert.match(call.system, /### entry\.concrete/);
  assert.deepEqual((call.input as any).questions.map((q: any) => q.id).sort(), ['concrete', 'hard', 'toward_aim']);
  assert.deepEqual((call.schema as any).properties.decision.enum, DECISIONS.haiku);
});

test('JEV says "doesn\'t fit" (vague) with confidence: still passed up, and Haiku asks for the change', async () => {
  const jev = new FakeJev(id => id === 'concrete' ? no(0.95) : yes(0.95));
  const reviewer = new FakeReviewer({ haiku: () => modelOut({ decision: 'needs_changes', requests: [{ field: 'what', problem: 'Say who you contacted and what came back.', example: 'emailed 3 people from the waitlist; 1 replied' }], broken_rules: ['entry.concrete'] }) });
  const { svc, store, log } = setup({ jev, reviewer });
  const r = await svc.addEntry({ what: 'worked on marketing' });
  assert.equal(r.result, 'needs_changes');
  assert.equal((r as any).requests[0].field, 'what');
  assert.equal(store.entries.size, 0);
  assert.deepEqual(log.records[0].rules_broken, ['entry.concrete']);
});

test('no JEV key: the level is skipped and Haiku answers', async () => {
  const reviewer = new FakeReviewer({ haiku: () => modelOut({ answers: { toward_aim: 'yes', concrete: 'yes', hard: 'yes' } }) });
  const { svc, log } = setup({ jev: null, reviewer });
  assert.equal((await svc.addEntry({ what: CONCRETE })).result, 'done');
  assert.deepEqual(log.records[0].steps.map(s => `${s.level}:${s.did}`), ['code:passed_up', 'jev:skipped', 'haiku:settled']);
});

test('a failing JEV is passed, not fatal', async () => {
  const jev = new FakeJev(() => new Error('typesafe 503'));
  const reviewer = new FakeReviewer({ haiku: () => modelOut({ answers: { toward_aim: 'yes', concrete: 'yes', hard: 'yes' } }) });
  const { svc, log } = setup({ jev, reviewer });
  assert.equal((await svc.addEntry({ what: CONCRETE })).result, 'done');
  assert.equal(log.records[0].steps[1].did, 'failed');
  assert.equal(log.records[0].steps[1].note, 'typesafe 503');
});

test('Haiku refuses with a reason and where it belongs', async () => {
  const reviewer = new FakeReviewer({ haiku: () => modelOut({ decision: 'refuse', reason: 'This is a plan, not work that happened.', belongs: 'the day\'s plan', broken_rules: ['entry.fact'] }) });
  const { svc, store } = setup({ reviewer });
  const r = await svc.addEntry({ what: 'Will call Prisma tomorrow about the pilot price' });
  assert.equal(r.result, 'refused');
  assert.equal((r as any).belongs, 'the day\'s plan');
  assert.match(r.speak, /belongs in the day's plan/);
  assert.equal(store.entries.size, 0);
});

test('level 4: Haiku unsure goes to the strongest model, which sees the earlier levels', async () => {
  const jev = new FakeJev(() => yes(0.55));
  const reviewer = new FakeReviewer({
    haiku: () => modelOut({ decision: 'unsure', answers: { toward_aim: 'unsure' } }),
    opus: () => modelOut({ answers: { toward_aim: 'yes', concrete: 'yes', hard: 'yes' }, rationale: 'A sales call is the hard part.' }),
  });
  const { svc, store, log } = setup({ jev, reviewer });
  const r = await svc.addEntry({ what: 'Call with Prisma: they want a pilot price by Friday' });
  assert.equal(r.result, 'done');
  assert.deepEqual(reviewer.tiers(), ['haiku', 'opus']);
  const opus = reviewer.calls[1];
  assert.deepEqual((opus.schema as any).properties.decision.enum, ['accept', 'rewrite', 'redirect', 'refuse']);
  assert.deepEqual((opus.input as any).earlier.map((x: any) => x.level), ['jev', 'haiku']);
  assert.equal([...store.entries.values()][0].judged_by, 'opus');
  assert.equal(log.records[0].level_reached, 'opus');
  assert.equal(log.records[0].steps.find(s => s.level === 'opus')!.cost_usd, 0.016);
});

test('the strongest model rewrites: not saved, the suggestion comes back to show the person', async () => {
  const reviewer = new FakeReviewer({
    haiku: () => modelOut({ decision: 'unsure' }),
    opus: () => modelOut({ decision: 'rewrite', rewrite: [{ field: 'what', value: 'Sent the pilot offer to [how many?] companies' }], requests: [{ field: 'what', problem: 'How many companies got the offer?', example: 'Sent the pilot offer to 3 companies' }], reason: 'Say how many.' }),
  });
  const { svc, store } = setup({ reviewer });
  const r = await svc.addEntry({ what: 'Did outreach about the pilot' });
  assert.equal(r.result, 'needs_changes');
  assert.equal((r as any).suggested.what, 'Sent the pilot offer to [how many?] companies');
  assert.match(r.speak, /Show it to the person/);
  assert.equal(store.entries.size, 0);
});

test('the strongest model redirects off-topic content: refused with where it belongs', async () => {
  const reviewer = new FakeReviewer({
    haiku: () => modelOut({ decision: 'unsure' }),
    opus: () => modelOut({ decision: 'redirect', reason: 'An app design decision is not a fact of work toward the aim.', belongs: 'your project\'s docs' }),
  });
  const { svc } = setup({ reviewer });
  const r = await svc.addEntry({ what: 'Decided the settings screen uses tabs instead of a list' });
  assert.equal(r.result, 'refused');
  assert.equal((r as any).belongs, 'your project\'s docs');
  assert.equal((r as any).reviewed_by.level, 'opus');
});

test('a model answer outside the schema counts as a failed level and the next one is asked', async () => {
  const reviewer = new FakeReviewer({
    haiku: () => ({ decision: 'maybe' }),
    opus: () => modelOut({ answers: { toward_aim: 'yes', concrete: 'yes', hard: 'no' } }),
  });
  const { svc, log } = setup({ reviewer });
  assert.equal((await svc.addEntry({ what: CONCRETE })).result, 'done');
  assert.equal(log.records[0].steps.find(s => s.level === 'haiku')!.did, 'failed');
});

test('nobody can judge: the entry is still saved, unjudged, and the log says degraded', async () => {
  const reviewer = new FakeReviewer({ haiku: () => new Error('rate limited'), opus: () => new Error('rate limited') });
  const { svc, store, log } = setup({ jev: null, reviewer });
  const r = await svc.addEntry({ what: CONCRETE });
  assert.equal(r.result, 'done');
  assert.match(r.speak, /not judged yet/);
  const e = [...store.entries.values()][0];
  assert.equal(e.toward_aim, null);
  assert.equal(e.judged_by, 'none');
  assert.equal(log.records[0].degraded, true);
});

test('no aim yet: code settles every entry as not toward the aim, with no model call', async () => {
  const jev = sureJev(), reviewer = new FakeReviewer({});
  const { svc, store } = setup({ aim: null, jev, reviewer });
  const r = await svc.addEntry({ what: CONCRETE });
  assert.equal(r.result, 'done');
  assert.equal(jev.calls.length + reviewer.calls.length, 0);
  const e = [...store.entries.values()][0];
  assert.equal(e.toward_aim, false);
  assert.equal(e.judged_by, 'code');
  assert.match(e.rationale!, /No aim set yet/);
});

test('with open steps, JEV also picks the step, and the entry carries it', async () => {
  const jev = new FakeJev(id => id === 'step' ? pick('s2') : yes());
  const { svc, store } = setup({ jev });
  store.setSteps([{ id: 's1', title: 'Add the paywall', status: 'done' }, { id: 's2', title: 'Send the pilot offer to 5 companies', status: 'doing' }]);
  await svc.addEntry({ what: 'Sent the pilot offer to Prisma and Joey; Joey said yes' });
  assert.deepEqual(Object.keys(jev.calls[0].questions.step.type === 'choice' ? (jev.calls[0].questions.step as any).criteria : {}), ['s2', 'none'], 'only open steps are offered');
  assert.equal([...store.entries.values()][0].step, 's2');
});

test('a model that names a step that is not open gets no step', async () => {
  const reviewer = new FakeReviewer({ haiku: () => modelOut({ answers: { toward_aim: 'yes', concrete: 'yes', hard: 'yes', step: 'made-up' } }) });
  const { svc, store } = setup({ reviewer });
  store.setSteps([{ id: 's2', title: 'Send the pilot offer', status: 'doing' }]);
  await svc.addEntry({ what: CONCRETE });
  assert.equal([...store.entries.values()][0].step, null);
});

test('working style hook: the threshold and the model addition reach the levels, and the log names the style', async () => {
  // A style that accepts rougher answers from JEV (0.6) and adds to the model instructions.
  const styles = { davinci: { id: 'davinci', version: 2, name: 'Leonardo da Vinci (AI style)', jev_min_confidence: 0.6, model_addition: 'Praise sketches before finished work.' } };
  const jev = new FakeJev(id => id === 'step' ? pick('none') : yes(0.7));
  const reviewer = new FakeReviewer({ haiku: c => modelOut({ answers: { toward_aim: 'yes', concrete: 'yes', hard: 'yes' }, rationale: c.extra ?? '' }) });
  const { svc, store, log } = setup({ jev, reviewer, styles, stylesEnabled: true });
  store.settings!.style = { id: 'davinci', version: 2 };
  assert.equal((await svc.addEntry({ what: CONCRETE })).result, 'done');
  assert.equal(gateCalls(reviewer).length, 0, '0.7 passes the style\'s 0.6 threshold');
  assert.deepEqual(log.records[0].style, { id: 'davinci', version: 2 });

  // The same answers without the style go up to Haiku, which receives no style text.
  const plain = setup({ jev, reviewer, styles, stylesEnabled: false });
  plain.store.settings!.style = { id: 'davinci', version: 2 };
  await plain.svc.addEntry({ what: CONCRETE });
  assert.equal(gateCalls(reviewer).length, 1);
  assert.equal(gateCalls(reviewer)[0].extra, undefined);
  assert.equal(plain.log.records[0].style, null, 'styles are off by default');

  // With the flag on, Haiku gets the addition after the cached rules.
  const strict = setup({ jev: new FakeJev(() => yes(0.5)), reviewer, styles, stylesEnabled: true });
  strict.store.settings!.style = { id: 'davinci', version: 2 };
  await strict.svc.addEntry({ what: CONCRETE });
  assert.match(gateCalls(reviewer)[1].extra!, /Praise sketches before finished work/);
});

test('the gate log keeps levels, models, cost and rules version, never the words of the write', async () => {
  const reviewer = new FakeReviewer({ haiku: () => modelOut({ answers: { toward_aim: 'yes', concrete: 'yes', hard: 'yes' } }) });
  const { svc, log } = setup({ reviewer });
  await svc.addEntry({ what: 'Secret-sounding words about Prisma pricing 12345' });
  const rec = log.records[0];
  assert.equal(JSON.stringify(rec).includes('Prisma'), false);
  assert.equal(rec.tool, 'add_entry');
  assert.equal(rec.kind, 'entry');
  assert.match(rec.rules_version, /^2026-12-16\.1\+[0-9a-f]{8}$/);
  assert.equal(rec.uid, 'u1');
  assert.ok(rec.latency_ms >= 0);
});

test('the model schema is strict: every property required, no extra ones', () => {
  for (const tier of ['haiku', 'opus'] as const) {
    const s = modelSchema(tier) as any;
    assert.equal(s.additionalProperties, false);
    assert.deepEqual([...s.required].sort(), Object.keys(s.properties).sort());
  }
});
