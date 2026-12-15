/**
 * Step 1 of the v4 backend: the record behind the gate (proposals/backend-redesign.md, "Build
 * order"). Entries (moves and sessions as one), the timer, the week's shape, settings, and
 * get_brief with the facts only. Every write passes the gate; every answer is the envelope.
 */
import { randomUUID } from 'node:crypto';
import { addDays, atLocal, isValidDate, isoWeekday, localDate, weekStart } from '../dates.js';
import { done, needsChanges, refused, saved, type Change, type Reply, type ReviewedBy } from './envelope.js';
import { Gate, type GateContext } from './gate/gate.js';
import { correctionSpec, entrySpec, normWhat, settingsSpec, shapeSpec, startSpec, type EntryDraft, type SettingsDraft, type ShapeDraft } from './gate/specs.js';
import { aimSpec, itemEditSpec, memorySpec, pathSpec, progressSpec, softStarts, type AimDraft, type ItemEdit, type MemoryDraft, type PathDraft, type PathInput } from './gate/specs-path.js';
import { aimPace, currentStages, nextStepOf, pathView } from './path.js';
import { weekFacts, weekSentence } from './days.js';
import { reasoned, type ProCheck, type ReasonedResult } from './pro-line.js';
import { resolveStyle, type StyleSource } from './styles.js';
import type { V4Store } from './store.js';
import { isOpen, ranMs, WEEKDAYS, type Area, type PausedSession, type RunningSession, type DayLevel, type DayShape, type Entry, type Path, type Progress, type ShapeBlock, type Stage, type Status, type Step, type Tracking, type V4Aim, type V4Settings, type VaultItem, type VaultKind, type IdeaStatus, type Verdict, type Weekday, type Onboarding } from './types.js';
import { factsSentence, firstWeekOf, firstWeekSentence, judge, periodFacts, periodRange, type Facts, type FirstWeek, type Label, type Period } from './review.js';

/** Period all reads entries from here: older than any AimYear record. */
const RECORD_START = '2000-01-01';
import { routinesFor, V4Plans } from './plan.js';
import { firstWeekRange, freeWeekRuns, freeWeekStart, freeWeekView, type Access, type FreeWeekStart, type FreeWeekView } from './free-week.js';
import { aboutPerson, currentStageIds, itemViews, matches, needsPlacing, nowFitText, quote, type ItemView } from './vault.js';

export interface ServiceDeps {
  store: V4Store;
  gate: Gate;
  isPro: ProCheck;
  /**
   * Set only on a call the AimYear app makes in onboarding (header x-aimyear-context:
   * onboarding, with the app's Firebase sign-in): without Pro, reasoned answers are allowed up
   * to this many per account (docs/pricing.md, "Onboarding has its own AI allowance").
   */
  onboardingAi?: number;
  styles?: StyleSource | null;
  stylesEnabled?: boolean;
  now?: () => Date;
  defaultTimezone?: string;
  /** After an entry is saved (add_entry, stop_work): the automatic WIP todo (src/v4/posting.ts). Its answer joins the reply. */
  onEntry?: (e: Entry, s: V4Settings, svc: V4Service) => Promise<{ speak: string; data: Record<string, unknown> } | null>;
  /** After a session starts or stops: the pushes for the timer (src/v4/push.ts syncTimer). */
  onTimer?: (svc: V4Service) => Promise<unknown>;
  /** After settings change: the weekly review email and the nudges are queued, moved or dropped (src/v4/weekly.ts armSchedules). */
  onSettings?: (s: V4Settings, svc: V4Service) => Promise<void>;
}

/** Settings as tools show them (the style stays out: not exposed to the person's AI). */
export function settingsView(s: V4Settings) {
  return { timezone: s.timezone, tracking: s.tracking, weekly_target: s.weekly_target, weekly_review_email: s.weekly_review_email ?? true, post_to: s.post_to ?? null, public_work: s.public_work ?? { aim: false, aim_hashtag: null, projects: [] }, onboarding: s.onboarding ?? null };
}
const publicWords = (s: V4Settings) => {
  const pw = s.public_work;
  const what = [pw?.aim ? 'work toward the aim' : '', ...(pw?.projects ?? []).map(p => `"${p.name}"`)].filter(Boolean);
  return what.length ? ` Public on WIP: ${what.join(', ')}.` : '';
};

