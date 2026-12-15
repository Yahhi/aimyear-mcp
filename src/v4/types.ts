/**
 * The v4 data model (proposals/backend-redesign.md, "Data model"), the parts step 1 stores:
 * entries, the timer, settings and the week's shape. The aim and the path are read (the
 * classifier judges against them) but written from step 2 on.
 */

export const TRACKINGS = ['time', 'moves', 'quiet'] as const;
export type Tracking = (typeof TRACKINGS)[number];
export const AREAS = ['health', 'relations', 'work', 'money', 'happiness'] as const;
export type Area = (typeof AREAS)[number];

/** A working style the judge uses for one person: an id and a version, or none. Off for everyone at first. */
export interface StyleRef { id: string; version: number }

/** v4/.../users/{uid}/settings/main */
/** Who sees finished work in public (Pro): WIP todos for aim work and for named projects. */
export interface PublicWork { aim: boolean; aim_hashtag: string | null; projects: { name: string; hashtag: string | null }[] }
export const NETWORKS = ['wip', 'bluesky'] as const;
export type Network = (typeof NETWORKS)[number];

export interface V4Settings {
  timezone: string;
  tracking: Tracking;
  weekly_target: number;
  /** Working style (proposals/backend-redesign.md, "Working styles"): empty for everyone; not exposed to the person's AI. */
  style: StyleRef | null;
  /** The weekly review email on Sunday evening (Pro); default on. */
  weekly_review_email?: boolean;
  /** Networks that get the day's post (add_post without networks); default every connected one. */
  post_to?: Network[];
  /** Finished work that goes to WIP by itself, 10 minutes later unless cancelled (Pro). Default none. */
  public_work?: PublicWork;
  /** The app's onboarding: why the person came, and the "before" answers (docs/app-first-run.md). */
  onboarding?: Onboarding;
  updated_at: string;
}

/** The reason screen's answers: each picks one of the five onboarding versions. */
export const ONBOARDING_REASONS = ['wish', 'ideas', 'time', 'streaks', 'stuck'] as const;
export type OnboardingReason = (typeof ONBOARDING_REASONS)[number];
/** "When did you last do the hard part: send, ask, publish?" */
export const HARD_LAST_DONE = ['this_week', 'this_month', 'longer', 'never'] as const;
export type HardLastDone = (typeof HARD_LAST_DONE)[number];

/**
 * The "before" (docs/app-first-run.md, 2026-12-08): the person's own answers about where they
 * are, set against the first week on day 7. Every field optional: the app saves each as it is
 * answered. The per-reason question: ideas open_ideas, time free_hours_week, streaks
 * plans_dropped_year (stuck answers with dated entries, wish has none).
 */
export interface OnboardingBefore {
  /** "Last week, how many days did you do something toward this?" 0–7. */
  days_last_week?: number;
  hard_last_done?: HardLastDone;
  /** ideas: "How many ideas are open right now?" */
  open_ideas?: number;
  /** time: "How many free hours do you think you have in a week?" */
  free_hours_week?: number;
  /** streaks: "How many plans did you drop this year?" */
  plans_dropped_year?: number;
  /** "How much in control of your week do you feel?" 1–5. */
  control?: number;
  answered_at?: string;
}
export interface Onboarding {
  reason?: OnboardingReason;
  /** 1–5: the onboarding version shown. */
  version?: number;
  /** Where the person came from (the install referrer's utm_content or utm_campaign), or null. */
  source?: string | null;
  before?: OnboardingBefore;
  /** The control question asked again on day 7, 1–5. */
  control_after?: number;
  control_after_at?: string;
  /** Day 7's "Before and now" review was shown on some device: no other device shows it again. */
  day7_seen?: boolean;
  day7_seen_at?: string;
  updated_at?: string;
}

/** v4/.../users/{uid}/aim/main: the one aim (set_aim). */
export interface V4Aim {
  kind: 'count' | 'done';
  title: string;
  metric?: string;
  baseline?: number;
  target?: number;
  deadline: string;
  why?: string;
  area?: Area;
  /** The latest recorded value (record_progress); a done aim: 1 once done. */
  value?: number;
  /** A count aim: the day the number is expected to start moving (after a launch); no pace line before it (rule verdict.behind). */
  moves_from?: string;
  set_at?: string;
  updated_at?: string;
}

export const STATUSES = ['todo', 'doing', 'done', 'stopped'] as const;
export type Status = (typeof STATUSES)[number];
export const isOpen = (s: Status) => s === 'todo' || s === 'doing';

