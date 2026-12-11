/**
 * Step 2 writes through the gate: the aim (set_aim), the whole path (set_path), and finishing,
 * stopping or renaming a step or a stage (edit_step, edit_stage). Rules: aim.*, path.*,
 * step.*, stage.hard_first (rules/aimyear-rules.md). No keyword lists: whether an aim is
 * countable and a step concrete or hard is asked of JEV and the models.
 */
import { randomUUID } from 'node:crypto';
import { daysBetween, isValidDate } from '../../dates.js';
import { needsChanges, refused, type Change, type Request } from '../envelope.js';
import type { RuleBook } from '../rules.js';
import { isOpen, VAULT_KINDS, type Area, type Path, type Stage, type Status, type Step, type Track, type V4Aim, type VaultKind } from '../types.js';
import { askFrom, sure, type Spec } from './gate.js';
import type { Questions } from './jev.js';
import { normWhat } from './specs.js';

const newId = () => randomUUID().slice(0, 10);
const one = (rules: string[], r: Request) => ({ ok: false as const, rules, reply: needsChanges([r], r.problem) });

// ---------- the aim ----------

export interface AimDraft { kind?: 'count' | 'done'; title?: string; metric?: string; baseline?: number; target?: number; deadline?: string; why?: string; area?: Area }

export function aimSpec(rules: RuleBook, opts: { today: string }): Spec<AimDraft> {
  const s = rules.settings;
  return {
    kind: 'aim', tool: 'set_aim', saveUnjudged: true,
    task: 'Check the aim against the method (rules method.one_aim, method.big_aim, aim.*): one big aim, countable or checkable yes or no, within 12 months. A wish is not an aim: rewrite it into a countable aim using only what the person said, and ask for the number they must give. Never shrink an aim to make it safe: keep it big and say that the first stage should be achievable.',
    describe: f => f,
    code(f) {
      rules.rule('aim.fields'); rules.rule('aim.horizon');
      const kind = f.kind ?? 'count';
      const title = normWhat(f.title ?? '');
      if (title.length < 5) return one(['aim.fields'], { field: 'title', problem: 'What is the aim, in one sentence?', example: '15 paying customers for AimYear Pro' });
      if (kind === 'count') {
        if (!f.metric || normWhat(f.metric).length < 2) return one(['aim.fields'], { field: 'metric', problem: 'What is the one number you will measure, and in what unit?', example: 'paying customers' });
        if (f.baseline === undefined || !Number.isFinite(f.baseline)) return one(['aim.fields'], { field: 'baseline', problem: 'Where is that number today?', example: '0' });
        if (f.target === undefined || !Number.isFinite(f.target)) return one(['aim.fields'], { field: 'target', problem: 'What should the number be at the deadline?', example: '15' });
        if (f.target === f.baseline) return one(['aim.fields'], { field: 'target', problem: 'The target must differ from today\'s value.', example: String((f.baseline ?? 0) + 10) });
      } else if (f.metric !== undefined || f.baseline !== undefined || f.target !== undefined) {
        return one(['aim.fields'], { field: 'kind', problem: 'A done aim (checked yes or no) has no metric, baseline or target. Use kind count for a number.', example: '{"kind": "count", "metric": "paying customers", "baseline": 0, "target": 15}' });
      }
      if (!f.deadline || !isValidDate(f.deadline)) return one(['aim.fields'], { field: 'deadline', problem: 'By which date? YYYY-MM-DD, within 12 months.', example: opts.today.slice(0, 4) + '-12-31' });
      const days = daysBetween(opts.today, f.deadline);
      if (days <= 0) return one(['aim.horizon'], { field: 'deadline', problem: 'The deadline is in the past; pick one in the next 12 months.', example: f.deadline.replace(/^\d{4}/, String(Number(opts.today.slice(0, 4)) + 1)) });
      if (days > s.aim_horizon_days) return one(['aim.horizon'], { field: 'deadline', problem: `That is ${days} days away. Keep the dream, and set its 12-month slice as the aim.`, example: 'the value you want to reach in 12 months, by a date within a year' });
      return { ok: true, fields: { ...f, kind, title, metric: f.metric ? normWhat(f.metric) : undefined }, changes: [] };
    },
    questions: () => ({ countable: askFrom(rules, 'aim.countable') }),
    jevSettles: (a, th) => sure(a, ['countable'], th) && a.countable.answer === true,
    apply: f => ({ fields: f, changes: [] }),
  };
}

