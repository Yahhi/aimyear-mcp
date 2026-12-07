/**
 * Step 1 of the v4 backend: the record behind the gate (proposals/backend-redesign.md, "Build
 * order"). Entries (moves and sessions as one), the timer, the week's shape, settings, and
 * get_brief with the facts only. Every write passes the gate; every answer is the envelope.
 */
import { randomUUID } from 'node:crypto';
import { addDays, isValidDate, isoWeekday, localDate, weekStart } from '../dates.js';
import { done, needsChanges, refused, saved, type Change, type Reply } from './envelope.js';
import { Gate, type GateContext } from './gate/gate.js';
import { correctionSpec, entrySpec, normWhat, settingsSpec, shapeSpec, startSpec, type EntryDraft, type ShapeDraft } from './gate/specs.js';
import { aimSpec, itemEditSpec, pathSpec, progressSpec, softStarts, type AimDraft, type ItemEdit, type PathDraft, type PathInput } from './gate/specs-path.js';
import { aimPace, currentStages, nextStepOf, pathView } from './path.js';
import { weekFacts, weekSentence } from './days.js';
import { reasoned, type ProCheck, type ReasonedResult } from './pro-line.js';
import { resolveStyle, type StyleSource } from './styles.js';
import type { V4Store } from './store.js';
import { isOpen, WEEKDAYS, type Area, type DayLevel, type DayShape, type Entry, type Path, type Progress, type ShapeBlock, type Stage, type Status, type Step, type Tracking, type V4Aim, type V4Settings, type Weekday } from './types.js';

export interface ServiceDeps {
  store: V4Store;
  gate: Gate;
  isPro: ProCheck;
  styles?: StyleSource | null;
  stylesEnabled?: boolean;
  now?: () => Date;
  defaultTimezone?: string;
}

/** An entry as tools show it. */
export function view(e: Entry, quiet: boolean) {
  return {
    id: e.id, what: e.what, at: e.at, date: e.date, kind: e.minutes === null ? 'move' : 'session',
    ...(quiet ? {} : { minutes: e.minutes }),
    toward_aim: e.toward_aim, hard: e.hard, step: e.step, project: e.project, area: e.area,
    judged_by: e.judged_by, rationale: e.rationale,
  };
}

const judgedWords = (e: Pick<Entry, 'toward_aim' | 'hard'>) =>
  e.toward_aim === null ? 'not judged yet (AimYear will judge it when its reviewer is back)'
    : e.toward_aim ? (e.hard ? 'toward the aim, on the hard part' : 'toward the aim')
      : 'not toward the aim';

export class V4Service {
  private store: V4Store;
  private gate: Gate;
  private now: () => Date;
  constructor(private deps: ServiceDeps) {
    this.store = deps.store;
    this.gate = deps.gate;
    this.now = deps.now ?? (() => new Date());
  }

  private get rules() { return this.gate.rules; }

  async settings(): Promise<V4Settings> {
    const s = await this.store.getSettings();
    return s ?? { timezone: this.deps.defaultTimezone ?? 'UTC', tracking: 'time', weekly_target: this.rules.settings.weekly_target_default, style: null, updated_at: '' };
  }

  private async context(s?: V4Settings): Promise<GateContext & { settings: V4Settings }> {
    const settings = s ?? await this.settings();
    const today = localDate(this.now(), settings.timezone);
    const [aim, steps, recent, style] = await Promise.all([
      this.store.getAim(), this.store.getOpenSteps(), this.store.listEntries(addDays(today, -7), today),
      resolveStyle(settings.style, this.deps.styles ?? null, this.rules, !!this.deps.stylesEnabled),
    ]);
    return {
      uid: this.store.uid, aim, steps, today, timezone: settings.timezone, style, settings,
      recent: recent.slice(-10).reverse().map(e => ({ what: e.what, date: e.date, toward_aim: e.toward_aim, hard: e.hard })),
    };
  }

  private async weekLine(settings: V4Settings, today: string) {
    const entries = await this.store.listEntries(addDays(weekStart(today), -7 * 12), addDays(weekStart(today), 6));
    return weekFacts(entries, today, settings.timezone, settings.weekly_target, this.rules.settings.min_session_minutes);
  }

  private entryFrom(id: string, f: EntryDraft, judged_by: Entry['judged_by'], rationale: string | null, created_at?: string): Entry {
    const now = this.now().toISOString();
    return {
      id, what: f.what, at: f.at, date: f.date!, minutes: f.minutes, ended_at: f.ended_at,
      toward_aim: f.toward_aim ?? null, hard: f.hard ?? null, step: f.step ?? null,
      project: f.project, area: f.area, judged_by, rationale, source: f.source,
      created_at: created_at ?? now, updated_at: now,
    };
  }

  // ---------- the record ----------

