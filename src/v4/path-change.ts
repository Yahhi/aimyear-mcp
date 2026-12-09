/**
 * "Change the path" in the person's own words (the app's Path screen; decided 2026-12-09,
 * Valentina: "There is no special tool to move a step closer or change something. So it is
 * the screen where user can describe the change in chat and apply it.").
 *
 * POST /path/propose: one reasoned call (Pro or the free week; Haiku, then Opus once when
 * Haiku's answer is unusable) turns the conversation into concrete changes. The server checks
 * each change against the current path and drops the ones that don't fit. Nothing is saved.
 *
 * POST /path/apply: the changes the person accepted, checked again, written through the same
 * service writes an agent uses, so the gate reviews them: one set_path for the structure
 * (adds, moves, renames, stage edits), then edit_step / edit_stage for what ends (nothing
 * ends silently: a stop has its reason, a done step what came back). Free, like set_path.
 */
import { isValidDate } from '../dates.js';
import { CaptureError } from './capture.js';
import { refused, type Change as EnvChange, type Reply } from './envelope.js';
import type { PathInput } from './gate/specs-path.js';
import { normWhat } from './gate/specs.js';
import { currentStages, stagesOf, stepsOf, trackKeys } from './path.js';
import type { V4Service } from './service.js';
import { isOpen, type Path, type V4Aim } from './types.js';

/** A bad request to /path/propose or /path/apply: answered 400 with the message (the CaptureError shape). */
export class PathChangeError extends CaptureError {}

export const MAX_MESSAGES = 12;
export const MAX_MESSAGE_CHARS = 4000;
export const MAX_CHANGES = 30;
const STEP_TITLE_MAX = 300;
const STAGE_TITLE_MAX = 200;
const NOTE_MAX = 1000;

export type PathChange =
  | { op: 'add_step'; stage: string; title: string; position: number | null; words: string }
  | { op: 'move_step'; id: string; stage: string; position: number | null; words: string }
  | { op: 'rename_step'; id: string; title: string; words: string }
  | { op: 'stop_step'; id: string; reason: string; words: string }
  | { op: 'done_step'; id: string; note: string; words: string }
  | { op: 'add_stage'; track: string | null; title: string; kind: 'steps' | 'count'; metric?: string; target?: number; due?: string; position: number | null; words: string }
  | { op: 'edit_stage'; id: string; title?: string; due?: string | null; target?: number; metric?: string; words: string }
  | { op: 'move_stage'; id: string; position: number | null; words: string }
  | { op: 'stop_stage'; id: string; reason: string; words: string };
export type Op = PathChange['op'];
const OPS: Op[] = ['add_step', 'move_step', 'rename_step', 'stop_step', 'done_step', 'add_stage', 'edit_stage', 'move_stage', 'stop_stage'];
const STRUCTURAL = new Set<Op>(['add_step', 'move_step', 'rename_step', 'add_stage', 'edit_stage', 'move_stage']);

export interface Message { role: 'person' | 'aimyear'; text: string }

// ---------- reading a change (from the model or from the app) ----------

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const posOf = (v: unknown): number | null | undefined => (v === null || v === undefined ? null : Number.isInteger(v) ? v as number : undefined);

/**
 * A change in the contract's shape, or null when it is not one. From the model every field is
 * present and null means "not given"; from the app a field left out is not given, and
 * edit_stage's `due: null` clears the due date.
 */