// ---------- the whole path ----------

export interface PathInput {
  tracks?: { id?: string; title: string; reach: string }[];
  stages: {
    id?: string; track?: string; title: string; kind?: 'count' | 'steps'; metric?: string; target?: number; due?: string;
    steps?: { id?: string; title: string }[];
  }[];
}
/**
 * The new path, which steps have new words for the gate to judge, and which stages are new or
 * changed. Only those are judged: the rest was accepted before and is context (her report,
 * 2026-12-10: adding one step was refused for an old stage's past due date and two old steps).
 */
export interface PathDraft { input: PathInput; path?: Path; judge?: string[]; changed?: string[] }

/** The open stages in the order the models see them (describe), with their open steps. */
const openView = (p: Path) => p.stages.filter(st => isOpen(st.status)).map(st => ({ st, steps: p.steps.filter(x => x.stage === st.id && isOpen(x.status)) }));

/**
 * Whether a model's request is about something this write adds or changes. The field names
 * the place in "write" ("stages[2].due", "stages[0].steps[3].title"); a field that names no
 * place is kept.
 */
export function pathRequestInScope(f: PathDraft, field: string): boolean {
  const m = /stages\[(\d+)\](?:\.steps\[(\d+)\])?/.exec(field);
  if (!m || !f.path) return true;
  const view = openView(f.path)[Number(m[1])];
  if (!view) return true;
  const judge = new Set(f.judge ?? []), changed = new Set(f.changed ?? []);
  if (m[2] !== undefined) { const sp = view.steps[Number(m[2])]; return !sp || judge.has(sp.id); }
  if (/\.steps\b/.test(field.slice(m.index + m[0].length))) return changed.has(view.st.id) || view.steps.some(x => judge.has(x.id));
  return changed.has(view.st.id);
}

