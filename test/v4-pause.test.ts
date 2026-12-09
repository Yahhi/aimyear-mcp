// Rule timer.pause: paused work stops its clock and stays open until it is continued or
// finished; only the minutes the clock ran count (her ask, 2026-12-09).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NOW, setup, sureJev } from './v4-fakes.js';

const at = (min: number) => new Date(NOW.getTime() + min * 60_000);

test('pause, continue, finish: one entry from the first start, with only the minutes the clock ran', async () => {
  const s = setup({ jev: sureJev() });
  const started = await s.svc.startWork({ what: 'Prepare AimYear for the stores' }) as any;
  const id = started.session.id;

  s.setNow(at(35));
  const p = await s.svc.pauseWork({}) as any;
  assert.equal(p.result, 'done');
  assert.equal(p.paused.ran_ms, 35 * 60_000);
  assert.match(p.speak, /Paused "Prepare AimYear for the stores" after 35 min/);

  // Nothing runs; the brief shows the paused work with its minutes so far.
  s.setNow(at(80));
  const b = await s.svc.getBrief() as any;
  assert.deepEqual(b.running, []);
  assert.equal(b.paused.length, 1);
  assert.equal(b.paused[0].minutes_so_far, 35);
  assert.match(b.speak, /Paused, unfinished: "Prepare AimYear for the stores" \(35 min so far\)/);

  // Continue by id: the same session runs again from now.
  const c = await s.svc.startWork({ session_id: id }) as any;
  assert.equal(c.result, 'done');
  assert.equal(c.session.id, id);
  assert.match(c.speak, /Continued: "Prepare AimYear for the stores" \(35 min so far\)/);

  s.setNow(at(100));
  const stop = await s.svc.stopWork({ what: 'Submitted the build to TestFlight; no review yet' }) as any;
  assert.equal(stop.result === 'done' || stop.result === 'done_with_changes', true, stop.speak);
  assert.equal(stop.entry.minutes, 55, '35 before the pause, 20 after; the 45-minute break does not count');
  assert.equal(stop.entry.at, NOW.toISOString(), 'the entry starts when the work first started');
  const t = await s.store.getTimer();
  assert.deepEqual([t.running.length, (t.paused ?? []).length], [0, 0]);
});

test('finishing paused work without continuing it; the same words continue it too', async () => {
  const s = setup({ jev: sureJev() });
  await s.svc.startWork({ what: 'Write the pilot offer' });
  s.setNow(at(25));
  await s.svc.pauseWork({});

  // The same words continue it instead of starting new work.
  s.setNow(at(60));
  const again = await s.svc.startWork({ what: 'write the  pilot offer' }) as any;
  assert.equal(again.continued, true);
  s.setNow(at(70));
  await s.svc.pauseWork({});

  // Finished from the paused card hours later: the minutes stop at the pause.
  s.setNow(at(400));
  const stop = await s.svc.stopWork({ what: 'Wrote the pilot offer: one page, 3 prices' }) as any;
  assert.equal(stop.entry.minutes, 35);
  assert.equal((await s.store.getEntry(stop.entry.id))!.ended_at, at(70).toISOString());
});

test('pause asks which one when several run, and refuses when nothing runs', async () => {
  const s = setup({ jev: sureJev() });
  assert.equal((await s.svc.pauseWork({}) as any).code, 'not_running');
  await s.svc.startWork({ what: 'Write the pilot offer' });
  await s.svc.startWork({ what: 'Answer support mail', project: 'support' });
  const r = await s.svc.pauseWork({}) as any;
  assert.equal(r.result, 'needs_changes');
  assert.equal(r.requests[0].field, 'session_id');
  assert.equal((await s.svc.startWork({ session_id: 'nope' }) as any).code, 'not_paused');
});

test('a paused session is not running: the Lock Screen and the stand-up see nothing', async () => {
  const s = setup({ jev: sureJev() });
  await s.svc.startWork({ what: 'Write the pilot offer' });
  s.setNow(at(10));
  await s.svc.pauseWork({});
  const t = await s.store.getTimer();
  assert.equal(t.running.length, 0);
  assert.equal(t.started_at, null);
});

test('the Lock Screen counts a continued session from where its clock would have started', async () => {
  const { liveContent } = await import('../src/v4/push.js');
  const s = setup({ jev: sureJev() });
  const st = await s.svc.startWork({ what: 'Write the pilot offer' }) as any;
  s.setNow(at(30));
  await s.svc.pauseWork({});
  s.setNow(at(90));
  await s.svc.startWork({ session_id: st.session.id });
  const c = liveContent(await s.store.getTimer(), null)!;
  assert.equal(c.startedAt, Math.floor(at(60).getTime() / 1000), '30 min already ran, so the clock shows 30:00 at the continue');
});