  async addEntry(a: { what: string; at?: string; minutes?: number | null; project?: string | null; area?: Area | null }): Promise<Reply> {
    const ctx = await this.context();
    const draft: EntryDraft = { what: a.what, at: a.at ?? this.now().toISOString(), minutes: a.minutes ?? null, ended_at: null, project: a.project ?? null, area: a.area ?? null, source: 'added' };
    if (draft.minutes !== null && Number.isFinite(Date.parse(draft.at))) draft.ended_at = new Date(Date.parse(draft.at) + draft.minutes * 60_000).toISOString();
    const sameDay = await this.sameDayLookup(draft.at, ctx.timezone);
    const r = await this.gate.review(entrySpec(this.rules, { tool: 'add_entry', tracking: ctx.settings.tracking, sameDay, now: this.now() }), draft, ctx);
    if (!r.ok) return r.reply;
    if (r.fields.minutes === null) r.fields.ended_at = null;
    const entry = this.entryFrom(randomUUID().slice(0, 12), r.fields, r.judged_by, r.judged_by === 'code' && !ctx.aim ? 'No aim set yet, so nothing counts toward it.' : r.rationale);
    await this.store.saveEntry(entry);
    const w = await this.weekLine(ctx.settings, ctx.today);
    const quiet = ctx.settings.tracking !== 'time';
    return saved(`Recorded ${entry.minutes === null ? 'a move' : 'a session'} for ${entry.date}: "${entry.what}", ${judgedWords(entry)}. ${weekSentence(w)}`, r.changes,
      { entry: view(entry, quiet), week: w, ...(quiet ? { quiet_numbers: true } : {}) }, r.reviewed_by);
  }

  /** Entries of the local day an ISO time falls on, read lazily by the duplicate check. */
  private async sameDayLookup(at: string, tz: string) {
    const t = Date.parse(at);
    const date = Number.isFinite(t) ? localDate(new Date(t), tz) : localDate(this.now(), tz);
    const list = await this.store.listEntries(date, date);
    return (d: string) => (d === date ? list : []);
  }

  async listEntries(a: { from?: string; to?: string }): Promise<Reply> {
    const s = await this.settings();
    const today = localDate(this.now(), s.timezone);
    const to = a.to ?? today, from = a.from ?? addDays(to, -6);
    if (!isValidDate(from) || !isValidDate(to) || from > to) return needsChanges([{ field: 'from', problem: 'from and to are YYYY-MM-DD dates, from not after to.', example: `{"from": "${addDays(today, -6)}", "to": "${today}"}` }]);
    if (addDays(from, 92) < to) return needsChanges([{ field: 'from', problem: 'At most 92 days at once.', example: addDays(to, -30) }]);
    const entries = await this.store.listEntries(from, to);
    const quiet = s.tracking !== 'time';
    const toward = entries.filter(e => e.toward_aim).length;
    return done(`${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} from ${from} to ${to}, ${toward} toward the aim.`, { from, to, entries: entries.map(e => view(e, quiet)), ...(quiet ? { quiet_numbers: true } : {}) });
  }

  async editEntry(a: { id: string; what?: string; at?: string; minutes?: number | null; project?: string | null; area?: Area | null; toward_aim?: boolean; hard?: boolean; step?: string | null }): Promise<Reply> {
    const old = await this.store.getEntry(a.id);
    if (!old) return refused(`No entry ${a.id}. list_entries shows the ids.`, { code: 'not_found' });
    const ctx = await this.context();
    const changes: Change[] = [];
    let entry: Entry = { ...old };
    let reviewed_by;
    const rewords = a.what !== undefined || a.at !== undefined || a.minutes !== undefined;
    if (rewords) {
      const draft: EntryDraft = {
        what: a.what ?? old.what, at: a.at ?? old.at, minutes: a.minutes === undefined ? old.minutes : a.minutes,
        ended_at: null, project: a.project === undefined ? old.project : a.project, area: a.area === undefined ? old.area : a.area, source: old.source,
      };
      if (draft.minutes !== null && Number.isFinite(Date.parse(draft.at))) draft.ended_at = new Date(Date.parse(draft.at) + draft.minutes * 60_000).toISOString();
      const sameDay = await this.sameDayLookup(draft.at, ctx.timezone);
      const r = await this.gate.review(entrySpec(this.rules, { tool: 'edit_entry', tracking: ctx.settings.tracking, sameDay, now: this.now(), excludeId: old.id }), draft, ctx);
      if (!r.ok) return r.reply;
      // The person's own correction stays theirs (rule entry.correction): new words are judged again only if the model judged them before.
      const keepUser = old.judged_by === 'user';
      entry = this.entryFrom(old.id, { ...r.fields, ...(keepUser ? { toward_aim: old.toward_aim, hard: old.hard, step: old.step } : {}) }, keepUser ? 'user' : r.judged_by, keepUser ? old.rationale : r.rationale, old.created_at);
      changes.push(...r.changes);
      reviewed_by = r.reviewed_by;
    } else {
      if (a.project !== undefined) entry.project = a.project;
      if (a.area !== undefined) entry.area = a.area;
    }
    if (a.toward_aim !== undefined || a.hard !== undefined || a.step !== undefined) {
      const r = await this.gate.review(correctionSpec(this.rules), { toward_aim: a.toward_aim, hard: a.hard, step: a.step, current: { toward_aim: entry.toward_aim, hard: entry.hard } }, ctx);
      if (!r.ok) return r.reply;
      if (a.toward_aim !== undefined) entry.toward_aim = a.toward_aim;
      if (a.hard !== undefined) entry.hard = a.hard;
      else if (entry.toward_aim === false) entry.hard = false;
      if (a.step !== undefined) entry.step = a.step;
      else if (entry.toward_aim === false) entry.step = null;
      entry.judged_by = 'user';
      entry.rationale = 'Corrected by the person.';
      reviewed_by = r.reviewed_by;
    }
    entry.updated_at = this.now().toISOString();
    await this.store.saveEntry(entry);
    const quiet = ctx.settings.tracking !== 'time';
    const w = await this.weekLine(ctx.settings, ctx.today);
    return saved(`Entry updated: "${entry.what}", ${judgedWords(entry)}. ${weekSentence(w)}`, changes, { entry: view(entry, quiet), week: w, ...(quiet ? { quiet_numbers: true } : {}) }, reviewed_by);
  }

