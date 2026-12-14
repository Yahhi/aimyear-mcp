/**
 * Step 4: the facts of a day, a week or a month, and the verdict's label (rules verdict.*).
 * Pure: no store, no model. The label is decided here, from facts only, and tested; the model
 * only writes the words and picks the step or the alternative from the candidates given here.
 */
import { addDays, daysBetween, weekStart } from '../dates.js';
import { roundHalf } from '../domain/numbers.js';
import { aimDays, counts, datesOf } from './days.js';
import { currentStages, nextStepOf, stagesOf, trackKeys } from './path.js';
import type { Settings } from './rules.js';
import { isOpen, type Entry, type HardLastDone, type Onboarding, type OnboardingBefore, type OnboardingReason, type Path, type Progress, type Stage, type V4Aim, type VaultItem } from './types.js';
import { itemState } from './vault.js';

export const PERIODS = ['day', 'week', 'month', 'all', 'first_week'] as const;
export type Period = (typeof PERIODS)[number];

/**
 * The dates a period covers: the day; Monday to Sunday; the calendar month; all: the whole
 * record behind the aim, from `allFrom` (the first entry toward the aim, or the aim's start if
 * earlier) to the date; first_week: the 7 days from `allFrom` (day 1 of the free week).
 */
export function periodRange(period: Period, date: string, allFrom?: string): { from: string; to: string } {
  if (period === 'day') return { from: date, to: date };
  if (period === 'first_week') { const from = allFrom ?? date; return { from, to: addDays(from, 6) }; }
  if (period === 'all') return { from: allFrom && allFrom < date ? allFrom : date, to: date };
  if (period === 'week') { const s = weekStart(date); return { from: s, to: addDays(s, 6) }; }
  const from = `${date.slice(0, 7)}-01`;
  const [y, m] = [Number(date.slice(0, 4)), Number(date.slice(5, 7))];
  const to = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  return { from, to };
}

/** Where the aim should be today on the straight line from its start to the target. */
export function expectedNow(aim: V4Aim, startDate: string, today: string): number | null {
  if (aim.kind === 'done' || aim.target === undefined || aim.baseline === undefined) return null;
  // The number is expected to start moving later (rule verdict.behind): no line before that day, then the line starts there.
  if (aim.moves_from) {
    if (today < aim.moves_from) return null;
    if (aim.moves_from > startDate) startDate = aim.moves_from;
  }
  const total = daysBetween(startDate, aim.deadline);
  if (total <= 0) return aim.target;
  const done = Math.min(total, Math.max(0, daysBetween(startDate, today)));
  return aim.baseline + (aim.target - aim.baseline) * (done / total);
}

export interface Facts {
  period: Period; from: string; to: string;
  days_toward_aim: number;
  weekly_target: number;
  /** Each week the period touches: its days toward the aim and whether the target was met. */
  weeks: { week_start: string; days_toward_aim: number; met: boolean }[];
  entries: number;
  /** Moves and sessions toward the aim, counted alike. */
  entries_toward_aim: number;
  moves: number;
  sessions: number;
  /** Hard entries among those toward the aim, by entries (not minutes); null with none toward the aim. */
  hard_share: number | null;
  /** Minutes toward the aim; left out in quiet and moves tracking. */
  minutes_toward_aim?: number;
  steps_done: { id: string; title: string; done_note: string | null; stage: string }[];
  steps_stopped: { id: string; title: string; stop_reason: string | null; stage: string }[];
  stages: { id: string; title: string; track: string | null; status: Stage['status']; current: boolean; kind: Stage['kind']; value: number | null; target: number | null; due: string | null; overdue: boolean }[];
  progress: { target: string; value: number; date: string; note: string | null }[];
  aim: { title: string; kind: V4Aim['kind']; value: number | null; target: number | null; deadline: string; expected_now: number | null } | null;
  /** Period all: every entry toward the aim, oldest first (the last 40): what was tried; its words may say what came back. */
  record?: { date: string; what: string; hard: boolean | null; before_aim: boolean }[];
}

