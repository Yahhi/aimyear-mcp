/**
 * One person's old data (users/{uid}/...) mapped to the v4 layout ({root}/users/{uid}/...),
 * as a pure function so it is tested without Firestore. scripts/v4-migrate.ts reads, calls
 * this, prints counts, and writes only with --apply.
 *
 *  - the aim: goal → aim; its baselineHistory → the baseline (first value), the latest value,
 *    and one progress record per later value. Levers and keyword lists are dropped.
 *  - the path: tracks as they are; milestones → stages (retired → stopped, with a reason that
 *    says it came over without one); steps → steps in their order, hard from the old lever's
 *    kind when it had one (else null: not judged). Done steps keep their date as ended_at and
 *    make no new entry (their sessions and moves are the record).
 *  - the record: ended sessions (2 minutes or more) and moves → entries with their own dates;
 *    the old classification gives toward_aim / hard (main_step and goal_hard: toward, hard;
 *    goal_comfortable: toward; other_project and life: not toward), judged_by "code".
 *  - routines, settings (timezone, tracking, weekly target, weekly email, post_to, public
 *    projects with their WIP hashtags) and the vault (idea-treasury's ideas: planned → taken,
 *    dropped → let_go).
 * Not carried over: day plans, commitments, devices, social logins and posts, timers that
 * still run, weights. Ids are kept, so running it twice writes the same documents.
 */
import { localDate } from '../dates.js';
import type { Classification, Goal, Move, Path as OldPath, Profile, Routine as OldRoutine, Session } from '../types.js';
import type { Area, Entry, Path, Progress, Routine, Stage, Status, Step, V4Aim, V4Settings, VaultItem } from './types.js';

/** idea-treasury's vault entry (users/{uid}/vault/{id}); absent on users who never had it. */
export interface OldVaultEntry {
  id: string; kind: 'idea' | 'person' | 'decision' | 'note'; text: string; source?: 'voice' | 'text' | 'agent';
  milestoneId?: string | null; trackId?: string | null; fit?: string; placedBy?: 'agent' | 'ai' | null;
  status?: 'waiting' | 'planned' | 'done' | 'dropped'; stepId?: string; createdAt: string; updatedAt: string;
}

export interface OldData {
  goal: Goal | null;
  path: OldPath | null;
  profile: Partial<Profile> | null;
  routines: OldRoutine[];
  sessions: Session[];
  moves: Move[];
  vault: OldVaultEntry[];
}

export interface V4Data {
  aim: V4Aim | null;
  path: Path;
  progress: Progress[];
  entries: Entry[];
  routines: Routine[];
  settings: V4Settings;
  vault: VaultItem[];
  skipped: { sessions_running: number; sessions_short: number; steps_without_stage: number };
}

const CARRIED = 'carried over from the old AimYear';

function judged(c: Classification | undefined, unclassified?: boolean): Pick<Entry, 'toward_aim' | 'hard' | 'judged_by' | 'rationale'> {
  if (unclassified || !c) return { toward_aim: null, hard: null, judged_by: 'none', rationale: `${CARRIED}, not classified there` };
  const toward = c === 'main_step' || c === 'goal_hard' || c === 'goal_comfortable';
  return { toward_aim: toward, hard: toward ? c !== 'goal_comfortable' : null, judged_by: 'code', rationale: `${CARRIED} (its classification: ${c})` };
}

const stageStatus = (s: string): Status => s === 'retired' ? 'stopped' : s === 'done' ? 'done' : s === 'doing' ? 'doing' : 'todo';
const stepStatus = (s: string): Status => s === 'done' ? 'done' : s === 'doing' ? 'doing' : 'todo';