const ROUTINE_MATCH_TASK = `"work" is one entry of the person's record: work they just finished, in their own words (spoken words may be misheard: "cloud code" can be Claude Code). "routines" are their small daily steps that are still open today.
List each routine this work did: the work names the same place, channel or action (a comment on that subreddit, the video that was posted). Level full when the routine as written was done, minimum when only its bad-day minimum was. A routine the work does not mention is not done: never guess. Answer {"done": [{"id": "...", "level": "full"}]}, or {"done": []}.`;
const ROUTINE_MATCH_SCHEMA = { type: 'object', additionalProperties: false, required: ['done'], properties: { done: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'level'], properties: { id: { type: 'string' }, level: { type: 'string', enum: ['full', 'minimum'] } } } } } };
const NUMBER_TASK = `"work" is one entry of the person's record, in their own words. "aim" is their aim with its metric (what is counted), its target and its number now ("value", null when nothing was recorded yet, with "last" the date and note of the latest value).
Decide whether this work says the aim's number moved: money received for a money metric, users who signed up or paid for a users metric, and so on, in the metric's own terms. Planning, trying, asking or sending is not the number moving; only a result that the metric counts is. When it moved, "value" is the aim's number after it: a total, in the metric's unit. Add what the work reports to the number now, unless the metric counts per period ("in one calendar month") and "last" is from an earlier period: then start from 0 for this period. Never invent an amount the work does not give. "note" is one short line of what moved it, in the person's words ("Joey paid 97 USD"). Answer {"moved": false, "value": null, "note": ""} when it did not move.`;
const NUMBER_SCHEMA = { type: 'object', additionalProperties: false, required: ['moved', 'value', 'note'], properties: { moved: { type: 'boolean' }, value: { type: ['number', 'null'] }, note: { type: 'string' } } };
const numberWords = (n: { value: number; note: string } | null, metric?: string) => n ? ` It says the aim's number moved: ${n.value} ${metric ?? ''} (${n.note}). It is not counted yet: record_progress with value ${n.value} counts it.`.replace(/ +\(/, ' (') : '';
const tickedWords = (t: { title: string; level: string }[]) => t.length ? ` Ticked ${t.map(x => `"${x.title}"${x.level === 'minimum' ? ' (the minimum)' : ''}`).join(' and ')}.` : '';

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

  /** The timer's pushes; a failure never fails the start or stop. */
  private async afterTimer() { await this.deps.onTimer?.(this).catch(e => console.error('[timer] pushes failed', (e as Error).message)); }

  /** The same service for a call made in the app's onboarding: reasoned answers up to `limit` without Pro. */
  withOnboarding(limit: number): V4Service { return new V4Service({ ...this.deps, onboardingAi: limit }); }
  /**
   * The free week: the one on record, else (an aim saved before 0.18.0) counted from the day the
   * aim was first saved, read only, never written here. A failed read counts as none.
   */
  private async freeWeek(): Promise<FreeWeekStart | null> {
    try {
      const w = await this.store.getFreeWeek();
      if (w) return w;
      const aim = await this.store.getAim();
      const at = aim?.set_at ?? aim?.updated_at;
      if (!at || !Number.isFinite(Date.parse(at))) return null;
      return freeWeekStart(new Date(at), (await this.settings()).timezone);
    } catch (e) { console.error('[free_week] read failed', (e as Error).message); return null; }
  }

  /**
   * Who the account is to the Pro checks: real Pro first (RevenueCat, the v4 mirror,
   * AIMYEAR_PRO_UIDS), then the free first week, else free. A failing check counts as no.
   */
  async access(week?: FreeWeekStart | null): Promise<Access> {
    if (await this.deps.isPro(this.store.uid).catch(() => false)) return 'pro';
    return freeWeekRuns(week === undefined ? await this.freeWeek() : week, this.now()) ? 'free_week' : 'free';
  }

  /** Whether the free first week runs now (src/v4/free-week.ts). */
  async freeWeekActive() { return freeWeekRuns(await this.freeWeek(), this.now()); }

  /** Pro wherever the server checks Pro: real Pro, or the free first week (docs/pricing.md). */
  hasPro: ProCheck = async uid => (uid === this.store.uid ? (await this.access()) !== 'free' : this.deps.isPro(uid).catch(() => false));

  /** Where the account stands in its free week, for get_brief and get_settings. */
  private async freeWeekInfo() {
    const w = await this.freeWeek();
    return { access: await this.access(w), free_week: w ? freeWeekView(w, this.now()) : null };
  }

  /**
   * May this call get a reasoned answer: Pro (or the free week), or else one from the
   * onboarding allowance. Pro never touches the allowance. A failing check counts as no.
   */
  private mayReason: ProCheck = async uid => {
    if (await this.hasPro(uid)) return true;
    const limit = this.deps.onboardingAi ?? 0;
    if (limit <= 0) return false;
    return (await this.store.takeOnboardingAi(limit).catch(e => { console.error('[onboarding_ai] count failed', (e as Error).message); return { taken: false }; })).taken;
  };

  /** What the step-5 modules (plans, posting) share with the service: the store, the gate, the clock, the gate context. */
  kit() {
    return { store: this.store, gate: this.gate, now: this.now, isPro: this.hasPro, context: () => this.context(), settings: () => this.settings(), week: (s: V4Settings, today: string) => this.weekLine(s, today) };
  }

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

  /** [routines] false: the caller ticked a routine itself (edit_plan_item with what). */
  async addEntry(a: { what: string; at?: string; minutes?: number | null; project?: string | null; area?: Area | null }, opts: { routines?: boolean } = {}): Promise<Reply> {
    const ctx = await this.context();
    const draft: EntryDraft = { what: a.what, at: a.at ?? this.now().toISOString(), minutes: a.minutes ?? null, ended_at: null, project: a.project ?? null, area: a.area ?? null, source: 'added' };
    if (draft.minutes !== null && Number.isFinite(Date.parse(draft.at))) draft.ended_at = new Date(Date.parse(draft.at) + draft.minutes * 60_000).toISOString();
    const sameDay = await this.sameDayLookup(draft.at, ctx.timezone);
    const r = await this.gate.review(entrySpec(this.rules, { tool: 'add_entry', tracking: ctx.settings.tracking, sameDay, now: this.now() }), draft, ctx);
    if (!r.ok) return r.reply;
    if (r.fields.minutes === null) r.fields.ended_at = null;
    const entry = this.entryFrom(randomUUID().slice(0, 12), r.fields, r.judged_by, r.judged_by === 'code' && !ctx.aim ? 'No aim set yet, so nothing counts toward it.' : r.rationale);
    await this.store.saveEntry(entry);
    const [after, ticked, moved] = await Promise.all([this.afterEntry(entry, ctx.settings), opts.routines === false ? [] : this.tickRoutinesFrom(entry), this.numberFrom(entry, ctx.aim)]);
    const w = await this.weekLine(ctx.settings, ctx.today);
    const quiet = ctx.settings.tracking !== 'time';
    return saved(`Recorded ${entry.minutes === null ? 'a move' : 'a session'} for ${entry.date}: "${entry.what}", ${judgedWords(entry)}. ${weekSentence(w)}${tickedWords(ticked)}${numberWords(moved, ctx.aim?.metric)}${after ? ` ${after.speak}` : ''}`, r.changes,
      { entry: view(entry, quiet), week: w, ...(ticked.length ? { routines_ticked: ticked.map(t => t.id) } : {}), ...(moved ? { progress_suggestion: { target: 'aim', value: moved.value, date: entry.date, note: moved.note } } : {}), ...(after?.data ?? {}), ...(quiet ? { quiet_numbers: true } : {}) }, r.reviewed_by);
  }

  /**
   * Rule routine.from_entry: the routines of the entry's day that are still open and that this
   * work did ("commented on two r/ClaudeCode posts" ticks the r/ClaudeCode routine). One Haiku
   * call, only when the day has an open routine; it never fails the write it follows.
   */
  private async tickRoutinesFrom(e: Entry): Promise<{ id: string; title: string; level: 'full' | 'minimum' }[]> {
    try {
      if (!this.gate.hasReviewer) return [];
      const [routines, weekPlans] = await Promise.all([this.store.getRoutines(), this.store.listPlans(weekStart(e.date), addDays(weekStart(e.date), 6))]);
      const open = routinesFor(routines, e.date, weekPlans).filter(r => !r.done);
      if (!open.length) return [];
      const picked = await this.gate.reason({
        uid: this.store.uid, tool: 'routines/from_entry', what: 'routine_match', tier: 'haiku', task: ROUTINE_MATCH_TASK,
        input: { work: e.what, routines: open.map(r => ({ id: r.id, routine: r.title, minimum: r.minimum })) }, schema: ROUTINE_MATCH_SCHEMA,
        parse: j => {
          const d = (j as { done?: unknown } | null)?.done;
          return Array.isArray(d) ? d.filter((x): x is { id: string; level: 'full' | 'minimum' } => !!x && typeof x.id === 'string' && (x.level === 'full' || x.level === 'minimum')) : null;
        },
      });
      const hits = (picked ?? []).flatMap(p => { const r = open.find(o => o.id === p.id); return r ? [{ id: r.id, title: r.title, level: p.level }] : []; });
      if (!hits.length) return [];
      const nowIso = this.now().toISOString();
      const plan = (await this.store.getPlan(e.date)) ?? { date: e.date, items: [], ticks: {}, updated_at: nowIso };
      for (const h of hits) plan.ticks[h.id.slice('routine:'.length)] ??= { level: h.level, count: 1, at: nowIso };
      plan.updated_at = nowIso;
      await this.store.savePlan(plan);
      return hits;
    } catch (err) { console.error('[v4 entry] routine ticks failed', (err as Error).message); return []; }
  }

  /**
   * Whether the work says the aim's number moved ("Joey paid 97 USD" for a money aim; her
   * report 2026-12-10: the move was recorded and the number stayed at 0). One Haiku call, only
   * for a counted aim and work that has a number in it; it is a suggestion, never saved here:
   * the reply carries progress_suggestion and the person counts it (record_progress). Never
   * fails the write it follows.
   */
  private async numberFrom(e: Entry, aim: V4Aim | null): Promise<{ value: number; note: string } | null> {
    try {
      if (!this.gate.hasReviewer || !aim || aim.kind !== 'count' || e.toward_aim === false || !/\d/.test(e.what)) return null;
      const last = (await this.store.listProgress('aim')).at(-1);
      const out = await this.gate.reason({
        uid: this.store.uid, tool: 'entry/aim_number', what: 'aim_number', tier: 'haiku', task: NUMBER_TASK, schema: NUMBER_SCHEMA,
        input: { work: e.what, date: e.date, aim: { title: aim.title, metric: aim.metric ?? null, target: aim.target ?? null, value: aim.value ?? null, last: last ? { date: last.date, note: last.note } : null } },
        parse: j => {
          const o = (j ?? {}) as { moved?: unknown; value?: unknown; note?: unknown };
          if (typeof o.moved !== 'boolean') return null;
          return o.moved && typeof o.value === 'number' && Number.isFinite(o.value) && o.value !== (aim.value ?? null) ? { value: o.value, note: typeof o.note === 'string' ? o.note.trim().slice(0, 200) : '' } : { value: NaN, note: '' };
        },
      });
      return out && Number.isFinite(out.value) ? out : null;
    } catch (err) { console.error('[v4 entry] aim number check failed', (err as Error).message); return null; }
  }

  /** The after-entry hook never fails the write it follows. */
  private async afterEntry(e: Entry, s: V4Settings) {
    if (!this.deps.onEntry) return null;
    try { return await this.deps.onEntry(e, s, this); } catch (err) { console.error('[v4 entry] after-save failed', (err as Error).message); return null; }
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

  async startWork(a: { what?: string; session_id?: string; project?: string | null; area?: Area | null }): Promise<Reply> {
    // Continue paused work (rule timer.pause): by its id, or by the same words.
    const paused = (await this.store.getTimer()).paused ?? [];
    const again = a.session_id ? paused.find(p => p.id === a.session_id) : a.what ? paused.find(p => normWhat(p.what).toLowerCase() === normWhat(a.what!).toLowerCase()) : undefined;
    if (again) return this.continueWork(again);
    if (a.session_id) {
      const e = await this.store.getEntry(a.session_id);
      if (e) return refused(`"${e.what}" was finished and recorded already; start_work with new words starts new work.`, { code: 'not_paused' });
      const t = await this.store.getTimer();
      const runs = t.running.find(r => r.id === a.session_id);
      if (runs) return done(`"${runs.what}" is already running.`, { session: runs, running: t.running });
      return refused(`No paused session ${a.session_id}. get_brief lists what is paused.`, { code: 'not_paused' });
    }
    if (!a.what) return needsChanges([{ field: 'what', problem: 'Say what the work is, or pass session_id to continue paused work.', example: 'send the pilot offer to 3 companies' }]);
    const ctx = await this.context();
    const r = await this.gate.review(startSpec(this.rules, { tracking: ctx.settings.tracking }), { what: a.what!, project: a.project ?? null, area: a.area ?? null }, ctx);
    if (!r.ok) return r.reply;
    const nowIso = this.now().toISOString();
    const s = { id: randomUUID().slice(0, 12), what: r.fields.what, started_at: nowIso, project: r.fields.project, area: r.fields.area };
    const out = await this.store.startSession(s, nowIso);
    if (!out.started) return done(`"${out.session.what}" is already running since ${out.session.started_at}; nothing new was started.`, { session: out.session }, r.reviewed_by);
    await this.afterTimer();
    const timer = await this.store.getTimer();
    const others = timer.running.length - 1;
    return done(`Started: "${s.what}".${others ? ` ${others} other session${others === 1 ? '' : 's'} running too.` : ''} When it ends, stop_work with what changed.`, { session: s, running: timer.running }, r.reviewed_by);
  }

  private async continueWork(p: PausedSession): Promise<Reply> {
    const nowIso = this.now().toISOString();
    const s = await this.store.resumeSession(p.id, nowIso);
    if (!s) return refused(`"${p.what}" is no longer paused.`, { code: 'not_paused' });
    await this.afterTimer();
    const timer = await this.store.getTimer();
    const quiet = (await this.settings()).tracking !== 'time';
    const so = quiet ? '' : ` (${Math.round(p.ran_ms / 60_000)} min so far)`;
    return done(`Continued: "${s.what}"${so}. When it ends, stop_work with what changed.`, { session: s, continued: true, running: timer.running });
  }

  /** Rule timer.pause: the clock stops, the work stays open until it is continued or finished. */
  async pauseWork(a: { session_id?: string }): Promise<Reply> {
    const timer = await this.store.getTimer();
    let s: RunningSession | undefined = a.session_id ? timer.running.find(r => r.id === a.session_id) : undefined;
    if (a.session_id && !s) {
      if ((timer.paused ?? []).some(p => p.id === a.session_id)) return done('It is paused already.', { paused: timer.paused });
      return refused(`No running session ${a.session_id}.${timer.running.length ? ' get_brief lists what runs.' : ' Nothing runs now.'}`, { code: 'not_running' });
    }
    if (!s) {
      if (!timer.running.length) return refused('Nothing runs now, so there is nothing to pause.', { code: 'not_running' });
      if (timer.running.length > 1) return needsChanges([{ field: 'session_id', problem: `${timer.running.length} sessions run; say which one pauses.`, example: timer.running.map(r => `${r.id} ("${r.what}")`).join(', ') }]);
      s = timer.running[0];
    }
    const p = await this.store.pauseSession(s.id, this.now().toISOString());
    if (!p) return refused(`"${s.what}" no longer runs.`, { code: 'not_running' });
    await this.afterTimer();
    const quiet = (await this.settings()).tracking !== 'time';
    const so = quiet ? '' : ` after ${Math.round(p.ran_ms / 60_000)} min`;
    return done(`Paused "${p.what}"${so}. It waits, unfinished: start_work with session_id ${p.id} continues it; stop_work with what changed finishes it.`, { paused: p });
  }

  async stopWork(a: { session_id?: string; what: string; end_at?: string }): Promise<Reply> {
    const ctx = await this.context();
    const timer = await this.store.getTimer();
    const paused = timer.paused ?? [];
    let s: RunningSession | PausedSession | undefined = a.session_id ? timer.running.find(r => r.id === a.session_id) ?? paused.find(r => r.id === a.session_id) : undefined;
    if (a.session_id && !s) {
      // A retried stop: the entry already carries the session's id.
      const e = await this.store.getEntry(a.session_id);
      if (e) return done(`Already stopped and recorded: "${e.what}".`, { entry: view(e, ctx.settings.tracking !== 'time') });
      return refused(`No running session ${a.session_id}.${timer.running.length ? ' get_brief lists what runs.' : ' Nothing runs now.'}`, { code: 'not_running' });
    }
    if (!s) {
      // What runs first; with nothing running, the one paused piece of work (finishing it).
      const open = timer.running.length ? timer.running : paused;
      if (!open.length) return refused('Nothing runs now. To record work that had no timer, use add_entry.', { code: 'not_running', belongs: 'add_entry' });
      if (open.length > 1) return needsChanges([{ field: 'session_id', problem: `${open.length} sessions ${timer.running.length ? 'run' : 'are paused'}; say which one stops.`, example: open.map(r => `${r.id} ("${r.what}")`).join(', ') }]);
      s = open[0];
    }
    const isPaused = 'paused_at' in s && !!s.paused_at;
    const nowMs = this.now().getTime();
    let end = isPaused ? Date.parse((s as PausedSession).paused_at) : nowMs;
    if (a.end_at !== undefined && !isPaused) {
      const t = Date.parse(a.end_at);
      const from = Date.parse(s.resumed_at ?? s.started_at);
      if (!Number.isFinite(t) || t < from) return needsChanges([{ field: 'end_at', problem: `end_at is an ISO time after the session ${s.resumed_at ? 'was continued' : 'started'}, or left out for now.`, example: new Date(nowMs).toISOString() }]);
      end = Math.min(t, nowMs);
    }
    // Only the time the clock ran: a paused stretch is not work (rule timer.pause).
    const minutes = Math.round(ranMs(s, end) / 60_000);
    const nowIso = new Date(nowMs).toISOString();
    if (minutes < this.rules.settings.min_session_minutes) {
      // Rule entry.minutes: an accidental start, not a fact of work, so nothing is stored.
      await this.store.stopSession(s.id, null, nowIso);
      await this.afterTimer();
      return done(`Stopped "${s.what}" after under ${this.rules.settings.min_session_minutes} minutes: taken as an accidental start, nothing recorded.`, { stopped: s.id, recorded: false });
    }
    const draft: EntryDraft = { what: a.what, at: s.started_at, minutes, ended_at: new Date(end).toISOString(), project: s.project, area: s.area, source: 'timer' };
    const sameDay = await this.sameDayLookup(draft.at, ctx.timezone);
    const r = await this.gate.review(entrySpec(this.rules, { tool: 'stop_work', tracking: ctx.settings.tracking, sameDay, now: this.now() }), draft, ctx);
    if (!r.ok) {
      // Not saved: the session keeps running until a stop passes.
      return { ...r.reply, speak: `${r.reply.speak} The session ${isPaused ? 'stays paused' : 'keeps running'} until it is stopped with what changed.` } as Reply;
    }
    if (r.fields.minutes === null) r.fields.ended_at = null;
    const entry = this.entryFrom(s.id, r.fields, r.judged_by, r.judged_by === 'code' && !ctx.aim ? 'No aim set yet, so nothing counts toward it.' : r.rationale);
    const stopped = await this.store.stopSession(s.id, entry, nowIso);
    if (!stopped) return done(`"${s.what}" was already stopped.`, { stopped: s.id });
    await this.afterTimer();
    const [after, ticked, moved] = await Promise.all([this.afterEntry(entry, ctx.settings), this.tickRoutinesFrom(entry), this.numberFrom(entry, ctx.aim)]);
    const w = await this.weekLine(ctx.settings, ctx.today);
    const quiet = ctx.settings.tracking !== 'time';
    const len = quiet || entry.minutes === null ? '' : ` (${entry.minutes} min)`;
    return saved(`Stopped and recorded${len}: "${entry.what}", ${judgedWords(entry)}. ${weekSentence(w)}${tickedWords(ticked)}${numberWords(moved, ctx.aim?.metric)}${after ? ` ${after.speak}` : ''}`, r.changes, { entry: view(entry, quiet), week: w, ...(ticked.length ? { routines_ticked: ticked.map(t => t.id) } : {}), ...(moved ? { progress_suggestion: { target: 'aim', value: moved.value, date: entry.date, note: moved.note } } : {}), ...(after?.data ?? {}), ...(quiet ? { quiet_numbers: true } : {}) }, r.reviewed_by);
  }

  // ---------- the week's shape ----------

  async describeWeek(a: { blocks?: (ShapeBlock & { days: Weekday[] })[]; days_off?: Weekday[] }): Promise<Reply> {
    if (a.blocks === undefined && a.days_off === undefined) return needsChanges([{ field: 'blocks', problem: 'Say what the usual week holds: blocks, days_off, or both.', example: '{"days_off": ["sat", "sun"]}' }]);
    const ctx = await this.context();
    const cur = await this.store.getWeekShape();
    let blocks = cur?.blocks ?? [], changes: Change[] = [], reviewed_by;
    if (a.blocks !== undefined) {
      const r = await this.gate.review(shapeSpec(this.rules, { tool: 'describe_week' }), { blocks: a.blocks, weekly: true } as ShapeDraft, ctx);
      if (!r.ok) return r.reply;
      blocks = r.fields.blocks.map(b => ({ ...b, days: b.days! }));
      changes = r.changes;
      reviewed_by = r.reviewed_by;
    }
    const days_off = a.days_off !== undefined ? WEEKDAYS.filter(d => a.days_off!.includes(d)) : cur?.days_off ?? [];
    await this.store.saveWeekShape({ blocks, days_off, updated_at: this.now().toISOString() });
    const off = days_off.length ? ` Days off: ${days_off.join(', ')} (no morning push).` : '';
    return saved(`Saved the usual week: ${countKinds(blocks)}.${off}`, changes, { week: blocks, days_off }, reviewed_by);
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
    const fw = await this.freeWeekInfo();
    return done(`Timezone ${s.timezone}, tracking ${s.tracking}, weekly target ${s.weekly_target} days.${publicWords(s)}${freeWeekWords(fw.access, fw.free_week)}`, { settings: settingsView(s), ...fw });
  }

  async setSettings(a: SettingsDraft): Promise<Reply> {
    const ctx = await this.context();
    const r = await this.gate.review(settingsSpec(this.rules), a, ctx);
    if (!r.ok) return r.reply;
    const nowIso = this.now().toISOString();
    const next: V4Settings = { ...ctx.settings, ...Object.fromEntries(Object.entries(r.fields).filter(([, v]) => v !== undefined)), updated_at: nowIso };
    // The onboarding's answers merge field by field: the app saves each as it is answered.
    if (r.fields.onboarding) next.onboarding = mergeOnboarding(ctx.settings.onboarding, r.fields.onboarding, nowIso);
    await this.store.saveSettings(next);
    await this.deps.onSettings?.(next, this).catch(e => console.error('[set_settings] after-save failed', (e as Error).message));
    return saved(`Saved: timezone ${next.timezone}, tracking ${next.tracking}, weekly target ${next.weekly_target} days.${publicWords(next)}`, r.changes, { settings: settingsView(next) }, r.reviewed_by);
  }

  // ---------- the aim and the path (step 2) ----------

  /** Draft and save in one tool: the rubric's next question until the aim is good, then saved. */
  async setAim(a: AimDraft & { moves_from?: string | null }): Promise<Reply> {
    const ctx = await this.context();
    const { moves_from, ...draft } = a;
    if (moves_from !== undefined && moves_from !== null) {
      if (!isValidDate(moves_from)) return needsChanges([{ field: 'moves_from', problem: 'moves_from is YYYY-MM-DD.', example: addDays(ctx.today, 7) }]);
      if (ctx.aim && moves_from > ctx.aim.deadline) return needsChanges([{ field: 'moves_from', problem: `moves_from is before the deadline (${ctx.aim.deadline}).`, example: addDays(ctx.today, 7) }]);
    }
    // Only the start date: no new draft of the aim to review.
    if (moves_from !== undefined && Object.values(draft).every(v => v === undefined)) {
      if (!ctx.aim) return needsChanges([{ field: 'title', problem: 'No aim yet: set the aim first, then when its number starts moving.', example: '{"title": "15 paying customers for AimYear Pro"}' }]);
      if (ctx.aim.kind !== 'count') return needsChanges([{ field: 'moves_from', problem: 'Only a count aim has a number that starts moving.', example: '{"moves_from": null}' }]);
      const { moves_from: _old, ...rest } = ctx.aim;
      const aim: V4Aim = { ...rest, ...(moves_from ? { moves_from } : {}), updated_at: this.now().toISOString() };
      await this.store.saveAim(aim);
      return saved(moves_from ? `Saved: the number is expected to start moving on ${moves_from}. Until then AimYear does not call you behind on the number; from then the pace line runs to ${aim.target} by ${aim.deadline}.` : 'Cleared: the pace line runs from the day the aim was set.', [], { aim, pace: aimPace(aim, ctx.today) });
    }
    a = draft;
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
      ...(f.kind === 'count' && (moves_from ?? (sameNumber ? old?.moves_from : undefined)) ? { moves_from: (moves_from ?? old?.moves_from)! } : {}),
      set_at: old?.set_at ?? nowIso, updated_at: nowIso,
    };
    await this.store.saveAim(aim);
    // The free first week runs 7 days from the day the aim was first saved, whoever saved it, and
    // is stored once (src/v4/free-week.ts): an aim from before 0.18.0 keeps its own first date.
    let freeWeek: FreeWeekStart | null = null;
    const fw = await this.store.startFreeWeek(freeWeekStart(new Date(aim.set_at!), ctx.settings.timezone)).catch(e => { console.error('[free_week] start failed', (e as Error).message); return null; });
    if (fw?.started) freeWeek = fw.week;
    const unjudged = r.judged_by === 'none' ? ' AimYear could not check it with a model right now; the code checks passed.' : '';
    const next = (await this.store.getPath()).stages.length ? '' : ' Next: the path, the stages toward it (set_path), the first one achievable.';
    return saved(`${old ? 'Aim updated' : 'Aim saved'}: ${aimSentence(aim, ctx.today, ctx.settings.tracking !== 'time')}${unjudged}${next}`, r.changes, { aim, pace: aimPace(aim, ctx.today), ...(freeWeek ? { free_week: freeWeekView(freeWeek, this.now()) } : {}) }, r.reviewed_by);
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

  async editStep(a: { id: string; title?: string; status?: Status; done_note?: string; stop_reason?: string; replaced_by?: string; ended_on?: string }): Promise<Reply> {
    const ctx = await this.context();
    const bad = this.endedOnProblem(a.ended_on, a.status, ctx.today);
    if (bad) return bad;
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
    const endIso = a.ended_on ? atLocal(a.ended_on, '12:00', ctx.timezone).toISOString() : nowIso;
    const stage = path.stages.find(s => s.id === step.stage)!;
    if (f.title !== undefined && f.title !== step.title) { step.title = f.title; step.hard = f.title_hard ?? null; }
    let recorded: Entry | null = null, replacement: Step | null = null, proposal: unknown = undefined;
    if (f.status === 'done') {
      Object.assign(step, { status: 'done', done_note: f.done_note, ended_at: endIso });
      recorded = await this.recordFinished(step, stage, f.done_note!, a.ended_on ?? ctx.today, ctx.timezone);
    } else if (f.status === 'stopped') {
      Object.assign(step, { status: 'stopped', stop_reason: f.stop_reason, ended_at: endIso });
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

  async editStage(a: { id: string; title?: string; status?: Status; done_note?: string; stop_reason?: string; metric?: string; target?: number; due?: string | null; ended_on?: string }): Promise<Reply> {
    const ctx = await this.context();
    const bad = this.endedOnProblem(a.ended_on, a.status, ctx.today);
    if (bad) return bad;
    const path = await this.store.getPath();
    const stage = path.stages.find(s => s.id === a.id);
    if (!stage) return refused(`No stage ${a.id}. get_path shows the ids.`, { code: 'not_found' });
    if (!isOpen(stage.status)) return refused(`"${stage.title}" is ${stage.status}: done and stopped stages stay as history. Add a new stage with set_path.`, { code: 'history' });
    if ([a.title, a.status, a.metric, a.target, a.due].every(x => x === undefined)) return needsChanges([{ field: 'status', problem: 'Say what changes: title, metric, target, due, or a status (done with done_note, stopped with stop_reason).', example: '{"status": "stopped", "stop_reason": "..."}' }]);
    const r = await this.gate.review(itemEditSpec(this.rules, { tool: 'edit_stage', aimDeadline: ctx.aim?.deadline ?? null }), { what: 'stage', current: { title: stage.title, status: stage.status }, title: a.title, status: a.status, done_note: a.done_note, stop_reason: a.stop_reason, metric: a.metric, target: a.target, due: a.due } as ItemEdit, ctx);
    if (!r.ok) return r.reply;
    const f = r.fields;
    const nowIso = this.now().toISOString();
    const endIso = a.ended_on ? atLocal(a.ended_on, '12:00', ctx.timezone).toISOString() : nowIso;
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
        Object.assign(st, { status: 'stopped', stop_reason: f.status === 'done' ? `the stage was done without it: ${f.done_note}` : `the stage stopped: ${f.stop_reason}`, ended_at: endIso });
        closed.push(st.title);
      }
      if (f.status === 'done') {
        Object.assign(stage, { status: 'done', done_note: f.done_note, ended_at: endIso });
        recorded = await this.recordFinished(null, stage, f.done_note!, a.ended_on ?? ctx.today, ctx.timezone);
      } else {
        Object.assign(stage, { status: 'stopped', stop_reason: f.stop_reason, ended_at: endIso });
        proposal = await this.proposeReplacement('stage', stage.title, f.stop_reason!, stage, path, ctx);
      }
    } else if (f.status) stage.status = f.status;
    path.updated_at = nowIso;
    const before = await this.store.getPath();
    await this.store.savePath(path);
    const fresh = f.status === 'done' || f.status === 'stopped' ? nowFitText(await this.store.listVault(), before, path) : '';
    const nextStage = currentStages(path).find(s => s.track === stage.track) ?? null;
    const words = f.status === 'done' ? `Stage done: "${stage.title}". What came back: ${stage.done_note}`
      : f.status === 'stopped' ? `Stage stopped: "${stage.title}" (${stage.stop_reason}).${replacementWords(proposal)}`
        : `Saved stage "${stage.title}".`;
    return saved(`${words}${closed.length ? ` ${closed.length} open step${closed.length === 1 ? '' : 's'} ended with it.` : ''}${f.status && nextStage ? ` Current stage now: "${nextStage.title}".` : ''}${fresh}`, r.changes,
      { stage, closed_steps: closed, ...(recorded ? { entry: view(recorded, ctx.settings.tracking !== 'time') } : {}), ...(proposal !== undefined ? { proposal } : {}), current_stage: nextStage ? { id: nextStage.id, title: nextStage.title } : null }, r.reviewed_by);
  }

  /** Rule step.done_note: a finished step or stage is a move toward the aim, unless an entry already records it. */
  private async recordFinished(step: Step | null, stage: Stage, note: string, on: string, tz: string): Promise<Entry | null> {
    // An entry that already covers it (the step's entry in the week up to that day, or for a
    // stage the same words that day) means nothing new is recorded.
    const recent = await this.store.listEntries(addDays(on, -6), on);
    if (step && recent.some(e => e.step === step.id)) return null;
    const what = `${step ? step.title : `Stage "${stage.title}" done`}: ${note}`.slice(0, this.rules.settings.max_entry_chars);
    if (!step && recent.some(e => e.date === on && e.what === what)) return null;
    const nowIso = this.now().toISOString();
    const today = localDate(this.now(), tz);
    const at = on === today ? nowIso : atLocal(on, '12:00', tz).toISOString();
    const e: Entry = {
      id: randomUUID().slice(0, 12), what, at, date: on, minutes: null, ended_at: null,
      toward_aim: true, hard: step?.hard ?? null, step: step?.id ?? null, project: null, area: null,
      judged_by: 'code', rationale: step ? 'A finished step of the path.' : 'A finished stage of the path.', source: 'added', created_at: nowIso, updated_at: nowIso,
    };
    await this.store.saveEntry(e);
    return e;
  }

  /** ended_on: a past date for a step or stage that ended earlier (carrying history over), only with done or stopped. */
  private endedOnProblem(on: string | undefined, status: Status | undefined, today: string): Reply | null {
    if (on === undefined) return null;
    if (status !== 'done' && status !== 'stopped') return needsChanges([{ field: 'ended_on', problem: 'ended_on goes with status done or stopped.', example: `{"status": "done", "done_note": "...", "ended_on": "${addDays(today, -3)}"}` }]);
    if (!isValidDate(on) || on > today) return needsChanges([{ field: 'ended_on', problem: 'ended_on is a YYYY-MM-DD date, today or earlier.', example: addDays(today, -3) }]);
    return null;
  }

  /** What replaces a stopped step or stage: a Pro reasoned answer, or the question to ask. */
  private async proposeReplacement(what: 'step' | 'stage', title: string, reason: string, stage: Stage, path: Path, ctx: GateContext): Promise<ReasonedResult<{ proposal: string; why: string } | null>> {
    return reasoned(this.mayReason, this.store.uid, 'replace_stopped_step', () => this.gate.reason({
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
    const before = await this.store.getPath();
    await this.store.savePath(path);
    const fresh = finished ? nowFitText(await this.store.listVault(), before, path) : '';
    const nextStage = finished ? currentStages(path).find(s => s.track === stage.track) : null;
    return done(`Recorded ${f.value} ${stage.metric} for "${stage.title}" on ${f.date}.${finished ? ` Target ${stage.target} reached: the stage is done.${nextStage ? ` Current stage now: "${nextStage.title}".` : ''}${fresh}` : ` Target ${stage.target}.`}`, { progress: p, stage: { id: stage.id, title: stage.title, value: stage.value, target: stage.target, status: stage.status } }, r.reviewed_by);
  }

  // ---------- the aim vault (step 3) ----------

  /**
   * Keep what the person gives (rule vault.on_topic: nothing is refused for being off the aim).
   * Placement: the caller's (free) or AimYear's (Pro), only where a stage needs it; otherwise
   * it is saved for later. An item off the aim is saved for later and never placed.
   */
  async remember(a: { text: string; kind?: VaultKind; name?: string; people?: string[]; stage?: string; track?: string; fit?: string; source?: VaultItem['source']; id?: string }): Promise<Reply> {
    if (a.id !== undefined && !/^[A-Za-z0-9_.:-]{6,64}$/.test(a.id)) return needsChanges([{ field: 'id', problem: 'id is 6 to 64 letters, digits, - _ . or :', example: 'idea-2026-12-07-1' }]);
    if (a.id) { const seen = await this.store.getVaultItem(a.id); if (seen) return done(`Already saved: ${quote(seen.text)}.`, { item: itemViews([seen], await this.store.getPath())[0] }); }
    const ctx = await this.context();
    const path = await this.store.getPath();
    const draft = { text: a.text, kind: a.kind, name: a.name ?? null, people: a.people ?? [], stage: a.stage ?? null, track: a.track ?? null, fit: a.fit };
    const r = await this.gate.review(memorySpec(this.rules, { tool: 'remember', path, askKind: !a.kind }), draft, ctx);
    let f: MemoryDraft, changes: Change[] = [], judged_by: VaultItem['judged_by'], reviewed_by: ReviewedBy | undefined;
    if (r.ok) ({ fields: f, changes, judged_by, reviewed_by } = r);
    else if (r.reply.result === 'refused' && r.reply.belongs) {
      // A reviewer that still redirects an item off the aim: it is kept anyway, for later.
      f = { ...draft, text: a.text.replace(/\s+/g, ' ').trim(), kind: a.kind ?? 'note', stage: null, track: null, aside: true };
      judged_by = (r.reply.reviewed_by?.level ?? 'none') as VaultItem['judged_by'];
      reviewed_by = r.reply.reviewed_by;
    } else return r.reply;
    const nowIso = this.now().toISOString();
    const item: VaultItem = {
      id: a.id ?? randomUUID().slice(0, 12), kind: f.kind!, text: f.text, name: f.name ?? null, source: a.source ?? 'agent',
      stage: f.stage ?? null, track: f.track ?? null, fit: f.fit ?? '', placed_by: f.stage || f.track ? 'agent' : null,
      people: f.people ?? [], status: f.kind === 'idea' ? 'waiting' : null, step: null, judged_by, created_at: nowIso, updated_at: nowIso,
    };
    if (f.aside) Object.assign(item, { stage: null, track: null, fit: 'Kept for later: it is not about the aim.', placed_by: 'ai' });
    if (item.placed_by === 'agent' && !item.fit) {
      const st = path.stages.find(x => x.id === item.stage);
      item.fit = st ? `Comes up in "${st.title}".` : `For the track ${path.tracks.find(t => t.id === item.track)?.title ?? ''}.`;
    }
    await this.store.saveVaultItem(item);
    let placing: ReasonedResult<number> | null = null;
    if (!item.placed_by && path.stages.some(s => isOpen(s.status))) placing = await this.placeItems([item], path, ctx);
    const v = itemViews([item], path)[0];
    const what = item.kind === 'idea' ? 'an idea' : `a ${item.kind}`;
    const where = f.aside ? 'Kept for later: it is not about the aim, so AimYear will not bring it up.'
      : placing && !placing.available ? 'Not linked to a stage: link it with edit_memory (stage, fit), or AimYear links it with Pro.'
        : linkWords(v);
    return saved(`Saved ${what}: ${quote(item.text)}. ${where}`.replace(/\s+/g, ' ').trim(), changes,
      { item: v, ...(placing && !placing.available ? { placement: placing } : {}) }, reviewed_by);
  }

  /**
   * AimYear places items on the path (rule vault.placement): a Pro reasoned answer. Only open
   * stages that exist are kept; a failing model leaves the item unplaced, to be placed later.
   */
  private async placeItems(items: VaultItem[], path: Path, ctx: GateContext): Promise<ReasonedResult<number>> {
    return reasoned(this.mayReason, this.store.uid, 'place_idea', async () => {
      const current = currentStageIds(path);
      const out = await this.gate.reason({
        uid: this.store.uid, tool: 'remember', what: 'place', tier: 'haiku', style: ctx.style,
        task: `Decide for each vault item whether to link it to a stage of the path (rule vault.placement). Link it to the ONE open stage where acting on it would clearly help, not necessarily the current one. When no open stage needs it yet, answer stage null: it is saved for later. "fit" is one short line in the language of the item: for a linked item, when it comes back and why, starting with the stage ('Comes up in "First five": a referral offer can bring the first buyers.'); for null, why it waits ('For later: no stage needs a launch banner yet.'). Answer with every id given, and stage ids exactly as given.`,
        input: {
          aim: ctx.aim ? { title: ctx.aim.title, metric: ctx.aim.metric ?? null, why: ctx.aim.why ?? null } : null,
          tracks: path.tracks.map(t => ({ title: t.title, reach: t.reach })),
          stages: path.stages.filter(s => isOpen(s.status)).map(s => ({ id: s.id, title: s.title, track: path.tracks.find(t => t.id === s.track)?.title ?? null, due: s.due, current: current.has(s.id), steps: path.steps.filter(x => x.stage === s.id && isOpen(x.status)).slice(0, 8).map(x => x.title) })),
          items: items.map(i => ({ id: i.id, kind: i.kind, text: i.text.slice(0, 1500) })),
        },
        schema: { type: 'object', additionalProperties: false, required: ['placements'], properties: { placements: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'stage', 'fit'], properties: { id: { type: 'string' }, stage: { type: ['string', 'null'] }, fit: { type: 'string' } } } } } },
        parse: j => { const p = (j as { placements?: unknown })?.placements; return Array.isArray(p) ? p as { id: string; stage: string | null; fit: string }[] : null; },
      });
      let placed = 0;
      const nowIso = this.now().toISOString();
      for (const i of items) {
        const p = out?.find(x => x?.id === i.id);
        if (!p) continue;
        const st = p.stage ? path.stages.find(x => x.id === p.stage && isOpen(x.status)) : null;
        const fit = String(p.fit ?? '').replace(/\s+/g, ' ').trim().slice(0, 240);
        if ((p.stage && !st) || (!st && !fit)) continue;
        Object.assign(i, { stage: st?.id ?? null, track: st?.track ?? null, fit, placed_by: 'ai', updated_at: nowIso });
        await this.store.saveVaultItem(i);
        if (st) placed++;
      }
      return placed;
    });
  }

  /** Search the vault by words, kind, stage or person. Items whose stage closed are placed again first (Pro). */
  async recall(a: { query?: string; kind?: VaultKind; stage?: string; person?: string; include?: 'open' | 'all' }): Promise<Reply> {
    const path = await this.store.getPath();
    let items = await this.store.listVault();
    const loose = items.filter(v => needsPlacing(v, path) && (v.placed_by === null || (v.placed_by === 'ai' && v.stage !== null))).sort((x, y) => x.created_at.localeCompare(y.created_at)).slice(0, 8);
    if (loose.length && path.stages.some(s => isOpen(s.status))) {
      const r = await this.placeItems(loose, path, await this.context());
      if (r.available && r.value) items = await this.store.listVault();
    }
    let views = itemViews(items, path);
    const total = views.length;
    if (a.include !== 'all') views = views.filter(v => v.state !== 'done' && v.state !== 'let_go');
    if (a.kind) views = views.filter(v => v.kind === a.kind);
    if (a.stage) views = views.filter(v => v.stage?.id === a.stage);
    const byId = new Map(items.map(i => [i.id, i]));
    if (a.person) views = views.filter(v => aboutPerson(byId.get(v.id)!, a.person!));
    if (a.query?.trim()) views = views.filter(v => matches(byId.get(v.id)!, a.query!));
    const shown = views.slice(0, 50);
    const fits = views.filter(v => v.state === 'fits_now');
    const filtered = !!(a.query || a.kind || a.stage || a.person);
    const speak = !total ? 'The vault is empty. When an idea, a person, a decision or a note about the aim comes up, remember it.'
      : !views.length ? `Nothing in the vault matches${a.query ? ` "${a.query}"` : ''}${a.person ? ` about ${a.person}` : ''}.`
        : `${views.length} item${views.length === 1 ? '' : 's'}${filtered ? ' found' : ' in the vault'}${fits.length ? `; fit${fits.length === 1 ? 's' : ''} the current stage now: ${fits.slice(0, 3).map(v => quote(v.text, 60)).join('; ')}` : ''}.${views.length > shown.length ? ` Showing the first ${shown.length}.` : ''}`;
    return done(speak, { items: shown, count: views.length });
  }

  async editMemory(a: { id: string; text?: string; kind?: VaultKind; name?: string | null; people?: string[]; stage?: string | null; track?: string | null; fit?: string; status?: IdeaStatus; step?: string | null }): Promise<Reply> {
    const item = await this.store.getVaultItem(a.id);
    if (!item) return refused(`No item ${a.id} in the vault. recall shows the ids.`, { code: 'not_found' });
    const path = await this.store.getPath();
    const ctx = await this.context();
    const said: string[] = [];
    let reviewed_by;
    const changes: Change[] = [];
    if (a.status !== undefined || a.step !== undefined) {
      if ((a.kind ?? item.kind) !== 'idea') return needsChanges([{ field: 'status', problem: 'status and step are for ideas only.', example: '{"kind": "idea"}' }]);
      if (a.step) {
        const st = path.steps.find(s => s.id === a.step);
        if (!st) return needsChanges([{ field: 'step', problem: `No step ${a.step}; step ids come from get_path.`, example: '' }]);
        item.step = st.id;
        if (!a.status) item.status = 'taken';
      } else if (a.step === null) item.step = null;
      if (a.status) item.status = a.status;
      this.rules.rule('vault.idea_status');
      said.push({ waiting: 'Back in the vault.', taken: 'Taken into the path.', done: 'Marked as made real.', let_go: 'Let go: it stays as history, out of the way.' }[item.status!]);
    }
    const textChanged = a.text !== undefined && a.text.trim() !== item.text;
    const placing = a.stage !== undefined || a.track !== undefined;
    if (textChanged || placing || a.kind !== undefined || a.name !== undefined || a.people !== undefined) {
      const r = await this.gate.review(memorySpec(this.rules, { tool: 'edit_memory', path, askKind: false }), {
        text: a.text ?? item.text, kind: a.kind ?? item.kind, name: a.name !== undefined ? a.name : item.name, people: a.people ?? item.people,
        stage: placing ? a.stage ?? null : null, track: placing ? a.track ?? null : null, fit: a.fit,
      }, textChanged ? ctx : { ...ctx, aim: null });
      if (!r.ok) return r.reply;
      const f = r.fields;
      Object.assign(item, { text: f.text, kind: f.kind, name: f.name ?? null, people: f.people ?? [] });
      if (item.kind === 'idea' && item.status === null) item.status = 'waiting';
      if (item.kind !== 'idea') Object.assign(item, { status: null, step: null });
      if (placing) {
        if (!f.stage && !f.track) Object.assign(item, { stage: null, track: null, fit: f.fit || 'Saved for later.', placed_by: 'agent' });
        else {
          const st = f.stage ? path.stages.find(x => x.id === f.stage) : null;
          Object.assign(item, { stage: f.stage ?? null, track: f.track ?? null, fit: f.fit || (st ? `Comes up in "${st.title}".` : ''), placed_by: 'agent' });
        }
      }
      if (textChanged) item.judged_by = r.judged_by;
      reviewed_by = r.reviewed_by;
      changes.push(...r.changes);
      said.push(textChanged ? 'Updated the words.' : placing ? (item.stage || item.track ? 'Linked.' : 'Unlinked: saved for later.') : 'Updated.');
    } else if (a.fit !== undefined) { item.fit = normWhat(a.fit).slice(0, 240); said.push('Updated why it fits.'); }
    if (!said.length) return needsChanges([{ field: 'text', problem: 'Say what changes: text, kind, name, people, stage/track with fit, or (ideas) status and step.', example: '{"status": "let_go"}' }]);
    item.updated_at = this.now().toISOString();
    await this.store.saveVaultItem(item);
    // New words from someone who did not place it: AimYear places it again (Pro).
    if (textChanged && !placing && item.placed_by !== 'agent' && (item.kind !== 'idea' || item.status === 'waiting')) await this.placeItems([item], path, ctx);
    const v = itemViews([item], path)[0];
    return saved(`Saved. ${said.join(' ')} ${quote(item.text)}.${v.state === 'fits_now' || v.state === 'waiting' ? ` ${linkWords(v)}` : ''}`, changes, { item: v }, reviewed_by);
  }

  async forget(id: string): Promise<Reply> {
    const item = await this.store.getVaultItem(id);
    if (!item) return refused(`No item ${id} in the vault. recall shows the ids.`, { code: 'not_found' });
    await this.store.deleteVaultItem(id);
    return done(`Forgotten: ${quote(item.text)}.${item.kind === 'idea' ? ' (To keep an idea as history instead, edit_memory status let_go.)' : ''}`, { forgotten: id });
  }

  // ---------- the verdict and the review (step 4) ----------

  /** The local date the aim started: when it was set, else today. */
  private aimStart(aim: V4Aim, tz: string, today: string) {
    return aim.set_at ? localDate(new Date(aim.set_at), tz) : today;
  }

  /**
   * The verdict (Pro): the label from facts in code (src/v4/review.ts), the words and the pick
   * from the strongest model, checked against the candidates. Once a day: get_brief reuses the
   * day's stored verdict; get_review (fresh) makes a new one.
   */
  private async verdict(s: V4Settings, today: string, fresh: boolean, whole?: Facts, first?: FirstWeek, allow: ProCheck = this.mayReason): Promise<ReasonedResult<Verdict | null>> {
    return reasoned(allow, this.store.uid, 'verdict', async () => {
      const aim = await this.store.getAim();
      if (!aim) return null;
      const weeks = this.rules.settings.not_working_weeks;
      const [path, entries, progress, vault, style] = await Promise.all([
        this.store.getPath(), this.store.listEntries(addDays(weekStart(today), -7 * (weeks + 1)), today), this.store.listProgress(), this.store.listVault(),
        resolveStyle(s.style, this.deps.styles ?? null, this.rules, !!this.deps.stylesEnabled),
      ]);
      // The day's verdict is reused only while what it was judged on is unchanged: the aim, the
      // path, the entries, the progress and the vault. A change in any of them writes a new one.
      const basis = verdictBasis(aim, path, entries, progress, vault, s.weekly_target);
      if (!fresh) { const cached = await this.store.getReview(today); if (cached && cached.basis === basis) return cached; }
      const aimStart = this.aimStart(aim, s.timezone, today);
      const j = judge({ today, tz: s.timezone, aim, aimStart, path, entries, progress, vault, weeklyTarget: s.weekly_target, settings: this.rules.settings });
      // The whole record (get_review period all, rule verdict.record): a new aim with entries
      // behind it is not "too early"; the ideas are there to say what to try instead.
      const record = whole?.record?.length ? whole : null;
      if (record && j.reasons.includes('too_early') && record.record!.some(e => e.before_aim)) j.reasons = ['past_record'];
      // The first week (rule verdict.first_week): the week is the record, judged against the "before".
      // A first week under the weekly target is behind, said as it was, once its 7 days are there
      // (day 7 or later); before that the label stands.
      if (first && first.day >= 7 && j.label === 'on_track' && first.days_toward_aim.week < s.weekly_target) { j.label = 'behind'; j.reasons = ['first_week_short']; }
      else if (first && j.reasons.includes('too_early')) j.reasons = ['first_week'];
      if (record && !j.ideas.length) j.ideas = vault.filter(v => v.kind === 'idea' && v.status === 'waiting').slice(0, 8).map(v => ({ id: v.id, text: v.text, fit: v.fit }));
      const facts = periodFacts({ period: 'week', date: today, today, tz: s.timezone, aim, path, entries, progress, weeklyTarget: s.weekly_target, minSession: this.rules.settings.min_session_minutes, quiet: true, aimStart });
      const ruleId = `verdict.${j.label}`;
      const out = await this.gate.reason({
        uid: this.store.uid, tool: 'get_review', what: 'verdict', tier: 'opus', style,
        task: `Write the verdict for today. The label is decided already, by rule ${ruleId}: "${j.label}" (reasons: ${j.reasons.join(', ')}). Do not change it. "words": two or three plain sentences to the person: the label in words, the facts behind it, and what to push first (rule verdict.push_first). Never praise hours; speak in days, entries, steps and the number. "steps" holds every open step of each track: current: true for the track's current stage, false for a later stage. Never say a step is the only open one when others are listed. "step_id": for on_track and behind, the id of one step from "steps" (for behind, the one that would move the number most); prefer a hard step of a current stage; when no current stage has a hard open step, you may push a hard step from a later stage and say it is moved forward. For not_working, a step only if no idea fits. ${record ? `This is the honest second opinion over the whole record behind the aim (rule verdict.record): "whole_record.entries" is every entry toward the aim since ${record.from}, before_aim: true for those from before the aim was set; an entry's words may say what came back. Weigh what was tried and what came back: say plainly what worked, what did not, and what to try instead (an idea from "ideas" by idea_id, or another way to the same stage, said in "words"). Never say the aim is too new or that there is not enough record: there is a record, judge it. "words": three or four plain sentences. ` : ''}${first ? `This is day ${first.day} of the person's first week with AimYear (rule verdict.first_week): "first_week" sets the 7 days from ${first.from} against their own "before" answers. "words": three or four plain sentences that name the difference in numbers (days toward the aim against days last week, entries on the hard part against when they last did it, what came back, control before and after when both are given), or say plainly that there is none. A bad week is said as it was. No cheerleading, no praise for trying, no softening; never a difference the numbers do not show. Then what to push first. ` : ''}"stale_stages" are current stages that look done or stale (overdue, preparation only, or no open step): say so plainly and suggest stopping it with a reason, or reordering, or naming its next step. "idea_id": for not_working, one idea from "ideas" that tries another way, or null. "question": for not_working with no fitting idea, the one question to ask the person; else "". "why": one short line on why that first.`,
        input: { label: j.label, reasons: j.reasons, track: j.track, aim: { title: aim.title, kind: aim.kind, metric: aim.metric ?? null, value: aim.value ?? aim.baseline ?? null, target: aim.target ?? null, deadline: aim.deadline }, this_week: facts, ...(record ? { whole_record: { from: record.from, entries_toward_aim: record.entries_toward_aim, days_toward_aim: record.days_toward_aim, weeks: record.weeks.length, hard_share: record.hard_share, entries: record.record, steps_done: record.steps_done, steps_stopped: record.steps_stopped, progress: record.progress } } : {}), ...(first ? { first_week: first } : {}), steps: j.steps, stale_stages: j.stale, ideas: j.ideas, stopped_recently: facts.steps_stopped },
        schema: { type: 'object', additionalProperties: false, required: ['words', 'step_id', 'idea_id', 'question', 'why'], properties: { words: { type: 'string' }, step_id: { type: ['string', 'null'] }, idea_id: { type: ['string', 'null'] }, question: { type: 'string' }, why: { type: 'string' } } },
        parse: x => {
          const o = x as Record<string, unknown>;
          return o && typeof o.words === 'string' && typeof o.why === 'string' ? { words: o.words.trim().slice(0, 800), step_id: typeof o.step_id === 'string' ? o.step_id : null, idea_id: typeof o.idea_id === 'string' ? o.idea_id : null, question: typeof o.question === 'string' ? o.question.trim().slice(0, 300) : '', why: o.why.trim().slice(0, 300) } : null;
        },
      });
      // Only candidates count: a step or an idea the model made up is dropped.
      const step = out?.step_id ? j.steps.find(x => x.id === out.step_id) ?? null : null;
      const idea = out?.idea_id && (j.label === 'not_working' || record) ? j.ideas.find(x => x.id === out.idea_id) ?? null : null;
      const pickStep = step ?? (j.label === 'not_working' && (idea || out?.question) ? null : j.fallback_step);
      const pickIdea = j.label === 'not_working' ? idea ?? (out ? null : j.ideas[0] ?? null) : idea;
      const question = j.label === 'not_working' && !pickIdea ? (out?.question || `${j.track?.title ? `"${j.track.title}"` : 'This way'} has had ${j.track!.weeks} weeks of effort and the number has not moved. What else could reach the aim?`) : null;
      const v: Verdict = {
        // The first week's verdict is kept on its own, so the day's verdict in get_brief stays the day's.
        id: first ? 'first-week' : today, date: today, label: j.label, reasons: j.reasons,
        words: out?.words || (first
          ? `${firstWeekSentence(first)}${j.label === 'on_track' ? (pickStep ? ` First: "${pickStep.title}".` : '') : ` ${codeWords(j.label, j.reasons, j.track, pickStep?.title ?? null, j.stale, record)}`}`
          : codeWords(j.label, j.reasons, j.track, pickStep?.title ?? null, j.stale, record)),
        push_first: { step: pickStep ? { id: pickStep.id, title: pickStep.title, stage: pickStep.stage, later: !pickStep.current } : null, idea: pickIdea ? { id: pickIdea.id, text: pickIdea.text } : null, question, why: out?.why || (pickStep ? (!pickStep.current ? `No current stage has a hard step left; this hard step of "${pickStep.stage}" moves forward.` : pickStep.hard ? 'It is the hard part of the current stage.' : 'It is the next step of the current stage.') : '') },
        track: j.track, stale: j.stale, judged_by: out ? 'opus' : 'code', at: this.now().toISOString(), rules_version: this.rules.version, basis,
      };
      await this.store.saveReview(v);
      return v;
    });
  }

  /**
   * Day 7 (get_review period first_week, rule verdict.first_week): the 7 days from day 1 of the
   * free week (the day the aim was first saved) next to the onboarding's "before", then the
   * verdict (Pro, the free week included; after the week, once without Pro).
   */
  private async firstWeekReview(s: V4Settings, today: string): Promise<Reply> {
    const aim = await this.store.getAim();
    if (!aim) return refused('No aim yet, so there is no first week to look at. set_aim first.', { code: 'no_aim' });
    const fw = await this.freeWeek();
    const aimStart = this.aimStart(aim, s.timezone, today);
    const start = fw?.start_date ?? aimStart;
    const { from, to } = firstWeekRange(start);
    const [path, entries, progress, vault] = await Promise.all([
      this.store.getPath(), this.store.listEntries(addDays(weekStart(from), -1), to), this.store.listProgress(), this.store.listVault(),
    ]);
    const quiet = s.tracking !== 'time';
    const facts = periodFacts({ period: 'first_week', date: from, today, tz: s.timezone, aim, path, entries, progress, weeklyTarget: s.weekly_target, minSession: this.rules.settings.min_session_minutes, quiet, aimStart, allFrom: from });
    const first = firstWeekOf({ facts, today, onboarding: s.onboarding, path, vault, quiet });
    // After the week, without Pro: the first-week verdict is not lost (docs/app-first-run.md, "The
    // day-7 verdict is not lost"). The one made before is given again; if none was made, one is
    // made now, once per account, and never another.
    let late = false;
    let v: ReasonedResult<Verdict | null>;
    if (first.ended && (await this.access(fw)) === 'free') {
      const stored = await this.store.getReview('first-week');
      if (stored) { v = { available: true, value: stored }; late = true; }
      else if (await this.store.takeLateVerdict(this.now().toISOString())) { v = await this.verdict(s, today, true, undefined, first, async () => true); late = true; }
      else {
        // Taken, but nothing stored (a call at the same moment is making it): as without Pro.
        const again = await this.store.getReview('first-week');
        v = again ? { available: true, value: again } : { available: false, pro_required: true, feature: 'verdict' };
        late = !!again;
      }
    } else v = await this.verdict(s, today, true, undefined, first);
    const verdictWords = v.available ? (v.value ? ` ${v.value.words}` : '') : ' The verdict and what to push first come with Pro.';
    return done(`${firstWeekSentence(first)}${verdictWords}`, {
      facts, first_week: first, verdict: v.available ? v.value : null, ...(v.available ? {} : { pro_required: true, feature: 'verdict' }), ...(late ? { late_verdict: true } : {}), ...(quiet ? { quiet_numbers: true } : {}),
    });
  }

  /** Facts of a day, a week or a month (free), then the verdict and what to push first (Pro). */
  async getReview(a: { period?: Period; date?: string }): Promise<Reply> {
    const s = await this.settings();
    const today = localDate(this.now(), s.timezone);
    const period = a.period ?? 'week';
    if (period === 'first_week') return this.firstWeekReview(s, today);
    const date = a.date ?? today;
    if (!isValidDate(date) || date > today) return needsChanges([{ field: 'date', problem: 'date is YYYY-MM-DD, today or earlier.', example: today }]);
    const aim = await this.store.getAim();
    const aimStart = aim ? this.aimStart(aim, s.timezone, today) : null;
    // Period all: the whole record behind the aim, from its first entry toward the aim (often
    // from before the aim was set) or the aim's start, whichever is earlier.
    let allFrom: string | undefined;
    if (period === 'all') {
      const first = (await this.store.listEntries(RECORD_START, date)).filter(e => e.toward_aim).map(e => e.date).sort()[0];
      allFrom = [first, aimStart].filter((x): x is string => !!x).sort()[0];
    }
    const { from, to } = periodRange(period, date, allFrom);
    const [path, entries, progress] = await Promise.all([
      this.store.getPath(), this.store.listEntries(addDays(weekStart(from), -1), to), this.store.listProgress(),
    ]);
    const quiet = s.tracking !== 'time';
    const facts = periodFacts({ period, date, today, tz: s.timezone, aim, path, entries, progress, weeklyTarget: s.weekly_target, minSession: this.rules.settings.min_session_minutes, quiet, aimStart, allFrom });
    const v = await this.verdict(s, today, true, period === 'all' ? facts : undefined);
    if (v.available && v.value && period === 'week' && to >= today) await this.store.saveReview({ ...v.value, id: `week-${from}` });
    const verdictWords = v.available ? (v.value ? ` ${v.value.words}` : ' No verdict without an aim.') : ' The verdict and what to push first come with Pro.';
    return done(`${factsSentence(facts)}${verdictWords}`, {
      facts, verdict: v.available ? v.value : null, ...(v.available ? {} : { pro_required: true, feature: 'verdict' }), ...(quiet ? { quiet_numbers: true } : {}),
    });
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
    const ideasNow = itemViews((await this.store.listVault()).filter(v => v.kind === 'idea'), path).filter(v => v.state === 'fits_now').slice(0, 3);
    const current = currentStages(path).map(st => {
      const next = nextStepOf(path, st.id);
      return { track: st.track ? path.tracks.find(t => t.id === st.track)?.title ?? null : null, stage: { id: st.id, title: st.title, kind: st.kind, value: st.value, target: st.target, due: st.due }, next_step: next ? { id: next.id, title: next.title, hard: next.hard } : null, ...(next ? {} : { needs_next_step: true }) };
    });
    const quiet = s.tracking !== 'time';
    const weekday = WEEKDAYS[isoWeekday(today) - 1];
    const usual = (weekShape?.blocks ?? []).filter(b => b.days.includes(weekday)).map(({ days: _d, ...b }) => b);
    const running = timer.running.map(r => ({ ...r, ...(quiet ? {} : { minutes_so_far: Math.round(ranMs(r, now.getTime()) / 60_000) }) }));
    const paused = (timer.paused ?? []).map(r => ({ ...r, ...(quiet ? {} : { minutes_so_far: Math.round(r.ran_ms / 60_000) }) }));
    const verdict = await this.verdict(s, today, false);
    const fw = await this.freeWeekInfo();
    const plan = await new V4Plans(this).dayView(today);
    const routinesOpen = plan.routines.filter(r => !r.done);
    const aimToday = todayEntries.filter(e => e.toward_aim).length;
    const parts = [
      aim ? `Aim: ${aimSentence(aim, today, quiet)}` : 'No aim set yet: nothing counts toward the aim until there is one. set_aim first.',
      aim && !path.stages.length ? 'No path yet: set_path.' : '',
      current.length ? `Next: ${current.map(c => c.next_step ? `"${c.next_step.title}"` : `"${c.stage.title}" has no open step: ask the person what its next step is, then add it with set_path (or end the stage with edit_stage)`).join('; ')}.` : '',
      plan.main ? `Today's main step: "${plan.main.title}"${plan.main.done ? ' (done)' : ''}.` : aim ? 'No main step planned for today: set_plan with one.' : '',
      routinesOpen.length ? `Routines today: ${routinesOpen.map(r => `"${r.title}"`).join(', ')}.` : '',
      running.length ? `Running: ${running.map(r => `"${r.what}"`).join(', ')}.` : 'Nothing runs now.',
      paused.length ? `Paused, unfinished: ${paused.map(r => `"${r.what}"${quiet ? '' : ` (${r.minutes_so_far} min so far)`}`).join(', ')}: continue with start_work session_id, or finish with stop_work and what changed.` : '',
      `Today: ${todayEntries.length} entr${todayEntries.length === 1 ? 'y' : 'ies'}${todayEntries.length ? `, ${aimToday} toward the aim` : ''}.`,
      weekSentence(week),
      // The verdict's label and words only when the person asks (docs/app-data.md, 2026-12-09): here, what to push first.
      verdict.available && verdict.value ? pushFirstSentence(verdict.value.push_first) : '',
      ideasNow.length ? `${ideasNow.length === 1 ? 'An idea fits' : `${ideasNow.length} ideas fit`} the current stage: ${ideasNow.map(v => quote(v.text, 60)).join('; ')}.` : '',
      dayShape?.level && dayShape.level !== 'usual' ? `Today is marked ${dayShape.level}.` : '',
      !dayShape?.level && weekShape?.days_off?.includes(weekday) ? 'Today is a day off.' : '',
    ].filter(Boolean);
    return done(parts.join(' '), {
      today,
      aim: aim ? { title: aim.title, kind: aim.kind, metric: aim.metric ?? null, value: aim.value ?? aim.baseline ?? null, target: aim.target ?? null, deadline: aim.deadline, pace: aimPace(aim, today) } : null,
      path: { current },
      plan: { main: plan.main, items: plan.items, routines: plan.routines },
      ideas_now: ideasNow.map(v => ({ id: v.id, text: v.text, stage: v.stage, fit: v.fit })),
      running,
      paused,
      today_entries: todayEntries.map(e => view(e, quiet)),
      week,
      shape: { usual_today: usual, today: dayShape ? { level: dayShape.level, blocks: dayShape.blocks } : null, week_described: !!weekShape, day_off: !dayShape?.level && !!weekShape?.days_off?.includes(weekday) },
      // The verdict and what to push first (Pro): today's stored verdict, made once a day.
      verdict: verdict.available && verdict.value ? { label: verdict.value.label, words: verdict.value.words, reasons: verdict.value.reasons, track: verdict.value.track, date: verdict.value.date } : null,
      push_first: verdict.available && verdict.value ? verdict.value.push_first : null,
      ...(verdict.available ? {} : { pro_required: ['verdict', 'push_first'] }),
      // Where the account stands (docs/pricing.md): pro, free_week or free, and the free week's days.
      ...fw,
      ...(quiet ? { quiet_numbers: true } : {}),
    });
  }
}

/** One sentence about the free week, for get_settings. */
function freeWeekWords(access: Access, w: FreeWeekView | null) {
  if (access === 'pro') return ' AimYear Pro.';
  if (!w) return '';
  return w.ended ? ' The free first week has ended.' : ` Day ${w.day} of 7 of the free first week, with everything Pro has.`;
}

/** The onboarding's answers, field by field over what is stored; answered_at marks when each part came. */
export function mergeOnboarding(old: Onboarding | undefined, patch: Onboarding, nowIso: string): Onboarding {
  const out: Onboarding = { ...(old ?? {}) };
  if (patch.reason !== undefined) out.reason = patch.reason;
  if (patch.version !== undefined) out.version = patch.version;
  if (patch.source !== undefined) out.source = patch.source;
  if (patch.before) out.before = { ...(old?.before ?? {}), ...Object.fromEntries(Object.entries(patch.before).filter(([, v]) => v !== undefined)), answered_at: nowIso };
  if (patch.control_after !== undefined) { out.control_after = patch.control_after; out.control_after_at = nowIso; }
  if (patch.day7_seen && !old?.day7_seen) { out.day7_seen = true; out.day7_seen_at = nowIso; }
  out.updated_at = nowIso;
  return out;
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

/** Where a saved item went: linked to a stage, or kept for later. */
function linkWords(v: ItemView) {
  if (v.state === 'fits_now') return `Linked to the current stage "${v.stage!.title}".${v.fit ? ` ${v.fit}` : ''}`;
  if (v.state === 'waiting' && v.stage) return `Linked to "${v.stage.title}": it comes up when that stage is current${v.track ? ` in ${v.track.title}` : ''}.`;
  if (v.state === 'waiting' && v.track) return `Linked to the track ${v.track.title}.`;
  if (v.state === 'unplaced') return `Not linked to a stage: kept for later.${v.fit && !/^comes up/i.test(v.fit) ? ` ${v.fit}` : ''}`;
  return '';
}

/** What to push first, without the verdict's label: get_brief's speak line says it every day. */
export function pushFirstSentence(p: { step: { title: string } | null; idea: { text: string } | null; question: string | null; why: string } | null | undefined): string {
  if (!p) return '';
  const what = p.step ? `"${p.step.title}"` : p.idea ? `the idea "${quote(p.idea.text, 80)}"` : p.question ? `answer this: ${p.question}` : '';
  if (!what) return '';
  const why = p.why.trim();
  return `Push first: ${what}.${why ? ` ${/[.!?]$/.test(why) ? why : `${why}.`}` : ''}`;
}

/** The verdict in plain words when no model answered (rules verdict.*). */
function codeWords(label: Label, reasons: string[], track: Verdict['track'], step: string | null, stale: Verdict['stale'] = [], whole: Facts | null = null): string {
  const staleWords = stale.map(s => ` "${s.title}" ${s.why === 'overdue' ? 'is past its due date' : s.why === 'no_open_step' ? 'has no open step' : 'has only preparation left'}: it looks done or stale; stop it with a reason, reorder it, or name its next step.`).join('');
  const first = `${staleWords}${step ? ` First: "${step}".` : ''}`;
  if (label === 'not_working') return `${track?.title ? `"${track.title}"` : 'The current way'} has had effort for ${track?.weeks} weeks and the number has not moved: it is not working yet. Try another way.${first}`;
  if (label === 'behind') {
    const why = reasons.map(r => ({ week_short: 'last week had fewer days toward the aim than the target', first_week_short: 'the first week had fewer days toward the aim than the weekly target', below_line: 'the number is below where it should be by now', stage_overdue: 'a current stage is past its due date' } as Record<string, string>)[r]).filter(Boolean).join('; ');
    return `Behind: ${why}.${first}`;
  }
  if (reasons.includes('past_record') && whole) return `On track: the aim is new, and ${whole.entries_toward_aim} entr${whole.entries_toward_aim === 1 ? 'y' : 'ies'} toward it since ${whole.from} are behind it. Look at what came back from each before repeating it.${first}`;
  return `On track${reasons.includes('too_early') ? ' (the first week: not enough record to judge yet)' : ''}.${first}`;
}

/** What a verdict was judged on, as one string: when it changes, the stored verdict is stale. */
export function verdictBasis(aim: { updated_at?: string } | null, path: { updated_at: string; stages: { id: string; status: string; value?: number | null; due?: string | null }[]; steps: { id: string; status: string; title: string }[] }, entries: { id: string; toward_aim?: boolean | null; hard?: boolean | null }[], progress: { id: string; value: number }[], vault: { id: string; updated_at?: string }[], weeklyTarget: number): string {
  const e = entries.map(x => `${x.id}:${x.toward_aim ? 1 : 0}${x.hard ? 1 : 0}`).sort().join(',');
  const p = progress.map(x => `${x.id}=${x.value}`).sort().join(',');
  const v = vault.map(x => `${x.id}@${x.updated_at ?? ''}`).sort().join(',');
  const st = path.stages.map(x => `${x.id}:${x.status}:${x.value ?? ''}:${x.due ?? ''}`).join(',');
  const sp = path.steps.map(x => `${x.id}:${x.status}:${x.title}`).join(',');
  return [aim?.updated_at ?? '', path.updated_at, st, sp, weeklyTarget, e, p, v].join('|');
}