const inRange = (iso: string | null, from: string, to: string) => !!iso && iso.slice(0, 10) >= from && iso.slice(0, 10) <= to;

export function periodFacts(o: {
  period: Period; date: string; today: string; tz: string; aim: V4Aim | null; path: Path; entries: Entry[]; progress: Progress[];
  weeklyTarget: number; minSession: number; quiet: boolean; aimStart: string | null;
  /** Period all: where the record starts; first_week: day 1. */
  allFrom?: string;
}): Facts {
  const { from, to } = periodRange(o.period, o.date, o.allFrom);
  const inPeriod = o.entries.filter(e => datesOf(e, o.tz).some(d => d >= from && d <= to));
  const days = [...aimDays(o.entries, o.tz, o.minSession)].filter(d => d >= from && d <= to);
  const weeks: Facts['weeks'] = [];
  for (let s = weekStart(from); s <= to; s = addDays(s, 7)) {
    const n = [...aimDays(o.entries, o.tz, o.minSession)].filter(d => d >= s && d <= addDays(s, 6)).length;
    weeks.push({ week_start: s, days_toward_aim: n, met: n >= o.weeklyTarget });
  }
  const toward = inPeriod.filter(e => counts(e, o.minSession));
  const cur = new Set(currentStages(o.path).map(s => s.id));
  const facts: Facts = {
    period: o.period, from, to,
    days_toward_aim: days.length, weekly_target: o.weeklyTarget, weeks,
    entries: inPeriod.length, entries_toward_aim: toward.length,
    moves: inPeriod.filter(e => e.minutes === null).length, sessions: inPeriod.filter(e => e.minutes !== null).length,
    hard_share: toward.length ? roundHalf(toward.filter(e => e.hard).length / toward.length, 2) : null,
    steps_done: o.path.steps.filter(s => s.status === 'done' && inRange(s.ended_at, from, to)).map(s => ({ id: s.id, title: s.title, done_note: s.done_note, stage: s.stage })),
    steps_stopped: o.path.steps.filter(s => s.status === 'stopped' && inRange(s.ended_at, from, to)).map(s => ({ id: s.id, title: s.title, stop_reason: s.stop_reason, stage: s.stage })),
    stages: o.path.stages.filter(s => isOpen(s.status) || inRange(s.ended_at, from, to)).map(s => ({
      id: s.id, title: s.title, track: s.track ? o.path.tracks.find(t => t.id === s.track)?.title ?? null : null, status: s.status, current: cur.has(s.id),
      kind: s.kind, value: s.value, target: s.target, due: s.due, overdue: isOpen(s.status) && !!s.due && s.due < o.today,
    })),
    progress: o.progress.filter(p => p.date >= from && p.date <= to).map(p => ({ target: p.target, value: p.value, date: p.date, note: p.note })),
    aim: o.aim ? {
      title: o.aim.title, kind: o.aim.kind, value: o.aim.value ?? o.aim.baseline ?? null, target: o.aim.target ?? null, deadline: o.aim.deadline,
      expected_now: o.aimStart ? roundOrNull(expectedNow(o.aim, o.aimStart, o.today)) : null,
    } : null,
  };
  if (!o.quiet) facts.minutes_toward_aim = toward.reduce((a, e) => a + (e.minutes ?? 0), 0);
  if (o.period === 'all' || o.period === 'first_week') {
    facts.record = [...toward].sort((a, b) => a.at.localeCompare(b.at)).slice(-40)
      .map(e => ({ date: e.date, what: e.what, hard: e.hard, before_aim: !!o.aimStart && e.date < o.aimStart }));
  }
  return facts;
}
const roundOrNull = (x: number | null) => (x === null ? null : roundHalf(x, 1));

