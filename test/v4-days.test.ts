/** Days toward the aim (rule count.day_toward_aim): moves and sessions count the same, under 2 minutes is ignored. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aimDays, datesOf, weekFacts, weekSentence } from '../src/v4/days.js';
import type { Entry } from '../src/v4/types.js';

const TZ = 'Europe/Madrid';
let n = 0;
const entry = (o: Partial<Entry> & { date: string }): Entry => ({
  id: `e${n++}`, what: 'x', at: `${o.date}T10:00:00+01:00`, minutes: null, ended_at: null,
  toward_aim: true, hard: false, step: null, project: null, area: null, judged_by: 'jev', rationale: null,
  source: 'added', created_at: '', updated_at: '', ...o,
});
const session = (date: string, minutes: number, o: Partial<Entry> = {}) => {
  const at = `${date}T10:00:00+01:00`;
  return entry({ date, at, minutes, ended_at: new Date(Date.parse(at) + minutes * 60_000).toISOString(), ...o });
};

test('a move and a session count the same: one day each, never weighted by minutes', () => {
  const days = aimDays([entry({ date: '2026-12-07' }), session('2026-12-08', 240), session('2026-12-08', 5)], TZ, 2);
  assert.deepEqual([...days].sort(), ['2026-12-07', '2026-12-08']);
  const w = weekFacts([entry({ date: '2026-12-07' }), session('2026-12-08', 240)], '2026-12-09', TZ, 4, 2);
  assert.equal(w.days_toward_aim, 2);
  assert.equal(w.entries_toward_aim, 2);
});

test('a session under 2 minutes is ignored; 2 minutes counts', () => {
  assert.equal(aimDays([session('2026-12-07', 1)], TZ, 2).size, 0);
  assert.equal(aimDays([session('2026-12-07', 2)], TZ, 2).size, 1);
});

test('only entries judged toward the aim count; unjudged ones don\'t', () => {
  const days = aimDays([entry({ date: '2026-12-07', toward_aim: false }), entry({ date: '2026-12-08', toward_aim: null }), entry({ date: '2026-12-09' })], TZ, 2);
  assert.deepEqual([...days], ['2026-12-09']);
});

test('a session across midnight counts on both days', () => {
  const at = '2026-12-07T23:30:00+01:00';
  const e = entry({ date: '2026-12-07', at, minutes: 60, ended_at: new Date(Date.parse(at) + 3600_000).toISOString() });
  assert.deepEqual(datesOf(e, TZ), ['2026-12-07', '2026-12-08']);
});

test('weeks run Monday to Sunday in the person\'s timezone; the week\'s facts and its sentence', () => {
  // 2026-12-06 is a Sunday: last week.
  const entries = [entry({ date: '2026-12-06' }), entry({ date: '2026-12-07' }), entry({ date: '2026-12-09' })];
  const w = weekFacts(entries, '2026-12-09', TZ, 4, 2);
  assert.equal(w.week_start, '2026-12-07');
  assert.equal(w.week_end, '2026-12-13');
  assert.deepEqual(w.dates, ['2026-12-07', '2026-12-09']);
  assert.equal(w.days_left, 5);
  assert.equal(w.met, false);
  assert.equal(weekSentence(w), '2 of 4 days toward the aim this week. 2 more to go, 5 days left including today.');
});

test('weeks in a row: past weeks that met the target, plus this one once met', () => {
  const weekOf = (monday: string, k: number) => Array.from({ length: k }, (_, i) => entry({ date: new Date(Date.parse(`${monday}T12:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10) }));
  const entries = [...weekOf('2026-11-16', 1), ...weekOf('2026-11-23', 4), ...weekOf('2026-11-30', 5), ...weekOf('2026-12-07', 2)];
  const w = weekFacts(entries, '2026-12-09', TZ, 2, 2);
  assert.equal(w.met, true);
  assert.equal(w.weeks_in_a_row, 3, 'this week, and the two before; the week of 11-16 had only 1 day');
  assert.match(weekSentence(w), /target is met, 3 weeks in a row/);
  const notYet = weekFacts(entries, '2026-12-09', TZ, 3, 2);
  assert.equal(notYet.weeks_in_a_row, 2, 'this week is not met yet, so only the weeks before count');
});

test('a week that can no longer be met is said plainly, without a broken streak', () => {
  const w = weekFacts([], '2026-12-13', TZ, 4, 2);
  assert.equal(weekSentence(w), '0 of 4 days toward the aim this week. 4 more would be needed with 1 day left; a missed week is ordinary.');
});