  async deleteEntry(id: string): Promise<Reply> {
    const old = await this.store.getEntry(id);
    if (!old) return refused(`No entry ${id}. list_entries shows the ids.`, { code: 'not_found' });
    await this.store.deleteEntry(id);
    return done(`Deleted: "${old.what}" on ${old.date}.`, { deleted: id });
  }

  // ---------- the timer ----------

  async startWork(a: { what: string; project?: string | null; area?: Area | null }): Promise<Reply> {
    const ctx = await this.context();
    const r = await this.gate.review(startSpec(this.rules, { tracking: ctx.settings.tracking }), { what: a.what, project: a.project ?? null, area: a.area ?? null }, ctx);
    if (!r.ok) return r.reply;
    const nowIso = this.now().toISOString();
    const s = { id: randomUUID().slice(0, 12), what: r.fields.what, started_at: nowIso, project: r.fields.project, area: r.fields.area };
    const out = await this.store.startSession(s, nowIso);
    if (!out.started) return done(`"${out.session.what}" is already running since ${out.session.started_at}; nothing new was started.`, { session: out.session }, r.reviewed_by);
    const timer = await this.store.getTimer();
    const others = timer.running.length - 1;
    return done(`Started: "${s.what}".${others ? ` ${others} other session${others === 1 ? '' : 's'} running too.` : ''} When it ends, stop_work with what changed.`, { session: s, running: timer.running }, r.reviewed_by);
  }

  async stopWork(a: { session_id?: string; what: string; end_at?: string }): Promise<Reply> {
    const ctx = await this.context();
    const timer = await this.store.getTimer();
    let s = a.session_id ? timer.running.find(r => r.id === a.session_id) : undefined;
    if (a.session_id && !s) {
      // A retried stop: the entry already carries the session's id.
      const e = await this.store.getEntry(a.session_id);
      if (e) return done(`Already stopped and recorded: "${e.what}".`, { entry: view(e, ctx.settings.tracking !== 'time') });
      return refused(`No running session ${a.session_id}.${timer.running.length ? ' get_brief lists what runs.' : ' Nothing runs now.'}`, { code: 'not_running' });
    }
    if (!s) {
      if (!timer.running.length) return refused('Nothing runs now. To record work that had no timer, use add_entry.', { code: 'not_running', belongs: 'add_entry' });
      if (timer.running.length > 1) return needsChanges([{ field: 'session_id', problem: `${timer.running.length} sessions run; say which one stops.`, example: timer.running.map(r => `${r.id} ("${r.what}")`).join(', ') }]);
      s = timer.running[0];
    }
    const nowMs = this.now().getTime();
    let end = nowMs;
    if (a.end_at !== undefined) {
      const t = Date.parse(a.end_at);
      if (!Number.isFinite(t) || t < Date.parse(s.started_at)) return needsChanges([{ field: 'end_at', problem: 'end_at is an ISO time after the session started, or left out for now.', example: new Date(nowMs).toISOString() }]);
      end = Math.min(t, nowMs);
    }
    const minutes = Math.round((end - Date.parse(s.started_at)) / 60_000);
    const nowIso = new Date(nowMs).toISOString();
    if (minutes < this.rules.settings.min_session_minutes) {
      // Rule entry.minutes: an accidental start, not a fact of work, so nothing is stored.
      await this.store.stopSession(s.id, null, nowIso);
      return done(`Stopped "${s.what}" after under ${this.rules.settings.min_session_minutes} minutes: taken as an accidental start, nothing recorded.`, { stopped: s.id, recorded: false });
    }
    const draft: EntryDraft = { what: a.what, at: s.started_at, minutes, ended_at: new Date(end).toISOString(), project: s.project, area: s.area, source: 'timer' };
    const sameDay = await this.sameDayLookup(draft.at, ctx.timezone);
    const r = await this.gate.review(entrySpec(this.rules, { tool: 'stop_work', tracking: ctx.settings.tracking, sameDay, now: this.now() }), draft, ctx);
    if (!r.ok) {
      // Not saved: the session keeps running until a stop passes.
      return { ...r.reply, speak: `${r.reply.speak} The session keeps running until it is stopped with what changed.` } as Reply;
    }
    if (r.fields.minutes === null) r.fields.ended_at = null;
    const entry = this.entryFrom(s.id, r.fields, r.judged_by, r.judged_by === 'code' && !ctx.aim ? 'No aim set yet, so nothing counts toward it.' : r.rationale);
    const stopped = await this.store.stopSession(s.id, entry, nowIso);
    if (!stopped) return done(`"${s.what}" was already stopped.`, { stopped: s.id });
    const w = await this.weekLine(ctx.settings, ctx.today);
    const quiet = ctx.settings.tracking !== 'time';
    const len = quiet || entry.minutes === null ? '' : ` (${entry.minutes} min)`;
    return saved(`Stopped and recorded${len}: "${entry.what}", ${judgedWords(entry)}. ${weekSentence(w)}`, r.changes, { entry: view(entry, quiet), week: w, ...(quiet ? { quiet_numbers: true } : {}) }, r.reviewed_by);
  }