export function readChange(raw: unknown, fromModel: boolean): PathChange | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const op = o.op as Op;
  if (!OPS.includes(op)) return null;
  const words = (str(o.words) ?? '').trim().slice(0, 400);
  const id = str(o.id), stage = str(o.stage), title = str(o.title);
  // An empty date is no date: the model may write "" for a field it does not use.
  const due = str(o.due)?.trim() || undefined;
  const position = posOf(o.position);
  if (position === undefined) return null;
  switch (op) {
    case 'add_step': return stage !== undefined && title !== undefined ? { op, stage, title, position, words } : null;
    case 'move_step': return id !== undefined && stage !== undefined ? { op, id, stage, position, words } : null;
    case 'rename_step': return id !== undefined && title !== undefined ? { op, id, title, words } : null;
    case 'stop_step': return id !== undefined ? { op, id, reason: str(o.reason) ?? '', words } : null;
    case 'done_step': return id !== undefined ? { op, id, note: str(o.note) ?? '', words } : null;
    case 'add_stage': {
      if (title === undefined) return null;
      const track = o.track === null || o.track === undefined ? null : str(o.track);
      if (track === undefined) return null;
      const counted = (typeof o.metric === 'string' && !!o.metric) || (o.target !== undefined && o.target !== null);
      const kind = o.kind === 'count' || o.kind === 'steps' ? o.kind : o.kind === null || o.kind === undefined ? (counted ? 'count' : 'steps') : null;
      if (!kind) return null;
      const c: PathChange = { op, track, title, kind, position, words };
      if (str(o.metric) !== undefined) c.metric = str(o.metric);
      if (num(o.target) !== undefined) c.target = num(o.target);
      if (o.target !== undefined && o.target !== null && num(o.target) === undefined) return null;
      if (due !== undefined) c.due = due;
      return c;
    }
    case 'edit_stage': {
      if (id === undefined) return null;
      const c: PathChange = { op, id, words };
      if (title !== undefined) c.title = title;
      if (str(o.metric) !== undefined) c.metric = str(o.metric);
      if (num(o.target) !== undefined) c.target = num(o.target);
      else if (o.target !== undefined && o.target !== null) return null;
      if (due !== undefined) c.due = due;
      else if (!fromModel && o.due === null) c.due = null;
      return c;
    }
    case 'move_stage': return id !== undefined ? { op, id, position, words } : null;
    case 'stop_stage': return id !== undefined ? { op, id, reason: str(o.reason) ?? '', words } : null;
  }
}

// ---------- the path as the changes see it: open stages per track, open steps in order ----------

interface MStep { id: string | null; title: string }
interface MStage { id: string | null; track: string | null; title: string; kind: 'steps' | 'count'; metric: string | null; target: number | null; due: string | null; steps: MStep[] }

export interface Checked { index: number; change: PathChange; words: string }
export interface Checks {
  kept: Checked[];
  dropped: { index: number; change: PathChange; problem: string }[];
  /** The one set_path that carries the structural changes, or null when there are none. */
  input: PathInput | null;
  structural: Checked[];
  stepEnds: Checked[];
  stageStops: Checked[];
  /** edit_stage with due: null (set_path can't clear a date): edit_stage after set_path. */
  dueClears: Checked[];
}

const q = (s: string) => `"${s}"`;
const ordinal = (n: number) => `${n}${n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th'}`;
/** Where a step lands, in words: index `i` among `len` open steps after the change. */
const rank = (i: number, len: number) => (i === 0 ? 'first' : i === len - 1 ? 'last' : ordinal(i + 1));
const stepPlace = (i: number, len: number) => (len <= 1 ? '' : `, as the ${rank(i, len)} step`);

/**
 * Checks the changes against the path, in two passes like /path/apply runs them: the
 * structural ones in order (each position counts after the changes before it), then what ends.
 */