/** The facts in plain words (no minutes, no percentages). */
export function factsSentence(f: Facts): string {
  const when = f.period === 'day' ? (f.from) : f.period === 'week' ? `the week of ${f.from}` : f.period === 'first_week' ? `The first week, ${f.from} to ${f.to}` : f.period === 'all' ? `Since ${f.from}` : f.from.slice(0, 7);
  const parts = [
    f.period === 'all' ? `${when}: ${f.entries_toward_aim} entr${f.entries_toward_aim === 1 ? 'y' : 'ies'} toward the aim${f.hard_share !== null ? `, ${f.hard_share >= 0.5 ? 'mostly' : f.hard_share > 0 ? 'some' : 'none'} on the hard part` : ''}, on ${f.days_toward_aim} day${f.days_toward_aim === 1 ? '' : 's'} in ${f.weeks.length} week${f.weeks.length === 1 ? '' : 's'}.` :
    f.period === 'day' ? `${when}: ${f.days_toward_aim ? 'a day toward the aim' : 'not a day toward the aim'}, ${f.entries} entr${f.entries === 1 ? 'y' : 'ies'}, ${f.entries_toward_aim} toward the aim.`
      : `${when}: ${f.days_toward_aim} day${f.days_toward_aim === 1 ? '' : 's'} toward the aim${f.period === 'week' ? ` of ${f.weekly_target}` : f.period === 'first_week' ? '' : `, ${f.weeks.filter(w => w.met).length} of ${f.weeks.length} weeks met the target`}; ${f.entries_toward_aim} entr${f.entries_toward_aim === 1 ? 'y' : 'ies'} toward the aim${f.hard_share !== null ? `, ${f.hard_share >= 0.5 ? 'mostly' : f.hard_share > 0 ? 'some' : 'none'} on the hard part` : ''}.`,
    f.steps_done.length ? `Done: ${f.steps_done.map(s => `"${s.title}"`).join(', ')}.` : '',
    f.steps_stopped.length ? `Stopped: ${f.steps_stopped.map(s => `"${s.title}"`).join(', ')}.` : '',
    f.progress.length ? `The number moved ${f.progress.length} time${f.progress.length === 1 ? '' : 's'}.` : '',
  ];
  return parts.filter(Boolean).join(' ');
}

// ---------- the verdict's label ----------

export const LABELS = ['on_track', 'behind', 'not_working'] as const;
export type Label = (typeof LABELS)[number];

/**
 * An open step the verdict may push. current: in its track's current stage (else a later stage
 * of the track: pushing it means moving it forward); next: the first open step of its stage.
 */
export interface StepCandidate { id: string; title: string; stage: string; stage_id: string; track: string | null; hard: boolean | null; current: boolean; next: boolean }
/** A current stage that looks done or stale: overdue, or with no open step on the hard part, or with no open step at all. */
export interface StaleStage { id: string; title: string; why: 'overdue' | 'no_hard_step' | 'no_open_step' }
export interface IdeaCandidate { id: string; text: string; fit: string }

export interface Judgement {
  label: Label;
  /** Why, as codes: week_short, below_line, stage_overdue, effort_without_outcome, too_early, past_record (a new aim with earlier entries behind it), fine; the first week (service.ts): first_week, first_week_short. */
  reasons: string[];
  /** not_working: the track (title, or null for the whole path) that has had effort and no outcome. */
  track: { id: string | null; title: string | null; weeks: number } | null;
  /** behind / on_track: the steps the model may pick from (open steps of current stages, hard first). */
  steps: StepCandidate[];
  /** not_working: ideas the model may offer instead (waiting for that track, or not placed). */
  ideas: IdeaCandidate[];
  /** The pick when no model answers (see pickFallback). */
  fallback_step: StepCandidate | null;
  /** Current stages that look done or stale: the verdict may say "stop or reorder it". */
  stale: StaleStage[];
}

/**
 * The label, from facts only (rules verdict.not_working, verdict.behind, verdict.on_track).
 * `entries` must cover at least the last not_working_weeks full weeks and this one;
 * `progress` all values of the aim and the stages.
 */