  // ---------- the week's shape ----------

  async describeWeek(a: { blocks: (ShapeBlock & { days: Weekday[] })[] }): Promise<Reply> {
    const ctx = await this.context();
    const r = await this.gate.review(shapeSpec(this.rules, { tool: 'describe_week' }), { blocks: a.blocks, weekly: true } as ShapeDraft, ctx);
    if (!r.ok) return r.reply;
    const blocks = r.fields.blocks.map(b => ({ ...b, days: b.days! }));
    await this.store.saveWeekShape({ blocks, updated_at: this.now().toISOString() });
    return saved(`Saved the usual week: ${countKinds(blocks)}.`, r.changes, { week: blocks }, r.reviewed_by);
  }

  async describeDay(a: { date?: string; level?: DayLevel | null; blocks?: ShapeBlock[] | null }): Promise<Reply> {
    const ctx = await this.context();
    const date = a.date ?? ctx.today;
    if (!isValidDate(date)) return needsChanges([{ field: 'date', problem: 'date is YYYY-MM-DD.', example: ctx.today }]);
    if (date < ctx.today) return needsChanges([{ field: 'date', problem: 'A day\'s change is for today or a day ahead; what happened is recorded as entries.', example: ctx.today }]);
    if (date > addDays(ctx.today, 14)) return needsChanges([{ field: 'date', problem: 'Up to 14 days ahead.', example: addDays(ctx.today, 1) }]);
    if (a.level == null && a.blocks == null) return needsChanges([{ field: 'level', problem: 'Say how the day changes: a level, free blocks, or both.', example: '{"level": "lighter"}' }]);
    let blocks: ShapeBlock[] | null = null, changes: Change[] = [], reviewed_by;
    if (a.blocks) {
      const r = await this.gate.review(shapeSpec(this.rules, { tool: 'describe_day' }), { blocks: a.blocks, weekly: false, date, level: a.level ?? null } as ShapeDraft, ctx);
      if (!r.ok) return r.reply;
      blocks = r.fields.blocks.map(({ days: _d, ...b }) => b);
      changes = r.changes;
      reviewed_by = r.reviewed_by;
    }
    const shape: DayShape = { date, level: a.level ?? null, blocks, updated_at: this.now().toISOString() };
    await this.store.saveDayShape(shape);
    return saved(`Saved ${date === ctx.today ? 'today' : date}: ${shape.level ?? 'as usual'}${blocks ? `, ${countKinds(blocks)}` : ''}.`, changes, { day: shape }, reviewed_by);
  }

  // ---------- settings ----------

  async getSettings(): Promise<Reply> {
    const s = await this.settings();
    return done(`Timezone ${s.timezone}, tracking ${s.tracking}, weekly target ${s.weekly_target} days.`, { settings: { timezone: s.timezone, tracking: s.tracking, weekly_target: s.weekly_target } });
  }

  async setSettings(a: { timezone?: string; tracking?: Tracking; weekly_target?: number }): Promise<Reply> {
    const ctx = await this.context();
    const r = await this.gate.review(settingsSpec(this.rules), a, ctx);
    if (!r.ok) return r.reply;
    const next: V4Settings = { ...ctx.settings, ...Object.fromEntries(Object.entries(r.fields).filter(([, v]) => v !== undefined)), updated_at: this.now().toISOString() };
    await this.store.saveSettings(next);
    return saved(`Saved: timezone ${next.timezone}, tracking ${next.tracking}, weekly target ${next.weekly_target} days.`, r.changes, { settings: { timezone: next.timezone, tracking: next.tracking, weekly_target: next.weekly_target } }, r.reviewed_by);
  }

  // ---------- the aim and the path (step 2) ----------

  /** Draft and save in one tool: the rubric's next question until the aim is good, then saved. */
  async setAim(a: AimDraft): Promise<Reply> {
    const ctx = await this.context();
    const r = await this.gate.review(aimSpec(this.rules, { today: ctx.today }), a, ctx);
    if (!r.ok) return r.reply;
    const f = r.fields;
    const old = ctx.aim;
    const nowIso = this.now().toISOString();
    const sameNumber = old && old.kind === f.kind && old.metric === f.metric;
    const aim: V4Aim = {
      kind: f.kind!, title: f.title!, deadline: f.deadline!,
      ...(f.kind === 'count' ? { metric: f.metric, baseline: f.baseline, target: f.target } : {}),
      ...(f.why ? { why: normWhat(f.why) } : old?.why ? { why: old.why } : {}),
      ...(f.area ? { area: f.area } : old?.area ? { area: old.area } : {}),
      ...(sameNumber && old?.value !== undefined ? { value: old.value } : {}),
      set_at: old?.set_at ?? nowIso, updated_at: nowIso,
    };
    await this.store.saveAim(aim);
    const unjudged = r.judged_by === 'none' ? ' AimYear could not check it with a model right now; the code checks passed.' : '';
    const next = (await this.store.getPath()).stages.length ? '' : ' Next: the path, the stages toward it (set_path), the first one achievable.';
    return saved(`${old ? 'Aim updated' : 'Aim saved'}: ${aimSentence(aim, ctx.today, ctx.settings.tracking !== 'time')}${unjudged}${next}`, r.changes, { aim, pace: aimPace(aim, ctx.today) }, r.reviewed_by);
  }