export function pathSpec(rules: RuleBook, opts: { old: Path; aim: V4Aim | null; now: string }): Spec<PathDraft> {
  const s = rules.settings;
  return {
    kind: 'path', tool: 'set_path', saveUnjudged: true,
    task: 'Check the path against the method (rules method.preconditions, method.hard_first, path.*, step.*, stage.hard_first). Judge only what this write adds or changes: the stages and steps marked "changed": true. Everything else is already on the path and was accepted before: read it as context only and never ask to change it (not its wording, not its due date, even one that is now past), unless the new or changed part makes it wrong. Answer for each step in the questions whether it is concrete and whether it is the hard part. If a new or changed step is preparation placed before the hard step of its stage, ask for the hard step to come first (needs_changes on that stage\'s steps).',
    describe: f => {
      const judge = new Set(f.judge ?? []), changed = new Set(f.changed ?? []);
      return { tracks: f.path!.tracks, stages: openView(f.path!).map(({ st, steps }) => ({ id: st.id, track: st.track, title: st.title, kind: st.kind, metric: st.metric, target: st.target, due: st.due, ...(changed.has(st.id) ? { changed: true } : {}), steps: steps.map(x => ({ id: x.id, title: x.title, ...(judge.has(x.id) ? { changed: true } : {}) })) })) };
    },
    inScope: pathRequestInScope,
    code(f) {
      rules.rule('path.shape'); rules.rule('path.nothing_ends_silently');
      if (!opts.aim) return { ok: false, rules: ['method.one_aim'], reply: refused('There is no aim yet: a path leads to an aim.', { code: 'no_aim', belongs: 'set_aim first' }) };
      const inp = f.input;
      const old = opts.old;
      const tracksIn = inp.tracks ?? [];
      if (tracksIn.length > s.max_tracks) return one(['path.shape'], { field: 'tracks', problem: `At most ${s.max_tracks} tracks: different ways to the same aim.`, example: 'keep the 2 or 3 ways the person really works on' });
      const tracks: Track[] = [];
      for (const [i, t] of tracksIn.entries()) {
        const title = normWhat(t.title ?? ''), reach = normWhat(t.reach ?? '');
        if (title.length < 2) return one(['path.shape'], { field: `tracks[${i}].title`, problem: 'Name the track.', example: 'AimYear yearly plans' });
        if (reach.length < 5) return one(['path.shape'], { field: `tracks[${i}].reach`, problem: 'Say how this track alone would reach the aim.', example: 'about 24 yearly plans sold in December' });
        if (t.id && !old.tracks.some(x => x.id === t.id)) return one(['path.shape'], { field: `tracks[${i}].id`, problem: 'Unknown track id; leave it out for a new track.', example: old.tracks[0]?.id ?? '' });
        tracks.push({ id: t.id ?? newId(), title, reach });
      }
      const trackOf = (ref: string | undefined, i: number): string | null | Request => {
        if (!tracks.length) return ref ? { field: `stages[${i}].track`, problem: 'There are no tracks; leave track out.', example: '' } : null;
        if (!ref) return { field: `stages[${i}].track`, problem: 'Say which track this stage is on (its id or title).', example: tracks[0].title };
        const t = tracks.find(x => x.id === ref || x.title.toLowerCase() === ref.trim().toLowerCase());
        return t ? t.id : { field: `stages[${i}].track`, problem: `No track "${ref}" in this path.`, example: tracks.map(x => x.title).join(' / ') };
      };
      const stages: Stage[] = [], steps: Step[] = [], judge: string[] = [], changed: string[] = [];
      const seenStages = new Set<string>(), seenSteps = new Set<string>();
      for (const [i, st] of inp.stages.entries()) {
        const title = normWhat(st.title ?? '');
        if (title.length < 4) return one(['path.shape'], { field: `stages[${i}].title`, problem: 'Name the stage by what will be true when it is done.', example: '20 conversations with possible buyers' });
        const tr = trackOf(st.track, i);
        if (tr && typeof tr === 'object') return one(['path.shape'], tr);
        const prev = st.id ? old.stages.find(x => x.id === st.id) : undefined;
        if (st.id && !prev) return one(['path.shape'], { field: `stages[${i}].id`, problem: 'Unknown stage id; leave it out for a new stage.', example: '' });
        if (st.id && seenStages.has(st.id)) return one(['path.shape'], { field: `stages[${i}].id`, problem: 'This stage is listed twice.', example: '' });
        if (st.id) seenStages.add(st.id);
        const kind = st.kind ?? (st.metric || st.target !== undefined ? 'count' : 'steps');
        if (kind === 'count' && (!st.metric || st.target === undefined || !Number.isFinite(st.target))) return one(['path.shape'], { field: `stages[${i}]`, problem: 'A countable stage has a metric and a target.', example: '{"metric": "conversations", "target": 20}' });
        if (st.due !== undefined) {
          if (!isValidDate(st.due)) return one(['path.shape'], { field: `stages[${i}].due`, problem: 'due is YYYY-MM-DD.', example: opts.aim.deadline });
          if (st.due > opts.aim.deadline) return one(['path.shape'], { field: `stages[${i}].due`, problem: 'A stage is due by the aim\'s deadline at the latest.', example: opts.aim.deadline });
        }
        const id = st.id ?? newId();
        const stage: Stage = {
          id, track: tr as string | null, title, kind, metric: kind === 'count' ? normWhat(st.metric!) : null, target: kind === 'count' ? st.target! : null,
          value: prev?.value ?? null, due: st.due ?? prev?.due ?? null, status: prev?.status ?? 'todo',
          done_note: prev?.done_note ?? null, stop_reason: prev?.stop_reason ?? null, ended_at: prev?.ended_at ?? null,
        };
        stages.push(stage);
        if (!prev || prev.title !== title || prev.kind !== kind || prev.metric !== stage.metric || prev.target !== stage.target || prev.due !== stage.due || prev.track !== stage.track) changed.push(id);
        if ((st.steps?.length ?? 0) > s.max_steps_per_stage) return one(['path.shape'], { field: `stages[${i}].steps`, problem: `At most ${s.max_steps_per_stage} steps per stage; write steps for the current stage first.`, example: 'the next 3 to 7 steps' });
        for (const [j, sp] of (st.steps ?? []).entries()) {
          const stitle = normWhat(sp.title ?? '');
          if (stitle.length < 4) return one(['path.shape'], { field: `stages[${i}].steps[${j}].title`, problem: 'Name the action.', example: 'email 10 people from the waitlist' });
          const p = sp.id ? old.steps.find(x => x.id === sp.id) : undefined;
          if (sp.id && !p) return one(['path.shape'], { field: `stages[${i}].steps[${j}].id`, problem: 'Unknown step id; leave it out for a new step.', example: '' });
          if (sp.id && seenSteps.has(sp.id)) return one(['path.shape'], { field: `stages[${i}].steps[${j}].id`, problem: 'This step is listed twice.', example: '' });
          if (sp.id) seenSteps.add(sp.id);
          const sid = sp.id ?? newId();
          const changed = !p || p.title !== stitle;
          steps.push({ id: sid, stage: id, title: stitle, status: p?.status ?? 'todo', hard: changed ? null : p!.hard, done_note: p?.done_note ?? null, stop_reason: p?.stop_reason ?? null, replaced_by: p?.replaced_by ?? null, ended_at: p?.ended_at ?? null });
          if (changed && isOpen(p?.status ?? 'todo')) judge.push(sid);
        }
      }
      // Nothing ends silently: an open stage or step that is left out must be stopped first.
      const droppedStage = old.stages.find(x => isOpen(x.status) && !seenStages.has(x.id));
      if (droppedStage) return one(['path.nothing_ends_silently'], { field: 'stages', problem: `The open stage "${droppedStage.title}" is missing. Stop it first (edit_stage with a stop_reason) or keep it.`, example: `{"id": "${droppedStage.id}", ...}` });
      const droppedStep = old.steps.find(x => isOpen(x.status) && !seenSteps.has(x.id));
      if (droppedStep) return one(['path.nothing_ends_silently'], { field: 'steps', problem: `The open step "${droppedStep.title}" is missing. Stop it first (edit_step with a stop_reason) or keep it.`, example: `{"id": "${droppedStep.id}", "title": "${droppedStep.title}"}` });
      // History stays: done and stopped stages and steps that were left out are kept.
      for (const x of old.stages) if (!isOpen(x.status) && !seenStages.has(x.id)) stages.push(x);
      for (const x of old.steps) if (!isOpen(x.status) && !seenSteps.has(x.id) && stages.some(st => st.id === x.stage)) steps.push(x);
      // Shape per track: open stages, due dates in order.
      for (const k of tracks.length ? tracks.map(t => t.id) : [null]) {
        const open = stages.filter(x => x.track === k && isOpen(x.status));
        if (open.length > s.max_stages_per_track) return one(['path.shape'], { field: 'stages', problem: `At most ${s.max_stages_per_track} open stages per track.`, example: 'merge or drop the later ones; they can be added when the earlier ones are done' });
        const dues = open.map(x => x.due).filter((d): d is string => !!d);
        if (dues.some((d, i) => i > 0 && d < dues[i - 1])) return one(['path.shape'], { field: 'stages', problem: 'Due dates go in order within a track.', example: dues.slice().sort().join(', ') });
      }
      if (judge.length > 60) return one(['path.shape'], { field: 'stages', problem: 'Too many new steps at once (60 at most).', example: 'write steps for the current stages first' });
      const path: Path = { tracks, stages, steps, updated_at: opts.now };
      return { ok: true, fields: { input: inp, path, judge, changed }, changes: [] };
    },
    questions(f) {
      const qs: Questions = {};
      f.judge!.forEach((id, n) => {
        const st = f.path!.steps.find(x => x.id === id)!;
        qs[`c_${n}`] = askFrom(rules, 'step.concrete', `The step to judge: "${st.title}".`);
        qs[`h_${n}`] = askFrom(rules, 'step.hard', `The step to judge: "${st.title}".`);
      });
      return qs;
    },
    jevSettles(a, th) {
      if (!sure(a, Object.keys(a), th)) return false;
      if (Object.entries(a).some(([k, v]) => k.startsWith('c_') && v.answer !== true)) return false;
      return true;
    },
    apply(f, ans) {
      const path = structuredClone(f.path!);
      f.judge!.forEach((id, n) => {
        const st = path.steps.find(x => x.id === id)!;
        const h = ans[`h_${n}`];
        st.hard = typeof h === 'boolean' ? h : null;
      });
      return { fields: { ...f, path }, changes: [] };
    },
  };
}

