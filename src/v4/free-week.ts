/**
 * The free first week (docs/pricing.md, "Next version": "The app: a free first week, then Pro";
 * decided 2026-12-08). The app is free for 7 days with everything Pro has, then the paywall;
 * no store trial and no payment details.
 *
 * - It runs 7 days from the day the aim was first saved, whoever saved it (the app or the
 *   person's own agent; her decision 2026-12-08), and is stored once on the person's own
 *   document ({root}/users/{uid}, field free_week) by set_aim. An aim saved before 0.18.0 counts
 *   from its own first date (set_at), so for most of those the week is already over. Changing or
 *   replacing the aim never restarts it; deleting the account deletes it.
 * - After the week, the first-week verdict is still given once without Pro (service.ts
 *   firstWeekReview, "The day-7 verdict is not lost").
 * - Day 1 is the local day the aim was set; day 7 is six days later; the week ends at the local
 *   midnight that starts day 8, in the timezone the account had when the week started.
 * - While it runs, the account is Pro wherever the server checks Pro (src/v4/service.ts hasPro):
 *   reasoned answers, POST /devices, pushes and timer reminders, posting. An agent's token on
 *   the same account gets the same answers. Real Pro (RevenueCat, the v4 mirror,
 *   AIMYEAR_PRO_UIDS) wins over it.
 */
import { addDays, atLocal, daysBetween, localDate } from '../dates.js';

export const FREE_WEEK_DAYS = 7;

/** What is stored: when it started, the local date of day 1, and the timezone it was counted in. */
export interface FreeWeekStart { started_at: string; start_date: string; timezone: string }

/** What the app reads (get_brief, get_settings): where the account stands in its free week. */
export interface FreeWeekView {
  started_at: string;
  /** The local midnight that starts day 8, ISO. */
  ends_at: string;
  /** 1 to 7; stays 7 once the week has ended. */
  day: number;
  ended: boolean;
}

/** Who the account is to the Pro checks: real Pro, the free week, or neither. */
export type Access = 'pro' | 'free_week' | 'free';

export function freeWeekStart(now: Date, timezone: string): FreeWeekStart {
  return { started_at: now.toISOString(), start_date: localDate(now, timezone), timezone };
}

export function freeWeekView(w: FreeWeekStart, now: Date): FreeWeekView {
  const end = atLocal(addDays(w.start_date, FREE_WEEK_DAYS), '00:00', w.timezone);
  const ended = now.getTime() >= end.getTime();
  const today = localDate(now, w.timezone);
  const day = ended ? FREE_WEEK_DAYS : Math.min(FREE_WEEK_DAYS, Math.max(1, daysBetween(w.start_date, today) + 1));
  return { started_at: w.started_at, ends_at: end.toISOString(), day, ended };
}

export const freeWeekRuns = (w: FreeWeekStart | null, now: Date) => !!w && !freeWeekView(w, now).ended;

/** The local dates of the first week: day 1 to day 7. */
export const firstWeekRange = (startDate: string) => ({ from: startDate, to: addDays(startDate, FREE_WEEK_DAYS - 1) });