  async getPath(): Promise<Reply> {
    const s = await this.settings();
    const today = localDate(this.now(), s.timezone);
    const [aim, path] = await Promise.all([this.store.getAim(), this.store.getPath()]);
    const v = pathView(path);
    const cur = currentStages(path);
    const speak = !aim ? 'No aim set yet: set_aim first, then the path.'
      : !path.stages.length ? `No path yet toward "${aim.title}". set_path writes the tracks, stages and steps in one call.`
        : `${path.tracks.length ? `${path.tracks.length} track${path.tracks.length === 1 ? '' : 's'}; ` : ''}current: ${cur.map(st => `"${st.title}"${nextStepOf(path, st.id) ? `, next step "${nextStepOf(path, st.id)!.title}"` : ', no open step'}`).join('; ') || 'every stage is done or stopped'}.`;
    return done(speak, { aim: aim ? { title: aim.title, deadline: aim.deadline, pace: aimPace(aim, today) } : null, ...v, updated_at: path.updated_at || null });
  }

  /** The whole path, replaced in one call. Ids keep stages and steps; open ones can't be dropped silently. */
  async setPath(a: PathInput): Promise<Reply> {
    const ctx = await this.context();
    const old = await this.store.getPath();
    const r = await this.gate.review(pathSpec(this.rules, { old, aim: ctx.aim, now: this.now().toISOString() }), { input: a } as PathDraft, ctx);
    if (!r.ok) return r.reply;
    const path = r.fields.path!;
    await this.store.savePath(path);
    const soft = softStarts(path);
    const warn = soft.map(x => `"${x.stage.title}" starts with "${x.step.title}", preparation, while a hard step waits in it: put the hard step first unless this one blocks it (rule stage.hard_first).`);
    const open = path.steps.filter(s => isOpen(s.status)).length;
    const cur = currentStages(path);
    return saved(`Path saved: ${path.stages.filter(s => isOpen(s.status)).length} open stage${path.stages.length === 1 ? '' : 's'}, ${open} open step${open === 1 ? '' : 's'}. Current: ${cur.map(s => `"${s.title}"`).join(', ') || 'none'}.${warn.length ? ' ' + warn.join(' ') : ''}`, r.changes,
      { ...pathView(path), ...(warn.length ? { warnings: warn } : {}) }, r.reviewed_by);
  }

  async editStep(a: { id: string; title?: string; status?: Status; done_note?: string; stop_reason?: string; replaced_by?: string }): Promise<Reply> {
    const ctx = await this.context();
    const path = await this.store.getPath();
    const step = path.steps.find(s => s.id === a.id);
    if (!step) return refused(`No step ${a.id}. get_path shows the ids.`, { code: 'not_found' });
    if (!isOpen(step.status) && (a.status === undefined || isOpen(a.status) || a.title !== undefined)) return refused(`"${step.title}" is ${step.status}: done and stopped steps stay as history. Add a new step with set_path.`, { code: 'history' });
    if (!isOpen(step.status)) return refused(`"${step.title}" is already ${step.status}.`, { code: 'history' });
    if (a.title === undefined && a.status === undefined) return needsChanges([{ field: 'status', problem: 'Say what changes: a new title, or a status (done with done_note, stopped with stop_reason).', example: '{"status": "done", "done_note": "3 replied, 1 wants a call"}' }]);
    const r = await this.gate.review(itemEditSpec(this.rules, { tool: 'edit_step', aimDeadline: ctx.aim?.deadline ?? null }), { what: 'step', current: { title: step.title, status: step.status }, title: a.title, status: a.status, done_note: a.done_note, stop_reason: a.stop_reason, replaced_by: a.replaced_by } as ItemEdit, ctx);
    if (!r.ok) return r.reply;
    const f = r.fields;
    const nowIso = this.now().toISOString();
    const stage = path.stages.find(s => s.id === step.stage)!;
    if (f.title !== undefined && f.title !== step.title) { step.title = f.title; step.hard = f.title_hard ?? null; }
    let recorded: Entry | null = null, replacement: Step | null = null, proposal: unknown = undefined;
    if (f.status === 'done') {
      Object.assign(step, { status: 'done', done_note: f.done_note, ended_at: nowIso });
      recorded = await this.recordFinished(step, stage, f.done_note!, ctx.today, ctx.timezone);
    } else if (f.status === 'stopped') {
      Object.assign(step, { status: 'stopped', stop_reason: f.stop_reason, ended_at: nowIso });
      if (f.replaced_by) {
        replacement = { id: randomUUID().slice(0, 10), stage: step.stage, title: f.replaced_by, status: 'todo', hard: f.new_hard ?? null, done_note: null, stop_reason: null, replaced_by: null, ended_at: null };
        step.replaced_by = replacement.id;
        path.steps.splice(path.steps.indexOf(step) + 1, 0, replacement);
      } else {
        proposal = await this.proposeReplacement('step', step.title, f.stop_reason!, stage, path, ctx);
      }
    } else if (f.status === 'doing' || f.status === 'todo') step.status = f.status;
    path.updated_at = nowIso;
    await this.store.savePath(path);
    const next = nextStepOf(path, stage.id);
    const words = f.status === 'done' ? `Done: "${step.title}". What came back: ${step.done_note}${recorded ? ' Recorded as a move toward the aim.' : ''}`
      : f.status === 'stopped' ? `Stopped: "${step.title}" (${step.stop_reason}).${replacement ? ` Replaced by "${replacement.title}".` : ''}`
        : `Saved "${step.title}"${f.status ? `, ${f.status}` : ''}.`;
    const ask = f.status === 'stopped' && !replacement ? replacementWords(proposal) : '';
    return saved(`${words}${ask}${next && f.status ? ` Next in "${stage.title}": "${next.title}".` : ''}`, r.changes,
      { step, stage: { id: stage.id, title: stage.title }, ...(recorded ? { entry: view(recorded, ctx.settings.tracking !== 'time') } : {}), ...(replacement ? { replacement } : {}), ...(proposal !== undefined ? { proposal } : {}), next_step: next }, r.reviewed_by);
  }