/** Stages whose first open step is not the hard part (rule stage.hard_first), for the warning in set_path's answer. */
export function softStarts(p: Path): { stage: Stage; step: Step }[] {
  const out: { stage: Stage; step: Step }[] = [];
  for (const st of p.stages.filter(x => isOpen(x.status))) {
    const first = p.steps.find(x => x.stage === st.id && isOpen(x.status));
    if (first && first.hard === false && p.steps.some(x => x.stage === st.id && isOpen(x.status) && x.hard === true)) out.push({ stage: st, step: first });
  }
  return out;
}

// ---------- finishing, stopping or renaming a step or a stage ----------

export interface ItemEdit {
  what: 'step' | 'stage';
  current: { title: string; status: Status };
  title?: string;
  status?: Status;
  done_note?: string;
  stop_reason?: string;
  /** A step: the title of the new step that replaces a stopped one. */
  replaced_by?: string;
  /** A stage: new metric, target or due. */
  metric?: string;
  target?: number;
  due?: string | null;
  /** Filled by the gate: whether the new title / the replacing step is the hard part. */
  title_hard?: boolean | null;
  new_hard?: boolean | null;
}

export function itemEditSpec(rules: RuleBook, opts: { tool: 'edit_step' | 'edit_stage'; aimDeadline: string | null }): Spec<ItemEdit> {
  const minNote = rules.settings.min_entry_chars;
  return {
    kind: opts.tool === 'edit_step' ? 'step_edit' : 'stage_edit', tool: opts.tool, saveUnjudged: true,
    task: 'Check an edit of a step or a stage (rules step.done_note, step.stop_reason, step.concrete, step.hard). A done note must say what came back; a new title must be a concrete action.',
    describe: f => ({ what: f.what, from: f.current, title: f.title, status: f.status, done_note: f.done_note, stop_reason: f.stop_reason, replaced_by: f.replaced_by }),
    code(f) {
      rules.rule('step.done_note'); rules.rule('step.stop_reason');
      const changes: Change[] = [];
      const out: ItemEdit = { ...f };
      if (f.title !== undefined) { out.title = normWhat(f.title); if (out.title.length < 4) return one(['path.shape'], { field: 'title', problem: 'Name the action.', example: 'email 10 people from the waitlist' }); }
      if (f.status === 'done') {
        const note = normWhat(f.done_note ?? '');
        if (note.length < minNote) return one(['step.done_note'], { field: 'done_note', problem: `Say what came back when the ${f.what} was done: who answered, how many, what moved.`, example: '3 replied, 1 wants a call next week' });
        out.done_note = note;
      } else if (f.done_note !== undefined) return one(['step.done_note'], { field: 'done_note', problem: 'A done note goes with status done.', example: '{"status": "done", "done_note": "..."}' });
      if (f.status === 'stopped') {
        const reason = normWhat(f.stop_reason ?? '');
        if (reason.length < minNote) return one(['step.stop_reason'], { field: 'stop_reason', problem: `Say why the ${f.what} stops.`, example: 'nobody on the waitlist answered in 2 weeks' });
        out.stop_reason = reason;
      } else if (f.stop_reason !== undefined) return one(['step.stop_reason'], { field: 'stop_reason', problem: 'A stop reason goes with status stopped.', example: '{"status": "stopped", "stop_reason": "..."}' });
      if (f.replaced_by !== undefined) {
        if (f.what !== 'step' || f.status !== 'stopped') return one(['step.stop_reason'], { field: 'replaced_by', problem: 'replaced_by names the new step that replaces a step being stopped.', example: '{"status": "stopped", "stop_reason": "...", "replaced_by": "..."}' });
        out.replaced_by = normWhat(f.replaced_by);
        if (out.replaced_by.length < 4) return one(['path.shape'], { field: 'replaced_by', problem: 'Name the new step.', example: 'call 3 of them instead' });
      }
      if (f.due && (!isValidDate(f.due) || (opts.aimDeadline && f.due > opts.aimDeadline))) return one(['path.shape'], { field: 'due', problem: 'due is YYYY-MM-DD, by the aim\'s deadline.', example: opts.aimDeadline ?? '' });
      return { ok: true, fields: out, changes };
    },
    questions(f) {
      const qs: Questions = {};
      if (f.title !== undefined && f.title !== f.current.title && f.what === 'step') { qs.title_concrete = askFrom(rules, 'step.concrete', `The step to judge: "${f.title}".`); qs.title_hard = askFrom(rules, 'step.hard', `The step to judge: "${f.title}".`); }
      if (f.done_note) qs.note_concrete = askFrom(rules, 'entry.concrete', `The text to judge is what came back when "${f.current.title}" was done: "${f.done_note}".`);
      if (f.replaced_by) { qs.new_concrete = askFrom(rules, 'step.concrete', `The step to judge: "${f.replaced_by}".`); qs.new_hard = askFrom(rules, 'step.hard', `The step to judge: "${f.replaced_by}".`); }
      return qs;
    },
    jevSettles: (a, th) => sure(a, Object.keys(a), th) && ['title_concrete', 'note_concrete', 'new_concrete'].every(k => !a[k] || a[k].answer === true),
    apply: (f, ans) => ({ fields: { ...f, title_hard: typeof ans.title_hard === 'boolean' ? ans.title_hard : null, new_hard: typeof ans.new_hard === 'boolean' ? ans.new_hard : null }, changes: [] }),
  };
}