export function checkChanges(path: Path, aim: V4Aim | null, changes: PathChange[]): Checks {
  const keys = trackKeys(path);
  const byTrack = new Map<string | null, MStage[]>(keys.map(k => [k, stagesOf(path, k).filter(s => isOpen(s.status)).map(s => ({
    id: s.id, track: s.track, title: s.title, kind: s.kind, metric: s.metric, target: s.target, due: s.due,
    steps: stepsOf(path, s.id).filter(x => isOpen(x.status)).map(x => ({ id: x.id, title: x.title })),
  }))]));
  const all = () => [...byTrack.values()].flat();
  const stageById = (id: string) => all().find(s => s.id === id);
  const stepById = (id: string) => { for (const st of all()) { const i = st.steps.findIndex(x => x.id === id); if (i >= 0) return { stage: st, i, step: st.steps[i] }; } return null; };
  const trackTitle = (k: string | null) => (k === null ? 'the path' : q(path.tracks.find(t => t.id === k)?.title ?? k));
  const out: Checks = { kept: [], dropped: [], input: null, structural: [], stepEnds: [], stageStops: [], dueClears: [] };
  const title = (s: string, max: number) => { const t = normWhat(s); return t.length >= 1 && t.length <= max ? t : null; };
  const dueProblem = (d: string) => !isValidDate(d) ? `The date ${q(d)} is not a YYYY-MM-DD date.` : aim && d > aim.deadline ? `A stage is due by the aim's deadline (${aim.deadline}) at the latest.` : null;

  const structural = (c: PathChange): string | { words: string } => {
    switch (c.op) {
      case 'add_step': {
        const st = stageById(c.stage);
        if (!st) return `No open stage ${c.stage}.`;
        const t = title(c.title, STEP_TITLE_MAX);
        if (!t) return `A step title is 1 to ${STEP_TITLE_MAX} characters.`;
        const at = c.position ?? st.steps.length;
        if (at < 0 || at > st.steps.length) return `Position ${c.position} is outside "${st.title}" (${st.steps.length} open steps).`;
        st.steps.splice(at, 0, { id: null, title: t });
        c.title = t;
        return { words: `Add ${q(t)} to ${q(st.title)}${stepPlace(at, st.steps.length)}` };
      }
      case 'move_step': {
        const from = stepById(c.id);
        if (!from) return `No open step ${c.id}.`;
        const to = stageById(c.stage);
        if (!to) return `No open stage ${c.stage}.`;
        from.stage.steps.splice(from.i, 1);
        const at = c.position ?? to.steps.length;
        if (at < 0 || at > to.steps.length) { from.stage.steps.splice(from.i, 0, from.step); return `Position ${c.position} is outside "${to.title}".`; }
        to.steps.splice(at, 0, from.step);
        return { words: to === from.stage ? `Move ${q(from.step.title)} to be the ${rank(at, to.steps.length)} step in ${q(to.title)}` : `Move ${q(from.step.title)} to ${q(to.title)}${stepPlace(at, to.steps.length)}` };
      }
      case 'rename_step': {
        const s = stepById(c.id);
        if (!s) return `No open step ${c.id}.`;
        const t = title(c.title, STEP_TITLE_MAX);
        if (!t) return `A step title is 1 to ${STEP_TITLE_MAX} characters.`;
        if (t === s.step.title) return `"${t}" already has that title.`;
        const old = s.step.title;
        s.step.title = t; c.title = t;
        return { words: `Rename ${q(old)} to ${q(t)}` };
      }
      case 'add_stage': {
        let k: string | null = null;
        if (path.tracks.length) {
          const t = path.tracks.find(x => x.id === c.track || (c.track && x.title.toLowerCase() === c.track.trim().toLowerCase()));
          if (!t) return c.track ? `No track ${c.track}.` : 'Say which track the stage is on.';
          k = t.id; c.track = t.id;
        } else if (c.track) return 'The path has no tracks: a new stage has no track.';
        const t = title(c.title, STAGE_TITLE_MAX);
        if (!t) return `A stage title is 1 to ${STAGE_TITLE_MAX} characters.`;
        let metric: string | null = null;
        if (c.kind === 'count') {
          metric = c.metric !== undefined ? title(c.metric, STAGE_TITLE_MAX) : null;
          if (!metric || c.target === undefined) return 'A countable stage has a metric and a target.';
          c.metric = metric;
        } else { delete c.metric; delete c.target; }
        if (c.due !== undefined) { const p = dueProblem(c.due); if (p) return p; }
        const list = byTrack.get(k)!;
        const at = c.position ?? list.length;
        if (at < 0 || at > list.length) return `Position ${c.position} is outside ${trackTitle(k)} (${list.length} open stages).`;
        list.splice(at, 0, { id: null, track: k, title: t, kind: c.kind, metric, target: c.kind === 'count' ? c.target! : null, due: c.due ?? null, steps: [] });
        c.title = t;
        const where = list.length <= 1 ? '' : `, ${rank(at, list.length)} in ${trackTitle(k)}`;
        return { words: `Add the stage ${q(t)}${c.kind === 'count' ? ` (${c.target} ${metric})` : ''}${c.due ? `, due ${c.due}` : ''}${where}` };
      }
      case 'edit_stage': {
        const st = c.id ? stageById(c.id) : undefined;
        if (!st) return `No open stage ${c.id}.`;
        if (c.title === undefined && c.due === undefined && c.target === undefined && c.metric === undefined) return 'Nothing to change in the stage.';
        const parts: string[] = [];
        const old = st.title;
        if (c.title !== undefined) { const t = title(c.title, STAGE_TITLE_MAX); if (!t) return `A stage title is 1 to ${STAGE_TITLE_MAX} characters.`; c.title = t; }
        if (c.metric !== undefined) { const m = title(c.metric, STAGE_TITLE_MAX); if (!m) return 'Name what the stage counts.'; c.metric = m; }
        if (c.due) { const p = dueProblem(c.due); if (p) return p; }
        const metric = c.metric ?? st.metric, target = c.target ?? st.target;
        if ((c.metric !== undefined || c.target !== undefined) && (!metric || target === null)) return 'A countable stage has a metric and a target.';
        if (c.title !== undefined && c.title !== st.title) { parts.push(`rename it to ${q(c.title)}`); st.title = c.title; }
        if (c.metric !== undefined || c.target !== undefined) { parts.push(`count ${target} ${metric}`); Object.assign(st, { kind: 'count', metric, target }); }
        if (c.due !== undefined) { parts.push(c.due === null ? 'no due date' : `due ${c.due}`); st.due = c.due; }
        if (!parts.length) return 'Nothing changes in the stage.';
        return { words: `Change the stage ${q(old)}: ${parts.join(', ')}` };
      }
      case 'move_stage': {
        const st = stageById(c.id);
        if (!st) return `No open stage ${c.id}.`;
        const list = byTrack.get(st.track)!;
        const from = list.indexOf(st);
        const at = c.position ?? list.length - 1;
        if (at < 0 || at >= list.length) return `Position ${c.position} is outside ${trackTitle(st.track)} (${list.length} open stages).`;
        list.splice(from, 1); list.splice(at, 0, st);
        return { words: `Move the stage ${q(st.title)} to be ${rank(at, list.length)} in ${trackTitle(st.track)}` };
      }
      default: return 'not structural';
    }
  };

  const endedSteps = new Set<string>(), endedStages = new Set<string>();
  const ending = (c: PathChange): string | { words: string } => {
    if (c.op === 'stop_step' || c.op === 'done_step') {
      const s = stepById(c.id);
      if (!s || !s.step.id) return `No open step ${c.id}.`;
      if (endedSteps.has(c.id)) return `"${s.step.title}" already ends in this change.`;
      const text = normWhat(c.op === 'stop_step' ? c.reason : c.note);
      if (!text) return c.op === 'stop_step' ? `Say why "${s.step.title}" stops.` : `Say what came back when "${s.step.title}" was done.`;
      if (text.length > NOTE_MAX) return `At most ${NOTE_MAX} characters.`;
      endedSteps.add(c.id);
      if (c.op === 'stop_step') { c.reason = text; return { words: `Stop ${q(s.step.title)}: ${text}` }; }
      c.note = text; return { words: `Mark ${q(s.step.title)} done: ${text}` };
    }
    if (c.op === 'stop_stage') {
      const st = stageById(c.id);
      if (!st || !st.id) return `No open stage ${c.id}.`;
      if (endedStages.has(c.id)) return `"${st.title}" already stops in this change.`;
      const text = normWhat(c.reason);
      if (!text) return `Say why "${st.title}" stops.`;
      if (text.length > NOTE_MAX) return `At most ${NOTE_MAX} characters.`;
      endedStages.add(c.id);
      c.reason = text;
      const open = st.steps.filter(x => !x.id || !endedSteps.has(x.id)).length;
      return { words: `Stop the stage ${q(st.title)}${open ? ` and its ${open} open step${open === 1 ? '' : 's'}` : ''}: ${text}` };
    }
    return 'not an end';
  };

  const run = (i: number, c: PathChange, f: (c: PathChange) => string | { words: string }, into: Checked[]) => {
    const r = f(c);
    if (typeof r === 'string') { out.dropped.push({ index: i, change: c, problem: r }); return; }
    const k: Checked = { index: i, change: c, words: r.words };
    out.kept.push(k);
    into.push(k);
  };
  changes.forEach((c, i) => {
    if (!STRUCTURAL.has(c.op)) return;
    if (c.op === 'edit_stage' && c.due === null && c.title === undefined && c.metric === undefined && c.target === undefined) return run(i, c, structural, out.dueClears);
    run(i, c, structural, out.structural);
    if (c.op === 'edit_stage' && c.due === null && out.structural.at(-1)?.change === c) out.dueClears.push(out.structural.at(-1)!);
  });
  for (const [i, c] of changes.entries()) if (c.op === 'stop_step' || c.op === 'done_step') run(i, c, ending, out.stepEnds);
  for (const [i, c] of changes.entries()) if (c.op === 'stop_stage') run(i, c, ending, out.stageStops);
  out.kept.sort((a, b) => a.index - b.index);

  if (out.structural.length) {
    out.input = {
      tracks: path.tracks.map(t => ({ id: t.id, title: t.title, reach: t.reach })),
      stages: keys.flatMap(k => byTrack.get(k)!.map(st => ({
        ...(st.id ? { id: st.id } : {}), ...(st.track ? { track: st.track } : {}), title: st.title, kind: st.kind,
        ...(st.kind === 'count' ? { metric: st.metric!, target: st.target! } : {}), ...(st.due ? { due: st.due } : {}),
        steps: st.steps.map(x => ({ ...(x.id ? { id: x.id } : {}), title: x.title })),
      }))),
    };
  }
  return out;
}