  async editStage(a: { id: string; title?: string; status?: Status; done_note?: string; stop_reason?: string; metric?: string; target?: number; due?: string | null }): Promise<Reply> {
    const ctx = await this.context();
    const path = await this.store.getPath();
    const stage = path.stages.find(s => s.id === a.id);
    if (!stage) return refused(`No stage ${a.id}. get_path shows the ids.`, { code: 'not_found' });
    if (!isOpen(stage.status)) return refused(`"${stage.title}" is ${stage.status}: done and stopped stages stay as history. Add a new stage with set_path.`, { code: 'history' });
    if ([a.title, a.status, a.metric, a.target, a.due].every(x => x === undefined)) return needsChanges([{ field: 'status', problem: 'Say what changes: title, metric, target, due, or a status (done with done_note, stopped with stop_reason).', example: '{"status": "stopped", "stop_reason": "..."}' }]);
    const r = await this.gate.review(itemEditSpec(this.rules, { tool: 'edit_stage', aimDeadline: ctx.aim?.deadline ?? null }), { what: 'stage', current: { title: stage.title, status: stage.status }, title: a.title, status: a.status, done_note: a.done_note, stop_reason: a.stop_reason, metric: a.metric, target: a.target, due: a.due } as ItemEdit, ctx);
    if (!r.ok) return r.reply;
    const f = r.fields;
    const nowIso = this.now().toISOString();
    if (f.title !== undefined) stage.title = f.title;
    if (a.metric !== undefined || a.target !== undefined) {
      const metric = a.metric !== undefined ? normWhat(a.metric) : stage.metric;
      const target = a.target !== undefined ? a.target : stage.target;
      if (!metric || target === null || !Number.isFinite(target)) return needsChanges([{ field: 'target', problem: 'A countable stage has a metric and a target.', example: '{"metric": "conversations", "target": 20}' }]);
      Object.assign(stage, { kind: 'count', metric, target });
    }
    if (a.due !== undefined) stage.due = a.due;
    let proposal: unknown = undefined, recorded: Entry | null = null;
    const closed: string[] = [];
    if (f.status === 'done' || f.status === 'stopped') {
      // Nothing ends silently: the stage's open steps end with it, with the reason said.
      for (const st of path.steps.filter(x => x.stage === stage.id && isOpen(x.status))) {
        Object.assign(st, { status: 'stopped', stop_reason: f.status === 'done' ? `the stage was done without it: ${f.done_note}` : `the stage stopped: ${f.stop_reason}`, ended_at: nowIso });
        closed.push(st.title);
      }
      if (f.status === 'done') {
        Object.assign(stage, { status: 'done', done_note: f.done_note, ended_at: nowIso });
        recorded = await this.recordFinished(null, stage, f.done_note!, ctx.today, ctx.timezone);
      } else {
        Object.assign(stage, { status: 'stopped', stop_reason: f.stop_reason, ended_at: nowIso });
        proposal = await this.proposeReplacement('stage', stage.title, f.stop_reason!, stage, path, ctx);
      }
    } else if (f.status) stage.status = f.status;
    path.updated_at = nowIso;
    await this.store.savePath(path);
    const nextStage = currentStages(path).find(s => s.track === stage.track) ?? null;
    const words = f.status === 'done' ? `Stage done: "${stage.title}". What came back: ${stage.done_note}`
      : f.status === 'stopped' ? `Stage stopped: "${stage.title}" (${stage.stop_reason}).${replacementWords(proposal)}`
        : `Saved stage "${stage.title}".`;
    return saved(`${words}${closed.length ? ` ${closed.length} open step${closed.length === 1 ? '' : 's'} ended with it.` : ''}${f.status && nextStage ? ` Current stage now: "${nextStage.title}".` : ''}`, r.changes,
      { stage, closed_steps: closed, ...(recorded ? { entry: view(recorded, ctx.settings.tracking !== 'time') } : {}), ...(proposal !== undefined ? { proposal } : {}), current_stage: nextStage ? { id: nextStage.id, title: nextStage.title } : null }, r.reviewed_by);
  }