export function judge(o: {
  today: string; tz: string; aim: V4Aim; aimStart: string; path: Path; entries: Entry[]; progress: Progress[]; vault: VaultItem[];
  weeklyTarget: number; settings: Pick<Settings, 'not_working_weeks' | 'behind_margin' | 'min_session_minutes'>;
}): Judgement {
  const s = o.settings;
  const thisWeek = weekStart(o.today);
  const firstWeek = addDays(thisWeek, -7 * s.not_working_weeks);
  const aimWeeks = Math.floor(daysBetween(weekStart(o.aimStart), thisWeek) / 7);
  const steps = stepCandidates(o.path);
  const stale = staleStages(o.path, o.today);
  const base = { steps, ideas: [] as IdeaCandidate[], fallback_step: pickFallback(steps), track: null, stale };

  // ---- not working: effort every week, and nothing moved ----
  if (aimWeeks >= s.not_working_weeks) {
    const keys = trackKeys(o.path);
    for (const key of keys) {
      const stages = stagesOf(o.path, key);
      if (!stages.length) continue;
      const stageIds = new Set(stages.map(x => x.id));
      const stepIds = new Set(o.path.steps.filter(x => stageIds.has(x.stage)).map(x => x.id));
      const onTrack = (e: Entry) => counts(e, s.min_session_minutes) && (keys.length === 1 ? true : !!e.step && stepIds.has(e.step));
      let effortWeeks = 0;
      for (let w = firstWeek; w < thisWeek; w = addDays(w, 7)) {
        if (o.entries.some(e => onTrack(e) && datesOf(e, o.tz).some(d => d >= w && d <= addDays(w, 6)))) effortWeeks++;
      }
      if (effortWeeks < s.not_working_weeks) continue;
      const moved = movedSince(o.progress, firstWeek, t => t === 'aim' || stageIds.has(t))
        || stages.some(x => x.status === 'done' && !!x.ended_at && x.ended_at.slice(0, 10) >= firstWeek);
      if (moved) continue;
      const track = key ? o.path.tracks.find(t => t.id === key) ?? null : null;
      const ideas = o.vault.filter(v => v.kind === 'idea' && v.status === 'waiting' && (v.track === key && key !== null || itemState(v, o.path) === 'unplaced' || (v.stage && stageIds.has(v.stage))))
        .slice(0, 8).map(v => ({ id: v.id, text: v.text, fit: v.fit }));
      const trackSteps = steps.filter(x => x.track === key);
      return { ...base, label: 'not_working', reasons: ['effort_without_outcome'], track: { id: key, title: track?.title ?? null, weeks: effortWeeks }, ideas, steps: trackSteps.length ? trackSteps : steps, fallback_step: pickFallback(trackSteps.length ? trackSteps : steps) };
    }
  }

  // ---- behind ----
  const reasons: string[] = [];
  if (aimWeeks >= 1) {
    const last = addDays(thisWeek, -7);
    const lastDays = [...aimDays(o.entries, o.tz, s.min_session_minutes)].filter(d => d >= last && d <= addDays(last, 6)).length;
    if (lastDays < o.weeklyTarget) reasons.push('week_short');
  }
  const expected = expectedNow(o.aim, o.aimStart, o.today);
  if (expected !== null && o.aim.target !== undefined && o.aim.baseline !== undefined) {
    const value = o.aim.value ?? o.aim.baseline;
    const span = Math.abs(o.aim.target - o.aim.baseline);
    const up = o.aim.target >= o.aim.baseline;
    const gap = up ? expected - value : value - expected;
    if (gap > s.behind_margin * span) reasons.push('below_line');
  }
  if (currentStages(o.path).some(x => !!x.due && x.due < o.today)) reasons.push('stage_overdue');
  if (reasons.length) return { ...base, label: 'behind', reasons };
  return { ...base, label: 'on_track', reasons: [aimWeeks < 1 ? 'too_early' : 'fine'] };
}