/** A way to reach the aim (0 to 3). */
export interface Track { id: string; title: string; reach: string }
/** A milestone. */
export interface Stage {
  id: string;
  track: string | null;
  title: string;
  kind: 'count' | 'steps';
  metric: string | null;
  target: number | null;
  /** The latest recorded value of a countable stage. */
  value: number | null;
  due: string | null;
  status: Status;
  done_note: string | null;
  stop_reason: string | null;
  /** When it ended (done or stopped), ISO. */
  ended_at: string | null;
}
/** A concrete action. */
export interface Step {
  id: string;
  stage: string;
  title: string;
  status: Status;
  /** Judged by the gate (rule step.hard); null when nobody could judge. */
  hard: boolean | null;
  done_note: string | null;
  stop_reason: string | null;
  replaced_by: string | null;
  ended_at: string | null;
}
/** v4/.../users/{uid}/path/main: the whole path in one document, so set_path replaces it at once. Order is array order. */
export interface Path { tracks: Track[]; stages: Stage[]; steps: Step[]; updated_at: string }
export const EMPTY_PATH = (): Path => ({ tracks: [], stages: [], steps: [], updated_at: '' });

/** An open step, as the classifier needs it. */
export interface V4Step { id: string; title: string; stage_title?: string; status: Status; /** a step of a later stage, not the current one */ later?: boolean }

/** v4/.../users/{uid}/progress/{target}_{date}: a value of the aim (target "aim") or of a countable stage. */
export interface Progress { id: string; target: string; value: number; date: string; note: string | null; at: string }

/** Who settled a judgement: a gate level, the person (through their AI), or nobody yet (every model level was unavailable). */
export type JudgedBy = 'code' | 'jev' | 'haiku' | 'opus' | 'user' | 'none';

/** v4/.../users/{uid}/entries/{id}: one fact of work. A move has minutes null. */
export interface Entry {
  id: string;
  what: string;
  /** When it happened (a session: when it started), ISO with offset. */
  at: string;
  /** Local date of `at` in the person's timezone, for day queries. */
  date: string;
  /** A session's whole minutes; null for a move. */
  minutes: number | null;
  /** A session's end, ISO; null for a move. */
  ended_at: string | null;
  /** null: not judged yet (every model level was unavailable). */
  toward_aim: boolean | null;
  hard: boolean | null;
  step: string | null;
  /** Plain names for work that is not toward the aim. */
  project: string | null;
  area: Area | null;
  judged_by: JudgedBy;
  rationale: string | null;
  source: 'timer' | 'added';
  created_at: string;
  updated_at: string;
}

/** A session that runs now (in the timer doc until it is stopped). */
/**
 * A session that runs. A session that was paused and continued keeps its first started_at;
 * ran_ms is the time it ran before it was continued at resumed_at (rule timer.pause).
 */
export interface RunningSession { id: string; what: string; started_at: string; project: string | null; area: Area | null; ran_ms?: number; resumed_at?: string }
/** A paused session: the clock stopped at paused_at after ran_ms of work; it waits to be continued or finished. */
export interface PausedSession extends RunningSession { paused_at: string; ran_ms: number }

/** Milliseconds a session has run by `end` (only the time the clock ran). */
export function ranMs(s: RunningSession | PausedSession, end: number): number {
  if ('paused_at' in s && s.paused_at) return s.ran_ms;
  return (s.ran_ms ?? 0) + Math.max(0, end - Date.parse(s.resumed_at ?? s.started_at));
}
/** v4/.../users/{uid}/timer/main */
export interface Timer { running: RunningSession[]; paused?: PausedSession[]; started_at: string | null; updated_at: string }

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Weekday = (typeof WEEKDAYS)[number];
/** A block of the week or of one day. Busy time keeps no title (rule shape.busy_has_no_title). */
export interface ShapeBlock { kind: 'busy' | 'free' | 'aim_meeting'; from: string; to: string; title?: string }
export interface WeekBlock extends ShapeBlock { days: Weekday[] }
/** v4/.../users/{uid}/shape/week */
/** days_off: weekdays the person does not work toward the aim; no morning push on them (docs/notifications.md). */
export interface WeekShape { blocks: WeekBlock[]; days_off?: Weekday[]; updated_at: string }
export const DAY_LEVELS = ['lighter', 'usual', 'fuller', 'none'] as const;
export type DayLevel = (typeof DAY_LEVELS)[number];
/** v4/.../users/{uid}/day_shapes/{date}: an optional change for one day. */
export interface DayShape { date: string; level: DayLevel | null; blocks: ShapeBlock[] | null; updated_at: string }