// ---------- progress ----------

export interface ProgressDraft { target: string; value: number; date: string; note: string | null }

/** record_progress (rule progress.value): code only, no question for a model. */
export function progressSpec(rules: RuleBook, opts: { today: string; aim: V4Aim | null; path: Path }): Spec<ProgressDraft> {
  return {
    kind: 'progress', tool: 'record_progress', saveUnjudged: true,
    task: 'A value of the aim or of a countable stage.', describe: f => f,
    code(f) {
      rules.rule('progress.value');
      if (!opts.aim) return { ok: false, rules: ['method.one_aim'], reply: refused('There is no aim yet: progress is a value of the aim.', { code: 'no_aim', belongs: 'set_aim first' }) };
      if (!Number.isFinite(f.value)) return one(['progress.value'], { field: 'value', problem: 'value is a number.', example: '3' });
      if (!isValidDate(f.date)) return one(['progress.value'], { field: 'date', problem: 'date is YYYY-MM-DD.', example: opts.today });
      if (f.date > opts.today) return one(['progress.value'], { field: 'date', problem: 'A value is recorded when it happened, not ahead.', example: opts.today });
      if (f.target !== 'aim') {
        const st = opts.path.stages.find(s => s.id === f.target);
        if (!st) return one(['progress.value'], { field: 'target', problem: `No stage ${f.target}; use "aim" or a stage id from get_path.`, example: 'aim' });
        if (st.kind !== 'count') return one(['progress.value'], { field: 'target', problem: `"${st.title}" is measured by its steps; finish them with edit_step, or record the aim's value.`, example: 'aim' });
      } else if (opts.aim.kind === 'done' && f.value !== 0 && f.value !== 1) {
        return one(['progress.value'], { field: 'value', problem: 'A done aim is 1 when done, 0 when not.', example: '1' });
      }
      const note = f.note === null ? null : normWhat(f.note).slice(0, rules.settings.max_entry_chars) || null;
      return { ok: true, fields: { ...f, note }, changes: [] };
    },
    questions: () => ({}),
    jevSettles: () => true,
    apply: f => ({ fields: f, changes: [] }),
  };
}