  /** Rule step.done_note: a finished step or stage is a move toward the aim, unless an entry already records it. */
  private async recordFinished(step: Step | null, stage: Stage, note: string, today: string, tz: string): Promise<Entry | null> {
    if (step) {
      const recent = await this.store.listEntries(addDays(today, -6), today);
      if (recent.some(e => e.step === step.id)) return null;
    }
    const nowIso = this.now().toISOString();
    const e: Entry = {
      id: randomUUID().slice(0, 12), what: `${step ? step.title : `Stage "${stage.title}" done`}: ${note}`.slice(0, this.rules.settings.max_entry_chars),
      at: nowIso, date: localDate(this.now(), tz), minutes: null, ended_at: null,
      toward_aim: true, hard: step?.hard ?? null, step: step?.id ?? null, project: null, area: null,
      judged_by: 'code', rationale: step ? 'A finished step of the path.' : 'A finished stage of the path.', source: 'added', created_at: nowIso, updated_at: nowIso,
    };
    await this.store.saveEntry(e);
    return e;
  }

  /** What replaces a stopped step or stage: a Pro reasoned answer, or the question to ask. */
  private async proposeReplacement(what: 'step' | 'stage', title: string, reason: string, stage: Stage, path: Path, ctx: GateContext): Promise<ReasonedResult<{ proposal: string; why: string } | null>> {
    return reasoned(this.deps.isPro, this.store.uid, 'replace_stopped_step', () => this.gate.reason({
      uid: this.store.uid, tool: what === 'step' ? 'edit_step' : 'edit_stage', what: 'replace_stopped', tier: 'opus', style: ctx.style,
      task: `A ${what} of the path was stopped. Propose the one ${what} that replaces it: a concrete action on the hard part (rules method.hard_first, step.concrete) that tries the same stage another way, using what the stop reason teaches. If nothing in the facts supports a good proposal, say so in "why" and leave "proposal" empty.`,
      input: { aim: ctx.aim, stopped: { what, title, reason }, stage: { title: stage.title, kind: stage.kind, metric: stage.metric, target: stage.target, value: stage.value }, stage_steps: path.steps.filter(s => s.stage === stage.id).map(s => ({ title: s.title, status: s.status, done_note: s.done_note, stop_reason: s.stop_reason })), recent_entries: ctx.recent },
      schema: { type: 'object', additionalProperties: false, required: ['proposal', 'why'], properties: { proposal: { type: 'string' }, why: { type: 'string' } } },
      parse: j => { const o = j as { proposal?: unknown; why?: unknown }; return typeof o?.proposal === 'string' && typeof o.why === 'string' ? { proposal: o.proposal.trim().slice(0, 300), why: o.why.trim().slice(0, 400) } : null; },
    }));
  }

  /** A value of the aim's metric or of a countable stage; a stage that reaches its target is done. */
  async recordProgress(a: { target?: string; value: number; date?: string; note?: string | null }): Promise<Reply> {
    const ctx = await this.context();
    const path = await this.store.getPath();
    const r = await this.gate.review(progressSpec(this.rules, { today: ctx.today, aim: ctx.aim, path }), { target: a.target ?? 'aim', value: a.value, date: a.date ?? ctx.today, note: a.note ?? null }, ctx);
    if (!r.ok) return r.reply;
    const f = r.fields;
    const nowIso = this.now().toISOString();
    const p: Progress = { id: `${f.target}_${f.date}`, target: f.target, value: f.value, date: f.date, note: f.note, at: nowIso };
    await this.store.saveProgress(p);
    const latest = (await this.store.listProgress(f.target)).at(-1)!;
    let finished: Stage | null = null;
    if (f.target === 'aim') {
      const aim = { ...ctx.aim!, value: latest.value, updated_at: nowIso };
      await this.store.saveAim(aim);
      const reached = aim.kind === 'done' ? aim.value === 1 : aim.target! >= (aim.baseline ?? 0) ? aim.value! >= aim.target! : aim.value! <= aim.target!;
      const pace = aimPace(aim, ctx.today);
      return done(`Recorded ${aim.kind === 'done' ? (f.value === 1 ? 'the aim as done' : 'the aim as not done yet') : `${f.value} ${aim.metric}`} on ${f.date}${f.note ? ` (${f.note})` : ''}.${reached ? ' The aim is reached.' : pace.needed_per_week !== null && ctx.settings.tracking === 'time' ? ` ${pace.needed_per_week} a week still needed to reach ${aim.target} by ${aim.deadline}.` : ''}`, { progress: p, aim: { title: aim.title, value: aim.value, target: aim.target ?? null, deadline: aim.deadline }, pace }, r.reviewed_by);
    }
    const stage = path.stages.find(s => s.id === f.target)!;
    stage.value = latest.value;
    if (isOpen(stage.status) && stage.target !== null && stage.value >= stage.target) {
      Object.assign(stage, { status: 'done', done_note: f.note ?? `reached ${stage.value} ${stage.metric}`, ended_at: nowIso });
      finished = stage;
    }
    path.updated_at = nowIso;
    await this.store.savePath(path);
    const nextStage = finished ? currentStages(path).find(s => s.track === stage.track) : null;
    return done(`Recorded ${f.value} ${stage.metric} for "${stage.title}" on ${f.date}.${finished ? ` Target ${stage.target} reached: the stage is done.${nextStage ? ` Current stage now: "${nextStage.title}".` : ''}` : ` Target ${stage.target}.`}`, { progress: p, stage: { id: stage.id, title: stage.title, value: stage.value, target: stage.target, status: stage.status } }, r.reviewed_by);
  }

