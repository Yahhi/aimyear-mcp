/** Same text, same answer (src/v4/gate/cache.ts), and the entry.concrete rule's wording. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cacheKey, MemoryGateCache, TTL_MS } from '../src/v4/gate/cache.js';
import { rules } from '../src/v4/rules.js';
import { AIM, FakeJev, FakeReviewer, modelOut, NOW, no, pick, setup, yes } from './v4-fakes.js';

const BOOKING = 'Built the booking page and a price list; what came back: nothing yet, nobody saw it';
/** JEV sure it is toward the aim but not sure it is concrete: Haiku decides. */
const unsureJev = () => new FakeJev(id => id === 'toward_aim' ? yes() : id === 'step' ? pick('none') : id === 'concrete' ? yes(0.6) : no());

test('the same entry gets the same answer: a needs_changes is not re-rolled on a retry', async () => {
  let n = 0;
  // A Haiku that flips: needs_changes on odd calls, accept on even ones.
  const reviewer = new FakeReviewer({ haiku: () => (++n % 2 ? modelOut({ decision: 'needs_changes', requests: [{ field: 'what', problem: "doesn't say what came back", example: 'x' }] }) : modelOut({ decision: 'accept', answers: { toward_aim: 'yes', concrete: 'yes', hard: 'no' } })) });
  const s = setup({ jev: unsureJev(), reviewer, cache: new MemoryGateCache() });
  const first = await s.svc.addEntry({ what: BOOKING }) as any;
  assert.equal(first.result, 'needs_changes');
  const retry = await s.svc.addEntry({ what: `  ${BOOKING.toUpperCase()} `, at: new Date(NOW.getTime() - 60_000).toISOString() }) as any;
  assert.equal(retry.result, 'needs_changes', 'case, spaces and a new time are the same write');
  assert.deepEqual(retry.requests, first.requests);
  assert.equal(reviewer.calls.length, 1, 'no second model call');
  assert.equal(s.log.records.at(-1)!.steps.at(-1)!.note, 'the same write was decided before (cache)');
});

test('the cache: an accepted entry keeps its judgement; a new aim, a new day past the expiry or another kind asks again', async () => {
  const reviewer = new FakeReviewer({ haiku: () => modelOut({ decision: 'accept', answers: { toward_aim: 'yes', concrete: 'yes', hard: 'no' }, rationale: 'made the page' }) });
  const s = setup({ jev: unsureJev(), reviewer, cache: new MemoryGateCache() });
  const a = await s.svc.addEntry({ what: BOOKING }) as any;
  assert.equal(a.result, 'done');
  await s.svc.deleteEntry(a.entry.id);
  const b = await s.svc.addEntry({ what: BOOKING }) as any;
  assert.equal(b.entry.toward_aim, true);
  assert.equal(b.entry.rationale, 'made the page');
  assert.equal(b.entry.judged_by, 'haiku', 'the decision keeps the level that made it');
  assert.equal(reviewer.calls.length, 1);
  await s.svc.deleteEntry(b.entry.id);
  const session = await s.svc.addEntry({ what: BOOKING, minutes: 30 }) as any;
  assert.equal(session.result, 'done');
  assert.equal(reviewer.calls.length, 2, 'a session is another write than a move');
  await s.svc.deleteEntry(session.entry.id);
  s.store.aim = { ...AIM, title: '20 paying customers for AimYear Pro', target: 20 };
  await s.svc.deleteEntry((await s.svc.addEntry({ what: BOOKING }) as any).entry.id);
  assert.equal(reviewer.calls.length, 3, 'a changed aim asks again');
  s.setNow(new Date(NOW.getTime() + TTL_MS + 60_000));
  await s.svc.addEntry({ what: BOOKING });
  assert.equal(reviewer.calls.length, 4, 'expired');
});

test('the cache: a write nobody could judge is not remembered; the duplicate check still runs', async () => {
  let down = true;
  const reviewer = new FakeReviewer({ haiku: () => (down ? new Error('down') : modelOut({ decision: 'accept', answers: { toward_aim: 'yes', concrete: 'yes', hard: 'no' } })), opus: () => (down ? new Error('down') : modelOut({ decision: 'accept' })) });
  const s = setup({ jev: unsureJev(), reviewer, cache: new MemoryGateCache() });
  const a = await s.svc.addEntry({ what: BOOKING }) as any;
  assert.equal(a.entry.judged_by, 'none');
  await s.svc.deleteEntry(a.entry.id);
  down = false;
  const b = await s.svc.addEntry({ what: BOOKING }) as any;
  assert.equal(b.entry.judged_by, 'haiku');
  const dup = await s.svc.addEntry({ what: BOOKING }) as any;
  assert.equal(dup.code, 'duplicate');
});

test('the cache key: rules version, kind, normalized write and the aim; per account; small', async () => {
  const k = (v: string, kind: string, w: unknown, aim = AIM) => cacheKey(v, kind, w, aim);
  assert.equal(k('1', 'entry', { what: 'A  b' }), k('1', 'entry', { what: 'a b' }));
  assert.notEqual(k('1', 'entry', { what: 'a b' }), k('2', 'entry', { what: 'a b' }));
  assert.notEqual(k('1', 'entry', { what: 'a b' }), k('1', 'memory', { what: 'a b' }));
  assert.equal(k('1', 'entry', { what: 'a' }), k('1', 'entry', { what: 'a' }, { ...AIM, value: 7, updated_at: 'x' }), 'progress on the aim is not a new aim');
  assert.notEqual(k('1', 'entry', { what: 'a' }), k('1', 'entry', { what: 'a' }, { ...AIM, target: 30 }));
  const c = new MemoryGateCache();
  const d = { kind: 'passed' as const, level: 'haiku' as const, answers: {}, rationale: null, judged_by: 'haiku' as const, broken: [] };
  await c.put('u1', 'k', d, NOW);
  assert.equal(await c.get('u2', 'k', NOW), null, 'per account');
  for (let i = 0; i < 60; i++) await c.put('u1', `k${i}`, d, new Date(NOW.getTime() + i));
  assert.equal(Object.keys(c.byUid.get('u1')!).length, 50);
});

test('rule entry.concrete: any one of the four is enough; "nothing came back yet" is a valid outcome', () => {
  const r = rules().rule('entry.concrete');
  assert.match(r.ask!.yes, /at least ONE of these, and one is enough/);
  assert.match(r.ask!.yes, /Built the booking page and a price list; what came back: nothing yet, nobody saw it/);
  assert.match(r.text, /never a reason to ask again/);
  assert.match(r.text, /Any ONE of the four is enough/);
  assert.equal(rules().rule('verdict.first_week').adjustable, 'no');
  assert.equal(rules().rule('settings.onboarding').level, 'code');
});