// ---------- the aim vault ----------

export const VAULT_TEXT_MAX = 2000;
export interface MemoryDraft { text: string; kind?: VaultKind; name?: string | null; people?: string[]; stage?: string | null; track?: string | null; fit?: string; aside?: boolean }

/** remember / edit_memory with new words (rules vault.on_topic, vault.kind). */
export function memorySpec(rules: RuleBook, opts: { tool: 'remember' | 'edit_memory'; path: Path; askKind: boolean }): Spec<MemoryDraft> {
  return {
    kind: 'memory', tool: opts.tool, saveUnjudged: true,
    task: 'Check an item for the aim vault (rules vault.on_topic, vault.kind). The vault keeps everything the person gives it: never refuse or redirect an item for being off the aim; answer on_topic "no" and accept, and it is saved for later. Answer the kind when asked.',
    describe: f => ({ text: f.text, kind: f.kind ?? null, name: f.name ?? null, people: f.people ?? [] }),
    code(f) {
      rules.rule('vault.on_topic');
      const text = (f.text ?? '').replace(/[ \t]+/g, ' ').trim();
      if (!text) return one(['vault.on_topic'], { field: 'text', problem: 'Say what to remember: the text is empty.', example: 'Joey from Prisma: wants a pilot after their Q1 planning, call him on Jan 12' });
      if (text.length > VAULT_TEXT_MAX) return one(['vault.on_topic'], { field: 'text', problem: `At most ${VAULT_TEXT_MAX} characters; keep a longer note as two items.`, example: '' });
      const people = (f.people ?? []).map(normWhat).filter(Boolean);
      if (people.length > 10 || people.some(p => p.length > 120)) return one(['vault.on_topic'], { field: 'people', problem: 'Up to 10 names, each short.', example: '["Joey (Prisma)"]' });
      const name = f.name ? normWhat(f.name).slice(0, 120) : null;
      let stage: string | null | undefined = f.stage, track: string | null | undefined = f.track;
      if (stage) {
        const st = opts.path.stages.find(x => x.id === stage);
        if (!st) return one(['vault.placement'], { field: 'stage', problem: `No stage ${stage}; stage ids come from get_path.`, example: opts.path.stages.find(x => isOpen(x.status))?.id ?? '' });
        if (!isOpen(st.status)) return one(['vault.placement'], { field: 'stage', problem: `"${st.title}" is ${st.status}: place it on an open stage, or leave stage out.`, example: opts.path.stages.find(x => isOpen(x.status))?.id ?? '' });
        track = st.track;
      } else if (track) {
        const t = opts.path.tracks.find(x => x.id === track || x.title.toLowerCase() === track!.toLowerCase());
        if (!t) return one(['vault.placement'], { field: 'track', problem: `No track "${track}" in the path.`, example: opts.path.tracks.map(x => x.id).join(', ') });
        track = t.id;
      }
      return { ok: true, fields: { ...f, text, name, people, stage, track, fit: f.fit !== undefined ? normWhat(f.fit).slice(0, 240) : undefined }, changes: [] };
    },
    questions(f, ctx) {
      const qs: Questions = {};
      if (ctx.aim) qs.on_topic = askFrom(rules, 'vault.on_topic', `The item to judge: "${f.text.slice(0, 1500)}".`);
      if (opts.askKind) qs.kind = { type: 'choice', instructions: `${rules.rule('vault.kind').text}\n\nThe item: "${f.text.slice(0, 1500)}".`, criteria: { idea: 'An idea: something to try toward the aim.', person: 'A person who matters for the aim, and what was said or agreed.', decision: 'A decision about the aim or the path, and why.', note: 'Anything else worth keeping for the aim.' } };
      return qs;
    },
    // On the aim or not, a sure answer settles it: an item off the aim is kept for later (rule vault.on_topic).
    jevSettles: (a, th) => sure(a, Object.keys(a), th),
    apply(f, ans) {
      const kind = f.kind ?? (typeof ans.kind === 'string' && (VAULT_KINDS as readonly string[]).includes(ans.kind) ? ans.kind as VaultKind : 'note');
      return { fields: { ...f, kind, aside: ans.on_topic === false }, changes: [] };
    },
  };
}