// ---------- propose ----------

const TASK = `The person is on the Path screen of the AimYear app and says, in plain words, how to change their path toward the aim. "conversation" is what was said on this screen, oldest first; the last message is the person's, and "aimyear" messages are your earlier answers. "opened_from" is the stage or step the screen was opened from: "here", "this stage", "this step" and "it" mean that one unless the words say otherwise. "path" has each track's open stages in order (the first open stage of a track is its current one), each with its open steps in order (index 0 is the first) and, as context only, the titles of its done and stopped steps.

Propose the concrete changes that do what the person asked, and nothing more. The latest message wins: when it corrects an earlier proposal ("no, second", "not that one"), propose the whole corrected set again.

Each change has an "op"; the fields an op does not use are null:
- add_step: stage (a stage id), title, position (0-based index among that stage's open steps after the change; null for the end).
- move_step: id (a step id), stage (the stage it ends up in: the same one or another open stage), position (as for add_step).
- rename_step: id, title.
- stop_step: id, reason (why it stops, in the person's words).
- done_step: id, note (what came back, in the person's words).
- add_stage: track (a track id; null when the path has no tracks), title, kind ("steps", or "count" with metric and target), metric, target, due (YYYY-MM-DD or null), position (0-based among its track's open stages after the change; null for the end).
- edit_stage: id, and only the fields that change: title, due, target, metric.
- move_stage: id, position (0-based among its track's open stages).
- stop_stage: id, reason. Its open steps stop with it.
The changes run in the order given, and each position counts after the changes before it. A new stage has no id yet: its steps can't be added in the same answer; say they can be added once it is applied.

Rules:
- Use only ids from "path".
- Nothing ends silently (rule path.nothing_ends_silently): stop_step and stop_stage need the reason the person gave, done_step needs what came back. If they did not say it, propose no such change and ask for it in "question". Backlog that is not for now can be stopped with that as the reason ("backlog, not for now").
- Never invent facts (rule answer.no_invented_facts): no names, numbers, dates or results the person did not say. A step title keeps the person's words, made into one concrete action (rule step.concrete), in their language. A stage title says what will be true when it is done.
- When the words are ambiguous (which stage? which step? what reason?), ask one short question in "question" and propose only the changes that are clear. Otherwise "question" is null.
- "words" for each change: one plain line the person reads before applying, in their language, for example: Add "Call Joey" to "December launch", as the first step.
- "speak": one or two plain sentences saying what will change, or, with a question, why you ask. No markdown. Write in the person's language ("language" when given).`;

