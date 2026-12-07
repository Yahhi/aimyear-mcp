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
export interface V4Settings {
  timezone: string;
  tracking: Tracking;
  weekly_target: number;
  /** Working style (proposals/backend-redesign.md, "Working styles"): empty for everyone; not exposed to the person's AI. */
  style: StyleRef | null;
  updated_at: string;
}

/** v4/.../users/{uid}/aim/main. Written from step 2 (set_aim); step 1 reads it to judge entries. */
export interface V4Aim {
  kind: 'count' | 'done';
  title: string;
  metric?: string;
  baseline?: number;
  target?: number;
  deadline: string;
  why?: string;
  area?: Area;
}

/** A step of the path, as far as the classifier needs it (step 2 owns the rest). */
export interface V4Step { id: string; title: string; stage_title?: string; status: 'todo' | 'doing' | 'done' | 'stopped' }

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
export interface RunningSession { id: string; what: string; started_at: string; project: string | null; area: Area | null }
/** v4/.../users/{uid}/timer/main */
export interface Timer { running: RunningSession[]; started_at: string | null; updated_at: string }

export const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const;
export type Weekday = (typeof WEEKDAYS)[number];
/** A block of the week or of one day. Busy time keeps no title (rule shape.busy_has_no_title). */
export interface ShapeBlock { kind: 'busy' | 'free' | 'aim_meeting'; from: string; to: string; title?: string }
export interface WeekBlock extends ShapeBlock { days: Weekday[] }
/** v4/.../users/{uid}/shape/week */
export interface WeekShape { blocks: WeekBlock[]; updated_at: string }
export const DAY_LEVELS = ['lighter', 'usual', 'fuller', 'none'] as const;
export type DayLevel = (typeof DAY_LEVELS)[number];
/** v4/.../users/{uid}/day_shapes/{date}: an optional change for one day. */
export interface DayShape { date: string; level: DayLevel | null; blocks: ShapeBlock[] | null; updated_at: string }