const movedSince = (progress: Progress[], from: string, about: (target: string) => boolean) => {
  // A value went up (or down toward a lower target: any change counts as the number moving) since `from`, against the last value before it.
  const byTarget = new Map<string, Progress[]>();
  for (const p of progress) if (about(p.target)) byTarget.set(p.target, [...(byTarget.get(p.target) ?? []), p]);
  for (const list of byTarget.values()) {
    const sorted = list.sort((a, b) => a.date.localeCompare(b.date));
    const before = sorted.filter(p => p.date < from).at(-1);
    const after = sorted.filter(p => p.date >= from);
    if (after.some(p => before ? p.value !== before.value : true)) return true;
  }
  return false;
};

/**
 * Every open step of each track: the current stage's open steps first, in path order, then the
 * open steps of the track's later stages (current: false). The model sees them all, so it never
 * says "the only open step" when a later stage holds hard steps.
 */
export function stepCandidates(p: Path): StepCandidate[] {
  const out: StepCandidate[] = [];
  for (const key of trackKeys(p)) {
    const stages = stagesOf(p, key).filter(s => isOpen(s.status));
    stages.forEach((st, i) => {
      const next = nextStepOf(p, st.id);
      for (const s of p.steps.filter(x => x.stage === st.id && isOpen(x.status))) {
        out.push({ id: s.id, title: s.title, stage: st.title, stage_id: st.id, track: st.track, hard: s.hard, current: i === 0, next: next?.id === s.id });
      }
    });
  }
  return out.slice(0, 40);
}

/**
 * What to push when no model answers: the next step of a current stage (path order), hard
 * ones first; when no current stage has a hard open step, a hard step of a later stage, moved
 * forward (rule method.hard_first wins over the stage order).
 */
export function pickFallback(c: StepCandidate[]): StepCandidate | null {
  const nexts = c.filter(x => x.current && x.next);
  const hardNext = nexts.find(x => x.hard === true);
  if (hardNext) return hardNext;
  if (!c.some(x => x.current && x.hard === true)) {
    const later = c.find(x => !x.current && x.hard === true);
    if (later) return later;
  }
  return nexts[0] ?? c[0] ?? null;
}

/** Current stages that look done or stale. */
export function staleStages(p: Path, today: string): StaleStage[] {
  return currentStages(p).flatMap(st => {
    const open = p.steps.filter(x => x.stage === st.id && isOpen(x.status));
    const why: StaleStage['why'] | null = st.due && st.due < today ? 'overdue' : !open.length ? 'no_open_step' : open.every(x => x.hard === false) ? 'no_hard_step' : null;
    return why ? [{ id: st.id, title: st.title, why }] : [];
  });
}

// ---------- day 7: the first week against the "before" ----------

/** The per-reason question of the "before" (docs/app-first-run.md); stuck and wish have none. */
const REASON_QUESTION = { ideas: 'open_ideas', time: 'free_hours_week', streaks: 'plans_dropped_year' } as const;

/**
 * The first week (day 1 to day 7 of the free week) next to the person's own "before"
 * (get_review period first_week, rule verdict.first_week). Numbers only; the verdict says what
 * they mean. A missing "before" answer is null, never a guess.
 */
export interface FirstWeek {
  from: string; to: string;
  /** 1 to 7: the day of the first week today (7 once it is over). */
  day: number;
  /** The 7 days are over (today is after day 7). */
  ended: boolean;
  before: OnboardingBefore | null;
  days_toward_aim: { before: number | null; week: number };
  /** Entries on the hard part this week, and when the person said they last did it. */
  hard: { before_last_done: HardLastDone | null; week: number; first_on: string | null };
  /** What came back: the week's entries toward the aim (their words may say it), steps done with their done notes, the number's values. */
  came_back: {
    entries: { date: string; what: string; hard: boolean | null }[];
    steps_done: { title: string; done_note: string | null; on: string | null }[];
    progress: { target: string; value: number; date: string; note: string | null }[];
  };
  control: { before: number | null; after: number | null };
  /** The per-reason question: its answer before, and the same thing now where the record has it (ideas: waiting ideas in the vault; time: hours toward the aim, not in quiet or moves tracking). */
  by_reason: { reason: OnboardingReason; question: string; before: number | null; week: number | null } | null;
}