const NULLABLE = (t: string) => ({ type: [t, 'null'] });
const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['speak', 'question', 'changes'],
  properties: {
    speak: { type: 'string' },
    question: NULLABLE('string'),
    changes: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['op', 'id', 'stage', 'track', 'title', 'position', 'reason', 'note', 'kind', 'metric', 'target', 'due', 'words'],
        properties: {
          op: { type: 'string', enum: OPS }, id: NULLABLE('string'), stage: NULLABLE('string'), track: NULLABLE('string'), title: NULLABLE('string'),
          position: NULLABLE('integer'), reason: NULLABLE('string'), note: NULLABLE('string'), kind: NULLABLE('string'),
          metric: NULLABLE('string'), target: NULLABLE('number'), due: NULLABLE('string'), words: { type: 'string' },
        },
      },
    },
  },
};

interface ModelProposal { speak: string; question: string | null; changes: PathChange[]; unread: number }

const plain = (s: string, max: number) => s.replace(/[*`#]+/g, '').replace(/\s+/g, ' ').trim().slice(0, max);

function parseProposal(j: unknown): ModelProposal | null {
  if (!j || typeof j !== 'object') return null;
  const o = j as { speak?: unknown; question?: unknown; changes?: unknown };
  if (typeof o.speak !== 'string' || !Array.isArray(o.changes)) return null;
  const changes = o.changes.slice(0, MAX_CHANGES).map(c => readChange(c, true));
  const question = typeof o.question === 'string' && o.question.trim() ? plain(o.question, 400) : null;
  return { speak: plain(o.speak, 600), question, changes: changes.filter((c): c is PathChange => !!c), unread: changes.filter(c => !c).length };
}

export interface ProposeBody { messages: Message[]; stage: string | null; step: string | null; language: string | null }

/** The request body of /path/propose, checked; a PathChangeError (400) when it is not one. */
export function readProposeBody(b: unknown): ProposeBody {
  const o = (b ?? {}) as Record<string, unknown>;
  const shape = 'Send { "messages": [{ "role": "person" | "aimyear", "text": "..." }], "stage"?: "<id>", "step"?: "<id>", "language"?: "en" }.';
  if (!Array.isArray(o.messages) || !o.messages.length) throw new PathChangeError(`Say what to change. ${shape}`);
  if (o.messages.length > MAX_MESSAGES) throw new PathChangeError(`At most ${MAX_MESSAGES} messages: start the change again with fewer words.`);
  const messages = o.messages.map((m, i): Message => {
    const x = (m ?? {}) as { role?: unknown; text?: unknown };
    if (x.role !== 'person' && x.role !== 'aimyear') throw new PathChangeError(`Message ${i + 1}: role is "person" or "aimyear".`);
    if (typeof x.text !== 'string' || !x.text.trim()) throw new PathChangeError(`Message ${i + 1} has no text.`);
    if (x.text.length > MAX_MESSAGE_CHARS) throw new PathChangeError(`Message ${i + 1} is longer than ${MAX_MESSAGE_CHARS} characters.`);
    return { role: x.role, text: x.text.trim() };
  });
  if (messages.at(-1)!.role !== 'person') throw new PathChangeError('The last message is the person\'s.');
  const opt = (v: unknown, name: string) => {
    if (v === undefined || v === null || v === '') return null;
    if (typeof v !== 'string' || v.length > 100) throw new PathChangeError(`${name} is an id from get_path.`);
    return v;
  };
  const language = typeof o.language === 'string' && o.language.trim() ? o.language.trim().slice(0, 20) : null;
  return { messages, stage: opt(o.stage, 'stage'), step: opt(o.step, 'step'), language };
}

const english = (language: string | null) => !language || /^en\b/i.test(language);

export interface Proposal { result: 'done'; speak: string; changes: PathChange[]; question: string | null }

export class V4PathChange {
  constructor(private svc: V4Service) {}

  /** POST /path/propose: the changes the person's words ask for, checked against the path. Nothing is saved. */
  async propose(body: ProposeBody): Promise<Proposal | Reply> {
    const k = this.svc.kit();
    const ctx = await k.context();
    if (!ctx.aim) return { result: 'done', speak: 'Set the aim first: a path leads to an aim.', changes: [], question: null };
    if (!(await k.isPro(k.store.uid).catch(() => false))) {
      return refused('Changing the path in your own words is part of AimYear Pro.', { code: 'pro_required', speak: 'Changing the path in your own words is part of AimYear Pro. You can still change one step or stage at a time.' });
    }
    const path = await k.store.getPath();
    const cur = new Set(currentStages(path).map(s => s.id));
    const stageAt = (id: string | null) => { const s = id ? path.stages.find(x => x.id === id && isOpen(x.status)) : undefined; return s ? { id: s.id, title: s.title } : null; };
    const stepAt = (id: string | null) => { const s = id ? path.steps.find(x => x.id === id && isOpen(x.status)) : undefined; return s ? { id: s.id, title: s.title, stage: s.stage } : null; };
    const input = {
      today: ctx.today, language: body.language,
      aim: { title: ctx.aim.title, metric: ctx.aim.metric ?? null, deadline: ctx.aim.deadline },
      tracks: path.tracks.map(t => ({ id: t.id, title: t.title })),
      path: trackKeys(path).flatMap(key => stagesOf(path, key).filter(s => isOpen(s.status)).map(s => {
        const steps = stepsOf(path, s.id);
        return {
          id: s.id, track: s.track, title: s.title, kind: s.kind, metric: s.metric, target: s.target, value: s.value, due: s.due, current: cur.has(s.id),
          open_steps: steps.filter(x => isOpen(x.status)).map(x => ({ id: x.id, title: x.title, hard: x.hard })),
          done_steps: steps.filter(x => x.status === 'done').map(x => x.title),
          stopped_steps: steps.filter(x => x.status === 'stopped').map(x => x.title),
        };
      })),
      opened_from: { stage: stageAt(body.stage), step: stepAt(body.step) },
      conversation: body.messages,
    };
    const ask = (tier: 'haiku' | 'opus') => k.gate.reason({ uid: k.store.uid, tool: 'path/propose', what: 'path_change', tier, task: TASK, input, schema: SCHEMA, parse: parseProposal, style: ctx.style });
    const usable = (p: ModelProposal | null) => !!p && (p.question !== null || checkChanges(path, ctx.aim, structuredClone(p.changes)).kept.length > 0);
    let p = k.gate.hasReviewer ? await ask('haiku') : null;
    if (k.gate.hasReviewer && !usable(p)) p = (await ask('opus')) ?? p;
    if (!p) return { result: 'done', speak: 'AimYear could not work out the change right now. Try again in a moment.', changes: [], question: null };

    const checks = checkChanges(path, ctx.aim, p.changes);
    const en = english(body.language);
    const changes = checks.kept.map(c => ({ ...c.change, words: en || !c.change.words ? c.words : c.change.words }));
    const dropped = checks.dropped.length + p.unread;
    let speak = p.speak;
    if (!changes.length && !p.question) speak = 'AimYear could not turn that into a change to the path. Say it another way, for example: add a step to call Joey, first in the December launch stage.';
    else if (changes.length && dropped) speak = `${changes.length === 1 ? 'This change fits' : `These ${changes.length} changes fit`} the path. ${dropped === 1 ? 'One part' : 'Some parts'} of what you said did not match it: say ${dropped === 1 ? 'it' : 'them'} again another way if something is missing.`;
    else if (!speak) speak = p.question ?? 'Check the changes, then apply them.';
    return { result: 'done', speak, changes, question: p.question };
  }

  /** POST /path/apply: the accepted changes, checked again and written through the gate. */
  async apply(raw: unknown): Promise<Record<string, unknown>> {
    if (!Array.isArray(raw) || !raw.length) throw new PathChangeError('Send { "changes": [...] } as /path/propose returned them.');
    if (raw.length > MAX_CHANGES) throw new PathChangeError(`At most ${MAX_CHANGES} changes at once.`);
    const changes = raw.map((c, i) => {
      const r = readChange(c, false);
      if (!r) throw new PathChangeError(`Change ${i + 1} is not one AimYear knows: op is one of ${OPS.join(', ')}, with that op's fields.`);
      return r;
    });
    const k = this.svc.kit();
    const [path, aim] = await Promise.all([k.store.getPath(), k.store.getAim()]);
    const checks = checkChanges(path, aim, changes);
    if (checks.dropped.length) {
      const d = checks.dropped[0];
      throw new PathChangeError(`${d.problem} The path may have changed since this was proposed: describe the change again.`);
    }
    const said = (c: Checked) => (c.change.words || c.words);
    const isSaved = (r: Reply) => r.result === 'done' || r.result === 'done_with_changes';
    const madeChanges: EnvChange[] = [];
    const lines: string[] = [];
    let applied = 0;
    let last: Reply | null = null;
    const finish = async (stopped: Reply | null) => {
      const pathNow = await this.svc.getPath();
      const base = { ...(stopped ?? last ?? {}) } as Record<string, unknown>;
      delete base.tracks; delete base.stages;
      if (stopped) {
        const before = applied ? `Saved: ${lines.join('; ')}. Then this was not saved: ` : '';
        return { ...base, speak: `${before}${stopped.speak}`, applied, path: pathNow };
      }
      const why = madeChanges.map(c => c.why).filter(Boolean).join(' ');
      return {
        ...base, result: madeChanges.length ? 'done_with_changes' : 'done', ...(madeChanges.length ? { changes: madeChanges } : {}),
        speak: `${applied === 1 ? 'Changed' : `${applied} changes saved`}: ${lines.join('; ')}.${why ? ` ${why}` : ''}`, applied, path: pathNow,
      };
    };
    const took = (r: Reply, items: Checked[], count = items.length) => {
      last = r;
      if (r.result === 'done_with_changes') madeChanges.push(...r.changes);
      applied += count;
      lines.push(...items.map(said));
    };

    if (checks.input) {
      const r = await this.svc.setPath(checks.input);
      if (!isSaved(r)) return finish(r);
      took(r, checks.structural);
    }
    for (const c of checks.stepEnds) {
      const ch = c.change as Extract<PathChange, { op: 'stop_step' | 'done_step' }>;
      const r = ch.op === 'stop_step' ? await this.svc.editStep({ id: ch.id, status: 'stopped', stop_reason: ch.reason }) : await this.svc.editStep({ id: ch.id, status: 'done', done_note: ch.note });
      if (!isSaved(r)) return finish(r);
      took(r, [c]);
    }
    const stopping = new Set(checks.stageStops.map(c => (c.change as { id: string }).id));
    for (const c of checks.stageStops) {
      const ch = c.change as Extract<PathChange, { op: 'stop_stage' }>;
      const r = await this.svc.editStage({ id: ch.id, status: 'stopped', stop_reason: ch.reason });
      if (!isSaved(r)) return finish(r);
      took(r, [c]);
    }
    for (const c of checks.dueClears) {
      const ch = c.change as Extract<PathChange, { op: 'edit_stage' }>;
      const counted = checks.structural.includes(c);
      if (stopping.has(ch.id)) { if (!counted) { applied++; lines.push(said(c)); } continue; }
      const r = await this.svc.editStage({ id: ch.id, due: null });
      if (!isSaved(r)) return finish(r);
      took(r, counted ? [] : [c], counted ? 0 : 1);
    }
    return finish(null);
  }
}
