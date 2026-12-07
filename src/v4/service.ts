/**
 * Step 1 of the v4 backend: the record behind the gate (proposals/backend-redesign.md, "Build
 * order"). Entries (moves and sessions as one), the timer, the week's shape, settings, and
 * get_brief with the facts only. Every write passes the gate; every answer is the envelope.
 */
import { randomUUID } from 'node:crypto';
import { addDays, isValidDate, isoWeekday, localDate, weekStart } from '../dates.js';
import { done, needsChanges, refused, saved, type Change, type Reply } from './envelope.js';
import { Gate, type GateContext } from './gate/gate.js';
import { correctionSpec, entrySpec, settingsSpec, shapeSpec, startSpec, type EntryDraft, type ShapeDraft } from './gate/specs.js';
import { weekFacts, weekSentence } from './days.js';
import { reasoned, type ProCheck } from './pro-line.js';
import { resolveStyle, type StyleSource } from './styles.js';
import type { V4Store } from './store.js';
import { WEEKDAYS, type Area, type DayLevel, type DayShape, type Entry, type ShapeBlock, type Tracking, type V4Settings, type Weekday } from './types.js';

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
    const [aim, timer, week, todayEntries, weekShape, dayShape] = await Promise.all([
      this.store.getAim(), this.store.getTimer(), this.weekLine(s, today), this.store.listEntries(today, today),
      this.store.getWeekShape(), this.store.getDayShape(today),
    ]);
    const quiet = s.tracking !== 'time';
    const weekday = WEEKDAYS[isoWeekday(today) - 1];
    const usual = (weekShape?.blocks ?? []).filter(b => b.days.includes(weekday)).map(({ days: _d, ...b }) => b);
    const running = timer.running.map(r => ({ ...r, ...(quiet ? {} : { minutes_so_far: Math.max(0, Math.round((now.getTime() - Date.parse(r.started_at)) / 60_000)) }) }));
    const verdict = await reasoned(this.deps.isPro, this.store.uid, 'verdict', async () => null);
    const aimToday = todayEntries.filter(e => e.toward_aim).length;
    const parts = [
      aim ? `Aim: ${aim.title}.` : 'No aim set yet: nothing counts toward the aim until there is one.',
      running.length ? `Running: ${running.map(r => `"${r.what}"`).join(', ')}.` : 'Nothing runs now.',
      `Today: ${todayEntries.length} entr${todayEntries.length === 1 ? 'y' : 'ies'}${todayEntries.length ? `, ${aimToday} toward the aim` : ''}.`,
      weekSentence(week),
      dayShape?.level && dayShape.level !== 'usual' ? `Today is marked ${dayShape.level}.` : '',
    ].filter(Boolean);
    return done(parts.join(' '), {
      today,
      aim: aim ? { title: aim.title, kind: aim.kind, metric: aim.metric ?? null, target: aim.target ?? null, deadline: aim.deadline } : null,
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

