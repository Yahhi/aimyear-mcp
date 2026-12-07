/**
 * Days toward the aim (rule count.day_toward_aim): a local day with at least one entry judged
 * toward the aim, a move or a session of min_session_minutes or more. Moves and sessions count
 * the same; minutes never add weight. A session across midnight counts on both days. Weeks run
 * Monday to Sunday in the person's timezone.
 */
import { addDays, localDate, weekStart } from '../dates.js';
import type { Entry } from './types.js';

/** The local dates an entry covers: a move its date, a session every date from its start to its end. */
export function datesOf(e: Entry, tz: string): string[] {
  if (e.minutes === null || !e.ended_at) return [e.date];
  const first = localDate(new Date(e.at), tz);
  const last = localDate(new Date(e.ended_at), tz);
  const out = [first];
  for (let d = first; d < last && out.length < 3; ) { d = addDays(d, 1); out.push(d); }
  return out;
}

/** Whether an entry counts toward a day toward the aim. */
export const counts = (e: Entry, minSessionMinutes: number) =>
  e.toward_aim === true && (e.minutes === null || e.minutes >= minSessionMinutes);

/** The set of local dates toward the aim, from these entries. */
export function aimDays(entries: Entry[], tz: string, minSessionMinutes: number): Set<string> {
  const days = new Set<string>();
  for (const e of entries) if (counts(e, minSessionMinutes)) for (const d of datesOf(e, tz)) days.add(d);
  return days;
}

export interface WeekFacts {
  week_start: string;
  week_end: string;
  days_toward_aim: number;
  weekly_target: number;
  met: boolean;
  /** The dates of the week that were toward the aim. */
  dates: string[];
  /** Days left in the week after today, today included. */
  days_left: number;
  /** Entries toward the aim this week: moves and sessions, counted alike. */
  entries_toward_aim: number;
  /** Weeks in a row that met the target, counting this week only once it is met. */
  weeks_in_a_row: number;
}

/**
 * This week's facts. `entries` should cover this week and the earlier weeks to count
 * weeks_in_a_row over (the caller decides how far back; 12 weeks is plenty).
 */
export function weekFacts(entries: Entry[], today: string, tz: string, weeklyTarget: number, minSessionMinutes: number): WeekFacts {
  const start = weekStart(today), end = addDays(start, 6);
  const days = aimDays(entries, tz, minSessionMinutes);
  const inWeek = (d: string, s: string) => d >= s && d <= addDays(s, 6);
  const dates = [...days].filter(d => inWeek(d, start)).sort();
  const met = dates.length >= weeklyTarget;
  let row = met ? 1 : 0;
  for (let s = addDays(start, -7); ; s = addDays(s, -7)) {
    const n = [...days].filter(d => inWeek(d, s)).length;
    if (n < weeklyTarget) break;
    row++;
    if (row > 520) break;
  }
  const entriesToward = entries.filter(e => counts(e, minSessionMinutes) && datesOf(e, tz).some(d => inWeek(d, start))).length;
  return { week_start: start, week_end: end, days_toward_aim: dates.length, weekly_target: weeklyTarget, met, dates, days_left: 7 - (dayIndex(today, start)), entries_toward_aim: entriesToward, weeks_in_a_row: row };
}

const dayIndex = (d: string, start: string) => Math.round((Date.parse(`${d}T12:00:00Z`) - Date.parse(`${start}T12:00:00Z`)) / 86_400_000);

/** "3 of 4 days toward the aim this week" and the weeks in a row, in words (never minutes). */
export function weekSentence(w: WeekFacts): string {
  const base = `${w.days_toward_aim} of ${w.weekly_target} day${w.weekly_target === 1 ? '' : 's'} toward the aim this week`;
  if (w.met) return `${base}: the target is met${w.weeks_in_a_row > 1 ? `, ${w.weeks_in_a_row} weeks in a row` : ''}.`;
  const need = w.weekly_target - w.days_toward_aim;
  if (need > w.days_left) return `${base}. ${need} more would be needed with ${w.days_left} day${w.days_left === 1 ? '' : 's'} left; a missed week is ordinary.`;
  return `${base}. ${need} more to go, ${w.days_left} day${w.days_left === 1 ? '' : 's'} left including today.`;
}
