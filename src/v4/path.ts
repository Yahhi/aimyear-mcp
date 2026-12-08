/**
 * Reading the path (docs/path-tracks.md): 0 to 3 tracks, each with its ordered stages; each
 * track's current stage is its first open one; steps happen in their path order.
 */
import { daysBetween } from '../dates.js';
import { roundHalf } from '../domain/numbers.js';
import { isOpen, type Path, type Stage, type Step, type V4Aim, type V4Step } from './types.js';

/** The track keys of a path: its track ids, or [null] for a plain list of stages. */
export const trackKeys = (p: Path): (string | null)[] => (p.tracks.length ? p.tracks.map(t => t.id) : [null]);

export const stagesOf = (p: Path, track: string | null) => p.stages.filter(s => (p.tracks.length ? s.track === track : true));

/** Each track's current stage: its first open one. */
export function currentStages(p: Path): Stage[] {
  return trackKeys(p).flatMap(k => { const s = stagesOf(p, k).find(x => isOpen(x.status)); return s ? [s] : []; });
}

export const stepsOf = (p: Path, stage: string): Step[] => p.steps.filter(s => s.stage === stage);

/** The next step of a stage: its first open step in path order. */
export const nextStepOf = (p: Path, stage: string): Step | null => stepsOf(p, stage).find(s => isOpen(s.status)) ?? null;

/**
 * The steps an entry can belong to: every open step of every open stage, in path order, the
 * current stage's first and later stages' marked later (docs/path-tracks.md, 2026-12-08: people
 * prepare the next stage while the current one runs). Push first still reads currentStages().
 */
export function openStepsForJudging(p: Path): V4Step[] {
  return trackKeys(p).flatMap(k => {
    const open = stagesOf(p, k).filter(x => isOpen(x.status));
    return open.flatMap((st, i) => stepsOf(p, st.id).filter(s => isOpen(s.status))
      .map(s => ({ id: s.id, title: s.title, stage_title: st.title, status: s.status, ...(i > 0 ? { later: true } : {}) })));
  });
}

/** The aim's pace: how much per week is still needed to reach the target by the deadline. */
export function aimPace(aim: V4Aim, today: string): { weeks_left: number; value: number; needed_per_week: number | null } {
  const days = Math.max(0, daysBetween(today, aim.deadline));
  const weeks = Math.max(1, days / 7);
  const value = aim.value ?? aim.baseline ?? 0;
  if (aim.kind === 'done' || aim.target === undefined) return { weeks_left: roundHalf(days / 7), value, needed_per_week: null };
  return { weeks_left: roundHalf(days / 7), value, needed_per_week: roundHalf((aim.target - value) / weeks, 1) };
}

/** The path as tools show it: tracks with their current stage and next step; stages with their steps. */
export function pathView(p: Path) {
  const current = new Set(currentStages(p).map(s => s.id));
  const stage = (s: Stage) => ({
    ...s,
    current: current.has(s.id),
    next_step: nextStepOf(p, s.id)?.id ?? null,
    steps: stepsOf(p, s.id),
  });
  return {
    tracks: p.tracks.map(t => {
      const cur = stagesOf(p, t.id).find(s => isOpen(s.status)) ?? null;
      return { ...t, current_stage: cur?.id ?? null, next_step: cur ? nextStepOf(p, cur.id)?.title ?? null : null };
    }),
    stages: p.stages.map(stage),
  };
}