export function firstWeekOf(o: { facts: Facts; today: string; onboarding: Onboarding | undefined; path: Path; vault: VaultItem[]; quiet: boolean }): FirstWeek {
  const f = o.facts;
  const before = o.onboarding?.before ?? null;
  const record = f.record ?? [];
  const hard = record.filter(e => e.hard === true);
  const reason = o.onboarding?.reason;
  const q = reason && reason in REASON_QUESTION ? REASON_QUESTION[reason as keyof typeof REASON_QUESTION] : null;
  const weekValue = q === 'open_ideas' ? o.vault.filter(v => v.kind === 'idea' && v.status === 'waiting').length
    : q === 'free_hours_week' && !o.quiet && f.minutes_toward_aim !== undefined ? roundHalf(f.minutes_toward_aim / 60, 1) : null;
  return {
    from: f.from, to: f.to,
    day: Math.min(7, Math.max(1, daysBetween(f.from, o.today) + 1)),
    ended: o.today > f.to,
    before,
    days_toward_aim: { before: before?.days_last_week ?? null, week: f.days_toward_aim },
    hard: { before_last_done: before?.hard_last_done ?? null, week: hard.length, first_on: hard[0]?.date ?? null },
    came_back: {
      entries: record.map(e => ({ date: e.date, what: e.what, hard: e.hard })),
      steps_done: f.steps_done.map(s => ({ title: s.title, done_note: s.done_note, on: o.path.steps.find(x => x.id === s.id)?.ended_at?.slice(0, 10) ?? null })),
      progress: f.progress,
    },
    control: { before: before?.control ?? null, after: o.onboarding?.control_after ?? null },
    by_reason: reason && q ? { reason, question: q, before: (before?.[q] as number | undefined) ?? null, week: weekValue } : null,
  };
}

const HARD_WORDS: Record<HardLastDone, string> = { this_week: 'the week before', this_month: 'earlier this month', longer: 'longer ago', never: 'never' };
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The first week against the "before", in plain words from the numbers only (no praise, no softening). */
export function firstWeekSentence(w: FirstWeek): string {
  const d = w.days_toward_aim, h = w.hard;
  const days = d.before === null ? `${plural(d.week, 'day')} toward the aim.`
    : d.week > d.before ? `${plural(d.week, 'day')} toward the aim, against ${d.before} the week before: ${d.week - d.before} more.`
      : d.week === d.before ? `${plural(d.week, 'day')} toward the aim, the same as the week before.`
        : `${plural(d.week, 'day')} toward the aim, against ${d.before} the week before: ${d.before - d.week} fewer.`;
  const hardWords = `${h.week ? `${plural(h.week, 'entry', 'entries')} on the hard part` : 'Nothing on the hard part'}${h.before_last_done ? ` (before: last done ${HARD_WORDS[h.before_last_done]})` : ''}.`;
  const back = w.came_back.steps_done.length || w.came_back.progress.length
    ? `${w.came_back.steps_done.length ? `${plural(w.came_back.steps_done.length, 'step')} done` : ''}${w.came_back.steps_done.length && w.came_back.progress.length ? ', ' : ''}${w.came_back.progress.length ? `the number moved ${plural(w.came_back.progress.length, 'time')}` : ''}.`
    : w.came_back.entries.length ? 'No step done and the number did not move.' : 'Nothing on the record toward the aim.';
  const c = w.control;
  const control = c.before !== null && c.after !== null ? ` In control of the week: ${c.before} of 5 before, ${c.after} now.` : '';
  return `The first week, ${w.ended ? 'all 7 days' : `day ${w.day} of 7`}: ${days} ${hardWords} ${back[0].toUpperCase()}${back.slice(1)}${control}`;
}