export function migrateUser(old: OldData, o: { defaultTz: string; now: Date; minSessionMinutes?: number }): V4Data {
  const nowIso = o.now.toISOString();
  const tz = old.profile?.timezone || o.defaultTz;
  const minSession = o.minSessionMinutes ?? 2;
  const g = old.goal;
  const skipped = { sessions_running: 0, sessions_short: 0, steps_without_stage: 0 };

  // ---- the aim and its number ----
  const hist = [...(g?.baselineHistory ?? [])].sort((a, b) => a.date.localeCompare(b.date));
  const kind = g?.kind ?? 'count';
  const aim: V4Aim | null = g ? {
    kind, title: g.title, deadline: g.deadline, ...(g.why ? { why: g.why } : {}), ...(g.area ? { area: g.area } : {}),
    ...(kind === 'count' ? { metric: g.metric, baseline: hist[0]?.value ?? g.baseline, target: g.target } : {}),
    ...(hist.length > 1 ? { value: hist[hist.length - 1].value } : {}),
    set_at: g.createdAt, updated_at: g.updatedAt,
  } : null;
  const progress: Progress[] = kind === 'count' ? hist.slice(1).map(h => ({ id: `aim_${h.date}`, target: 'aim', value: h.value, date: h.date, note: CARRIED, at: `${h.date}T12:00:00.000Z` })) : [];

  // ---- the path ----
  const op = old.path ?? { milestones: [], steps: [] };
  const leverKind = new Map((g?.levers ?? []).map(l => [l.id, l.kind]));
  const stages: Stage[] = op.milestones.map(m => {
    const count = m.kind === 'count';
    const values = [...(m.progress ?? [])].sort((a, b) => a.date.localeCompare(b.date));
    for (const v of values) progress.push({ id: `${m.id}_${v.date}`, target: m.id, value: v.value, date: v.date, note: CARRIED, at: `${v.date}T12:00:00.000Z` });
    const status = stageStatus(m.status);
    return {
      id: m.id, track: m.trackId ?? null, title: m.title, kind: count ? 'count' : 'steps',
      metric: count ? m.metric || null : null, target: count ? m.target ?? null : null,
      value: count ? (values.length ? values[values.length - 1].value : 0) : null,
      due: m.due || null, status, done_note: null,
      stop_reason: status === 'stopped' ? `retired in the old AimYear; ${CARRIED} without a reason` : null,
      ended_at: status === 'done' || status === 'stopped' ? m.doneAt ?? null : null,
    };
  });
  const stageIds = new Set(stages.map(s => s.id));
  const steps: Step[] = [...op.steps].sort((a, b) => a.order - b.order).flatMap(s => {
    if (!stageIds.has(s.milestoneId)) { skipped.steps_without_stage++; return []; }
    const lk = s.leverId ? leverKind.get(s.leverId) : undefined;
    const status = stepStatus(s.status);
    return [{ id: s.id, stage: s.milestoneId, title: s.title, status, hard: lk ? lk === 'hard' : null, done_note: null, stop_reason: null, replaced_by: null, ended_at: status === 'done' ? s.doneAt ?? null : null }];
  });
  const path: Path = { tracks: (op.tracks ?? []).map(t => ({ id: t.id, title: t.title, reach: t.reach })), stages, steps, updated_at: nowIso };
  const stepIds = new Set(steps.map(s => s.id));
  const projectName = new Map((g?.projects ?? []).map(p => [p.id, p.name]));

  // ---- the record ----
  const entries: Entry[] = [];
  for (const s of old.sessions) {
    if (!s.end) { skipped.sessions_running++; continue; }
    const minutes = Math.round((Date.parse(s.end) - Date.parse(s.start)) / 60_000);
    if (!(minutes >= minSession)) { skipped.sessions_short++; continue; }
    const summary = s.summary?.trim();
    const real = summary && !/^(auto-closed:|closed when the timer stopped\.?$|stood up for a break\.?$)/i.test(summary);
    const j = judged(s.classification, s.unclassified);
    entries.push({
      id: s.id, what: real ? (summary!.toLowerCase().includes(s.task.toLowerCase()) ? summary! : `${s.task}: ${summary}`) : s.task,
      at: s.start, date: localDate(new Date(s.start), tz), minutes, ended_at: s.end,
      ...j, step: s.stepId && stepIds.has(s.stepId) ? s.stepId : null,
      project: !j.toward_aim && s.projectId ? projectName.get(s.projectId) ?? null : null, area: j.toward_aim ? null : (s.area as Area) ?? null,
      source: s.source === 'manual' ? 'added' : 'timer', created_at: s.start, updated_at: nowIso,
    });
  }
  for (const m of old.moves) {
    const j = judged(m.classification, m.unclassified);
    entries.push({
      id: m.id, what: m.task, at: m.at, date: m.date, minutes: null, ended_at: null,
      ...j, step: m.stepId && stepIds.has(m.stepId) ? m.stepId : null,
      project: !j.toward_aim && m.projectId ? projectName.get(m.projectId) ?? null : null, area: j.toward_aim ? null : (m.area as Area) ?? null,
      source: 'added', created_at: m.createdAt, updated_at: nowIso,
    });
  }

  // ---- routines, settings, the vault ----
  const routines: Routine[] = old.routines.map(r => ({
    id: r.id, title: r.title, minimum: r.minimum ?? null, days: r.days?.length ? r.days : [1, 2, 3, 4, 5, 6, 7], per_week: r.perWeek ?? null,
    area: r.area ?? null, toward_aim: r.leverId ? true : null,
  }));
  const p = old.profile ?? {};
  const publicProjects = (g?.projects ?? []).filter(x => x.public).map(x => ({ name: x.name, hashtag: x.wipHashtag ?? null }));
  const settings: V4Settings = {
    timezone: tz, tracking: p.tracking ?? 'time', weekly_target: p.weeklyTarget ?? 4, style: null,
    ...(p.weeklyReviewEmail !== undefined ? { weekly_review_email: p.weeklyReviewEmail } : {}),
    ...(p.postTo ? { post_to: p.postTo } : {}),
    ...(publicProjects.length ? { public_work: { aim: false, aim_hashtag: null, projects: publicProjects } } : {}),
    updated_at: nowIso,
  };
  const ideaStatus = { waiting: 'waiting', planned: 'taken', done: 'done', dropped: 'let_go' } as const;
  const vault: VaultItem[] = old.vault.map(v => ({
    id: v.id, kind: v.kind, text: v.text, name: null, source: v.source ?? 'agent',
    stage: v.milestoneId && stageIds.has(v.milestoneId) ? v.milestoneId : null, track: v.trackId ?? null, fit: v.fit ?? '',
    placed_by: v.placedBy ?? null, people: [], status: v.kind === 'idea' ? ideaStatus[v.status ?? 'waiting'] : null,
    step: v.stepId && stepIds.has(v.stepId) ? v.stepId : null, judged_by: 'none', created_at: v.createdAt, updated_at: v.updatedAt,
  }));

  return { aim, path, progress, entries, routines, settings, vault, skipped };
}

/** The counts the dry run prints: nothing personal, only how many of each. */
export function counts(d: V4Data) {
  return {
    aim: d.aim ? 1 : 0, progress: d.progress.length,
    tracks: d.path.tracks.length, stages: d.path.stages.length, steps: d.path.steps.length,
    steps_done: d.path.steps.filter(s => s.status === 'done').length,
    entries: d.entries.length, entries_sessions: d.entries.filter(e => e.minutes !== null).length, entries_moves: d.entries.filter(e => e.minutes === null).length,
    entries_toward_aim: d.entries.filter(e => e.toward_aim).length,
    routines: d.routines.length, vault: d.vault.length, public_projects: d.settings.public_work?.projects.length ?? 0,
    ...Object.fromEntries(Object.entries(d.skipped).map(([k, v]) => [`skipped_${k}`, v])),
  };
}