// ---------- the day plan and routines ----------

export interface PlanInput { id?: string; title: string; main?: boolean; step?: string | null; area?: Area | null }
export interface PlanDraft { items: PlanInput[]; main_hard?: boolean | null; main_concrete?: boolean | null }

/** set_plan (rules plan.one_main, plan.main_hard). */
export function planSpec(rules: RuleBook, opts: { path: Path; hasAim: boolean }): Spec<PlanDraft> {
  return {
    kind: 'plan', tool: 'set_plan', saveUnjudged: true,
    task: 'Check a day plan (rules plan.one_main, plan.main_hard, method.hard_first). Answer whether the main step is concrete and whether it is on the hard part.',
    describe: f => f.items,
    code(f) {
      rules.rule('plan.one_main');
      if (f.items.length > 20) return one(['plan.one_main'], { field: 'items', problem: 'At most 20 items in a day.', example: 'the main step and the few things that matter' });
      const items: PlanInput[] = [];
      for (const [i, it] of f.items.entries()) {
        const title = normWhat(it.title ?? '');
        if (title.length < 3) return one(['plan.one_main'], { field: `items[${i}].title`, problem: 'Name the item.', example: 'email 10 people from the waitlist' });
        if (it.step) {
          const st = opts.path.steps.find(x => x.id === it.step);
          if (!st) return one(['plan.one_main'], { field: `items[${i}].step`, problem: `No step ${it.step}; step ids come from get_path or get_brief.`, example: '' });
          if (!isOpen(st.status)) return one(['plan.one_main'], { field: `items[${i}].step`, problem: `"${st.title}" is already ${st.status}.`, example: '' });
        }
        items.push({ ...it, title });
      }
      const mains = items.filter(x => x.main);
      if (opts.hasAim && mains.length !== 1) return one(['plan.one_main'], { field: 'items', problem: mains.length ? 'Exactly one item is the main step.' : 'Mark one item as the main step toward the aim (main: true), ideally the next step of a current stage.', example: '{"title": "Email 10 people from the waitlist", "main": true, "step": "<step id>"}' });
      return { ok: true, fields: { items }, changes: [] };
    },
    questions(f): Questions {
      const main = f.items.find(x => x.main);
      if (!main) return {};
      const step = main.step ? opts.path.steps.find(x => x.id === main.step) : null;
      if (step && step.hard !== null) return {};
      return { main_concrete: askFrom(rules, 'step.concrete', `The step to judge: "${main.title}".`), main_hard: askFrom(rules, 'plan.main_hard', `The main step: "${main.title}".`) };
    },
    jevSettles: (a, th) => sure(a, Object.keys(a), th) && a.main_concrete?.answer !== false,
    apply(f, ans) {
      const main = f.items.find(x => x.main);
      const step = main?.step ? opts.path.steps.find(x => x.id === main.step) : null;
      const hard = step && step.hard !== null ? step.hard : typeof ans.main_hard === 'boolean' ? ans.main_hard : null;
      return { fields: { ...f, main_hard: hard, main_concrete: typeof ans.main_concrete === 'boolean' ? ans.main_concrete : null }, changes: [] };
    },
  };
}