/** v4/.../users/{uid}/vault/{id}: anything worth remembering about the aim (rules vault.*). */
export const VAULT_KINDS = ['idea', 'person', 'decision', 'note'] as const;
export type VaultKind = (typeof VAULT_KINDS)[number];
export const IDEA_STATUSES = ['waiting', 'taken', 'done', 'let_go'] as const;
export type IdeaStatus = (typeof IDEA_STATUSES)[number];
export const VAULT_SOURCES = ['voice', 'text', 'agent'] as const;
export interface VaultItem {
  id: string;
  kind: VaultKind;
  /** The person's own words. */
  text: string;
  /** For a person: their name (or company), so recall finds them. */
  name: string | null;
  source: (typeof VAULT_SOURCES)[number];
  /** The stage it serves, or null: not placed. */
  stage: string | null;
  /** The track of that stage, or a track alone; null without tracks. */
  track: string | null;
  /** When and why it comes back, one line. */
  fit: string;
  placed_by: 'agent' | 'ai' | null;
  /** Names of people it is about (free words; recall searches them). */
  people: string[];
  /** Ideas only. */
  status: IdeaStatus | null;
  /** An idea taken into the path: the step it became. */
  step: string | null;
  /** Judged by the gate (vault.on_topic). */
  judged_by: JudgedBy;
  created_at: string;
  updated_at: string;
}

/** v4/.../users/{uid}/reviews/{id}: a stored verdict; id is the date (the day's verdict), week-<monday>, or first-week (day 7). */
export interface Verdict {
  id: string;
  date: string;
  label: 'on_track' | 'behind' | 'not_working';
  /** What it was judged on (service.ts verdictBasis); a stored verdict with another basis is stale. */
  basis?: string;
  /** Codes from src/v4/review.ts judge(). */
  reasons: string[];
  /** The model's words (or plain words from code when no model answered). */
  words: string;
  push_first: {
    /** later: the step is in a later stage of its track, pushed forward because no current stage has a hard step. */
    step: { id: string; title: string; stage: string; later: boolean } | null;
    idea: { id: string; text: string } | null;
    /** not_working with no idea to offer: the question to ask the person. */
    question: string | null;
    why: string;
  };
  track: { id: string | null; title: string | null; weeks: number } | null;
  /** Current stages that look done or stale (overdue, preparation only, no open step). */
  stale: { id: string; title: string; why: 'overdue' | 'no_hard_step' | 'no_open_step' }[];
  judged_by: 'opus' | 'code';
  at: string;
  rules_version: string;
}

/** v4/.../users/{uid}/plans/{date}: a day's plan. Routine items are not stored here: they come from the routines, with their ticks. */
export interface PlanItem { id: string; title: string; main: boolean; step: string | null; area: Area | null; done: boolean; done_at: string | null }
export interface RoutineTick { level: 'full' | 'minimum'; count: number; at: string }
export interface DayPlan { date: string; items: PlanItem[]; ticks: Record<string, RoutineTick>; updated_at: string }
/** v4/.../users/{uid}/routines/main: the routines, replaced together. */
export interface Routine { id: string; title: string; minimum: string | null; days: number[]; per_week: number | null; area: Area | null; toward_aim: boolean | null }

/**
 * {root}/users/{uid}/auto_posts/{id}: one automatic WIP todo about finished public work
 * (docs/public-posting.md, "Work posts to WIP, automatic with undo"). queued until post_at
 * (10 minutes after the entry), then posting (claimed) and posted or failed; cancelled by the
 * person. Work on the same project within 2 hours joins a queued todo.
 */
export interface V4AutoPost {
  id: string; key: string; project: string | null; hashtag: string | null;
  parts: string[]; text: string; entries: string[];
  status: 'queued' | 'posting' | 'posted' | 'cancelled' | 'failed';
  post_at: string; attempts: number; post_id: string | null; url: string | null; error: string | null;
  created_at: string; updated_at: string;
}

/** {root}/users/{uid}/emails/{week}: the weekly review email for one week (a Monday), sent at most once. */
export interface ReviewEmail { week: string; status: 'sending' | 'sent' | 'failed'; attempt_at: string; sent_at?: string; message_id?: string; error?: string }