  // ---------- the brief ----------

  /**
   * The start of every chat, facts only in step 1: what runs, today's entries, days toward the
   * aim this week against the weekly target, and the week's shape for today. The verdict and
   * what to push first come in step 4 (Pro, through the reasoned() line).
   */
  async getBrief(): Promise<Reply> {
    const s = await this.settings();
    const now = this.now();
    const today = localDate(now, s.timezone);
    const [aim, timer, week, todayEntries, weekShape, dayShape, path] = await Promise.all([
      this.store.getAim(), this.store.getTimer(), this.weekLine(s, today), this.store.listEntries(today, today),
      this.store.getWeekShape(), this.store.getDayShape(today), this.store.getPath(),
    ]);
    const current = currentStages(path).map(st => {
      const next = nextStepOf(path, st.id);
      return { track: st.track ? path.tracks.find(t => t.id === st.track)?.title ?? null : null, stage: { id: st.id, title: st.title, kind: st.kind, value: st.value, target: st.target, due: st.due }, next_step: next ? { id: next.id, title: next.title, hard: next.hard } : null };
    });
    const quiet = s.tracking !== 'time';
    const weekday = WEEKDAYS[isoWeekday(today) - 1];
    const usual = (weekShape?.blocks ?? []).filter(b => b.days.includes(weekday)).map(({ days: _d, ...b }) => b);
    const running = timer.running.map(r => ({ ...r, ...(quiet ? {} : { minutes_so_far: Math.max(0, Math.round((now.getTime() - Date.parse(r.started_at)) / 60_000)) }) }));
    const verdict = await reasoned(this.deps.isPro, this.store.uid, 'verdict', async () => null);
    const aimToday = todayEntries.filter(e => e.toward_aim).length;
    const parts = [
      aim ? `Aim: ${aimSentence(aim, today, quiet)}` : 'No aim set yet: nothing counts toward the aim until there is one. set_aim first.',
      aim && !path.stages.length ? 'No path yet: set_path.' : '',
      current.length ? `Next: ${current.map(c => c.next_step ? `"${c.next_step.title}"` : `"${c.stage.title}" has no open step`).join('; ')}.` : '',
      running.length ? `Running: ${running.map(r => `"${r.what}"`).join(', ')}.` : 'Nothing runs now.',
      `Today: ${todayEntries.length} entr${todayEntries.length === 1 ? 'y' : 'ies'}${todayEntries.length ? `, ${aimToday} toward the aim` : ''}.`,
      weekSentence(week),
      dayShape?.level && dayShape.level !== 'usual' ? `Today is marked ${dayShape.level}.` : '',
    ].filter(Boolean);
    return done(parts.join(' '), {
      today,
      aim: aim ? { title: aim.title, kind: aim.kind, metric: aim.metric ?? null, value: aim.value ?? aim.baseline ?? null, target: aim.target ?? null, deadline: aim.deadline, pace: aimPace(aim, today) } : null,
      path: { current },
      running,
      today_entries: todayEntries.map(e => view(e, quiet)),
      week,
      shape: { usual_today: usual, today: dayShape ? { level: dayShape.level, blocks: dayShape.blocks } : null, week_described: !!weekShape },
      // Step 4: the verdict and what to push first (Pro). Until then, null.
      verdict: verdict.available ? verdict.value : null,
      push_first: null,
      ...(quiet ? { quiet_numbers: true } : {}),
    });
  }
}

function countKinds(blocks: { kind: string }[]) {
  const n = (k: string) => blocks.filter(b => b.kind === k).length;
  const words = [[n('busy'), 'busy'], [n('free'), 'free'], [n('aim_meeting'), 'meeting toward the aim']] as const;
  return words.filter(([c]) => c).map(([c, w]) => `${c} ${w} block${c === 1 ? '' : 's'}`).join(', ') || 'no blocks';
}


/** The aim in one sentence: what, how far, by when. */
export function aimSentence(aim: V4Aim, today: string, quiet: boolean) {
  const pace = aimPace(aim, today);
  if (aim.kind === 'done') return `"${aim.title}" by ${aim.deadline}${aim.value === 1 ? ', done' : ''}.`;
  const now = aim.value ?? aim.baseline;
  return `"${aim.title}": ${now} of ${aim.target} ${aim.metric} by ${aim.deadline}${!quiet && pace.needed_per_week !== null ? `, about ${pace.needed_per_week} a week still needed` : ''}.`;
}

/** The words for a stopped step's replacement: AimYear's proposal (Pro) or the question to ask. */
function replacementWords(p: unknown) {
  const r = p as ReasonedResult<{ proposal: string; why: string } | null> | undefined;
  if (!r) return '';
  if (r.available && r.value?.proposal) return ` AimYear proposes instead: "${r.value.proposal}" (${r.value.why}). Ask the person; if yes, add it with set_path or edit_step replaced_by.`;
  return ' Ask the person what replaces it (a different way to the same stage, on the hard part), then add it with set_path.';
}