export interface RoutineInput { id?: string; title: string; minimum?: string | null; days?: number[]; per_week?: number | null; area?: Area | null; toward_aim?: boolean | null }

/** set_routines (rule routine.toward_aim). */
export function routinesSpec(rules: RuleBook, opts: { hasAim: boolean }): Spec<{ routines: RoutineInput[] }> {
  return {
    kind: 'routines', tool: 'set_routines', saveUnjudged: true,
    task: 'Check routines (rule routine.toward_aim): small steps that repeat. Answer for each whether it moves the person toward the aim. Routines about other life or other work (paid work, health, family) are saved too: answer no for them; never refuse or redirect the list because a routine is not about the aim.',
    describe: f => f.routines.map(r => ({ title: r.title, minimum: r.minimum ?? null, area: r.area ?? null })),
    code(f) {
      rules.rule('routine.toward_aim');
      if (f.routines.length > 12) return one(['routine.toward_aim'], { field: 'routines', problem: 'At most 12 routines; keep the few that matter.', example: '' });
      const out: RoutineInput[] = [];
      for (const [i, r] of f.routines.entries()) {
        const title = normWhat(r.title ?? '');
        if (title.length < 3) return one(['routine.toward_aim'], { field: `routines[${i}].title`, problem: 'Name the routine.', example: 'talk with one person on Reddit' });
        const days = r.days?.length ? [...new Set(r.days)].sort() : [1, 2, 3, 4, 5, 6, 7];
        if (days.some(d => !Number.isInteger(d) || d < 1 || d > 7)) return one(['routine.toward_aim'], { field: `routines[${i}].days`, problem: 'days are ISO weekdays, 1 (Monday) to 7 (Sunday).', example: '[1,2,3,4,5]' });
        if (r.per_week != null && (!Number.isInteger(r.per_week) || r.per_week < 1 || r.per_week > 50)) return one(['routine.toward_aim'], { field: `routines[${i}].per_week`, problem: 'per_week is a whole number from 1 to 50.', example: '5' });
        out.push({ ...r, title, days, minimum: r.minimum ? normWhat(r.minimum).slice(0, 200) : null, per_week: r.per_week ?? null });
      }
      return { ok: true, fields: { routines: out }, changes: [] };
    },
    questions(f) {
      if (!opts.hasAim) return {};
      return Object.fromEntries(f.routines.map((r, i) => [`r_${i}`, askFrom(rules, 'routine.toward_aim', `The routine: "${r.title}".`)]));
    },
    jevSettles: (a, th) => sure(a, Object.keys(a), th),
    apply: (f, ans) => ({ fields: { routines: f.routines.map((r, i) => ({ ...r, toward_aim: opts.hasAim ? (typeof ans[`r_${i}`] === 'boolean' ? ans[`r_${i}`] as boolean : null) : false })) }, changes: [] }),
  };
}
