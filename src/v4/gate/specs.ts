/**
 * The kinds of write the gate checks in step 1: an entry (add_entry, stop_work, a changed
 * edit_entry), starting work, a correction of an entry's judgement, the week's shape, a day's
 * change, and settings. Each cites the rules it enforces by id (rules/aimyear-rules.md).
 */
import { localDate } from '../../dates.js';
import { needsChanges, refused, type Change } from '../envelope.js';
import type { RuleBook } from '../rules.js';
import { WEEKDAYS, ONBOARDING_REASONS, HARD_LAST_DONE, type Onboarding, type OnboardingBefore, type OnboardingReason, type HardLastDone, type Area, type DayLevel, type Entry, type ShapeBlock, type Tracking, type Weekday, type Network, type PublicWork } from '../types.js';
import { askFrom, sure, type Spec } from './gate.js';
import type { Questions } from './jev.js';

/** A clock up to 2 minutes ahead of the server is taken as now (rule entry.not_future). */
export const CLOCK_SLACK_MS = 2 * 60_000;

export const normWhat = (s: string) => s.replace(/\s+/g, ' ').trim();
const key = (s: string) => normWhat(s).toLowerCase();

// ---------- entries ----------

export interface EntryDraft {
  what: string;
  /** ISO; when it happened (a session: its start). */
  at: string;
  minutes: number | null;
  ended_at: string | null;
  project: string | null;
  area: Area | null;
  source: 'timer' | 'added';
  /** Filled by the gate. */
  date?: string;
  toward_aim?: boolean | null;
  hard?: boolean | null;
  step?: string | null;
}

export function entrySpec(rules: RuleBook, opts: { tool: string; tracking: Tracking; sameDay: (date: string) => Entry[]; now: Date; excludeId?: string }): Spec<EntryDraft> {
  const s = rules.settings;
  return {
    kind: 'entry', tool: opts.tool, saveUnjudged: true,
    task: 'Check one entry of the record (rules entry.*): it must be a fact of work that already happened, and when it is toward the aim it must say what changed. Then judge it: is it toward the aim, is it the hard part, which open step it belongs to.',
    describe: f => ({ what: f.what, at: f.at, minutes: f.minutes, kind: f.minutes === null ? 'move' : 'session', project: f.project, area: f.area }),
    // A retry carries a new time: the words, the kind and the labels decide the judgement.
    cacheWrite: f => ({ what: f.what, kind: f.minutes === null ? 'move' : 'session', project: f.project, area: f.area }),
    code(f, ctx) {
      const changes: Change[] = [];
      const what = normWhat(f.what ?? '');
      rules.rule('entry.length');
      if (what.length < s.min_entry_chars) return { ok: false, rules: ['entry.length'], reply: needsChanges([{ field: 'what', problem: 'Say what was done and what changed.', example: 'emailed 3 founders from the waitlist about a pilot; 1 replied' }]) };
      if (what.length > s.max_entry_chars) return { ok: false, rules: ['entry.length'], reply: needsChanges([{ field: 'what', problem: `Keep it under ${s.max_entry_chars} characters: one fact, not a report.`, example: what.slice(0, 120) }]) };
      const t = Date.parse(f.at);
      if (!Number.isFinite(t)) return { ok: false, rules: ['entry.not_future'], reply: needsChanges([{ field: 'at', problem: 'at must be an ISO time with an offset, or left out for now.', example: '2026-12-07T10:30:00+01:00' }]) };
      rules.rule('entry.not_future');
      if (t > opts.now.getTime() + CLOCK_SLACK_MS) return { ok: false, rules: ['entry.not_future'], reply: needsChanges([{ field: 'at', problem: 'An entry records work that already happened; this time is in the future. A plan goes in the day\'s plan.', example: 'leave at out to record it as now' }]) };
      const at = t > opts.now.getTime() ? opts.now.toISOString() : f.at;
      let minutes = f.minutes;
      if (minutes !== null && opts.tracking === 'moves') {
        changes.push({ field: 'minutes', from: minutes, to: null, why: 'Tracking is set to moves, so no minutes are stored.' });
        minutes = null;
      } else if (minutes !== null) {
        rules.rule('entry.minutes');
        if (!Number.isFinite(minutes) || minutes < s.min_session_minutes) return { ok: false, rules: ['entry.minutes'], reply: needsChanges([{ field: 'minutes', problem: `A session has at least ${s.min_session_minutes} minutes. For a move, leave minutes out.`, example: 'leave minutes out, or 25' }]) };
        if (minutes > s.max_entry_minutes) return { ok: false, rules: ['entry.minutes'], reply: needsChanges([{ field: 'minutes', problem: `At most ${s.max_entry_minutes} minutes in one entry; split a longer stretch into entries per piece of work.`, example: '120' }]) };
        if (!Number.isInteger(minutes)) { changes.push({ field: 'minutes', from: minutes, to: Math.round(minutes), why: 'Minutes are stored whole.' }); minutes = Math.round(minutes); }
      }
      const date = localDate(new Date(at), ctx.timezone);
      rules.rule('entry.duplicate');
      const dup = opts.sameDay(date).find(e => e.id !== opts.excludeId && key(e.what) === key(what) && (e.minutes ?? null) === (minutes ?? null));
      if (dup) return { ok: false, rules: ['entry.duplicate'], reply: refused(`Already recorded on ${date}: "${dup.what}".`, { code: 'duplicate', speak: `That is already on the record for ${date}; nothing new was saved.` }) };
      // Trimmed spaces are not a change worth telling the person.
      return { ok: true, fields: { ...f, what, at, minutes, date }, changes };
    },
    questions(f, ctx) {
      if (!ctx.aim) return {};
      const qs: Questions = {
        toward_aim: askFrom(rules, 'entry.toward_aim'),
        concrete: askFrom(rules, 'entry.concrete'),
        hard: askFrom(rules, 'entry.hard'),
      };
      if (ctx.steps.length) {
        qs.step = {
          type: 'choice', instructions: rules.rule('entry.step').text,
          criteria: { ...Object.fromEntries(ctx.steps.map(st => [st.id, st.later ? `${st.title} (a later stage: ${st.stage_title ?? ''})` : st.title])), none: 'None of these steps: the entry is not about any open step of the path.' },
        };
      }
      return qs;
    },
    jevSettles(a, th, ctx) {
      if (!sure(a, ['toward_aim'], th)) return false;
      if (a.toward_aim.answer === false) return true;
      const need = ['concrete', 'hard', ...(ctx.steps.length ? ['step'] : [])];
      return sure(a, need, th) && a.concrete.answer === true;
    },
    apply(f, ans, ctx) {
      if (!ctx.aim) return { fields: { ...f, toward_aim: false, hard: false, step: null }, changes: [] };
      const toward = ans.toward_aim === undefined ? null : ans.toward_aim as boolean | null;
      const hard = toward === true ? (ans.hard as boolean | null) ?? null : toward === false ? false : null;
      const step = toward === true && typeof ans.step === 'string' && ans.step !== 'none' && ctx.steps.some(x => x.id === ans.step) ? ans.step : null;
      return { fields: { ...f, toward_aim: toward, hard, step }, changes: [] };
    },
  };
}

// ---------- starting work ----------

export interface StartDraft { what: string; project: string | null; area: Area | null }

export function startSpec(rules: RuleBook, opts: { tracking: Tracking }): Spec<StartDraft> {
  return {
    kind: 'start_work', tool: 'start_work', saveUnjudged: true, task: '', describe: f => f,
    code(f) {
      rules.rule('timer.moves_only');
      if (opts.tracking === 'moves') return { ok: false, rules: ['timer.moves_only'], reply: refused('Tracking is set to moves, so there is no timer.', { code: 'moves_only', belongs: 'add_entry, without minutes, once the work is done', speak: 'You record moves without a timer: when the work is done, record what changed with add_entry.' }) };
      const what = normWhat(f.what ?? '');
      if (what.length < 2) return { ok: false, rules: [], reply: needsChanges([{ field: 'what', problem: 'Say what the work is.', example: 'send the pilot offer to 3 companies' }]) };
      return { ok: true, fields: { ...f, what }, changes: [] };
    },
    questions: () => ({}), jevSettles: () => true, apply: f => ({ fields: f, changes: [] }),
  };
}

// ---------- correcting an entry's judgement ----------

export interface CorrectionDraft { toward_aim?: boolean; hard?: boolean; step?: string | null; current: { toward_aim: boolean | null; hard: boolean | null } }

export function correctionSpec(rules: RuleBook): Spec<CorrectionDraft> {
  return {
    kind: 'entry_correction', tool: 'edit_entry', saveUnjudged: true, task: '', describe: f => f,
    code(f, ctx) {
      rules.rule('entry.correction');
      const toward = f.toward_aim ?? f.current.toward_aim;
      if (f.toward_aim === true && !ctx.aim) return { ok: false, rules: ['entry.toward_aim'], reply: refused('There is no aim yet, so nothing is toward it.', { code: 'no_aim' }) };
      if (f.hard === true && toward === false) return { ok: false, rules: ['entry.hard'], reply: needsChanges([{ field: 'hard', problem: 'Work that is not toward the aim is never the hard part.', example: 'toward_aim: true, hard: true' }]) };
      if (f.step && !ctx.steps.some(s => s.id === f.step)) return { ok: false, rules: ['entry.step'], reply: needsChanges([{ field: 'step', problem: 'That is not an open step of the path.', example: ctx.steps[0]?.id ?? 'null' }]) };
      return { ok: true, fields: f, changes: [] };
    },
    questions: () => ({}), jevSettles: () => true, apply: f => ({ fields: f, changes: [] }),
  };
}

// ---------- the week's shape and a day's change ----------

export interface ShapeDraft { blocks: (ShapeBlock & { days?: Weekday[] })[]; weekly: boolean; date?: string; level?: DayLevel | null }

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const mins = (s: string) => { const m = HHMM.exec(s)!; return Number(m[1]) * 60 + Number(m[2]); };
export const MAX_BLOCKS = 40;

export function shapeSpec(rules: RuleBook, opts: { tool: string }): Spec<ShapeDraft> {
  return {
    kind: opts.tool === 'describe_week' ? 'week_shape' : 'day_shape', tool: opts.tool, saveUnjudged: true,
    task: 'Check which blocks marked as meetings toward the aim really are (rule shape.aim_meeting). Every other event is kept only as busy time, without its title.',
    describe: f => ({ ...(f.date ? { date: f.date } : {}), ...(f.level ? { level: f.level } : {}), blocks: f.blocks }),
    code(f, ctx) {
      rules.rule('shape.times'); rules.rule('shape.busy_has_no_title');
      if (f.blocks.length > MAX_BLOCKS) return { ok: false, rules: ['shape.times'], reply: needsChanges([{ field: 'blocks', problem: `At most ${MAX_BLOCKS} blocks: describe the usual shape, not every event.`, example: 'mon-fri 09:00-13:00 busy' }]) };
      const changes: Change[] = [];
      const blocks: ShapeDraft['blocks'] = [];
      for (const [i, b] of f.blocks.entries()) {
        if (!HHMM.test(b.from) || !HHMM.test(b.to)) return { ok: false, rules: ['shape.times'], reply: needsChanges([{ field: `blocks[${i}]`, problem: 'from and to are HH:MM, 24-hour.', example: '{"from": "09:00", "to": "13:00"}' }]) };
        if (mins(b.to) <= mins(b.from)) return { ok: false, rules: ['shape.times'], reply: needsChanges([{ field: `blocks[${i}]`, problem: 'The end comes after the start, on the same day. Split a block that crosses midnight in two.', example: '{"from": "22:00", "to": "23:59"}' }]) };
        let days: Weekday[] | undefined;
        if (f.weekly) {
          days = [...new Set(b.days ?? [])].filter(d => (WEEKDAYS as readonly string[]).includes(d)) as Weekday[];
          if (!days.length) return { ok: false, rules: ['shape.times'], reply: needsChanges([{ field: `blocks[${i}].days`, problem: 'Name the days of the week this block is on.', example: '["mon","tue","wed","thu","fri"]' }]) };
          days.sort((a, c) => WEEKDAYS.indexOf(a) - WEEKDAYS.indexOf(c));
        }
        const title = b.title ? normWhat(b.title).slice(0, 120) : undefined;
        if (b.kind === 'aim_meeting' && !title) return { ok: false, rules: ['shape.aim_meeting'], reply: needsChanges([{ field: `blocks[${i}].title`, problem: 'A meeting toward the aim keeps its title: say who it is with.', example: 'call with Prisma about the pilot' }]) };
        let kind = b.kind;
        let keep = title;
        if (kind !== 'aim_meeting' && title) { changes.push({ field: `blocks[${i}].title`, from: title, to: null, why: `AimYear keeps ${kind} time without its title.` }); keep = undefined; }
        if (kind === 'aim_meeting' && !ctx.aim) { changes.push({ field: `blocks[${i}]`, from: 'aim_meeting', to: 'busy', why: 'There is no aim yet, so the meeting is kept as busy time, without its title.' }); kind = 'busy'; keep = undefined; }
        blocks.push({ kind, from: b.from.padStart(5, '0'), to: b.to.padStart(5, '0'), ...(keep ? { title: keep } : {}), ...(days ? { days } : {}) });
      }
      return { ok: true, fields: { ...f, blocks }, changes };
    },
    questions(f) {
      const qs: Questions = {};
      f.blocks.forEach((b, i) => { if (b.kind === 'aim_meeting') qs[`meeting_${i}`] = askFrom(rules, 'shape.aim_meeting', `The block to judge is blocks[${i}]: "${b.title}".`); });
      return qs;
    },
    jevSettles: (a, th) => sure(a, Object.keys(a), th),
    apply(f, ans) {
      const changes: Change[] = [];
      const blocks = f.blocks.map((b, i) => {
        const a = ans[`meeting_${i}`];
        if (b.kind !== 'aim_meeting' || a === true || a === undefined) return b;
        const { title, ...rest } = b;
        changes.push({ field: `blocks[${i}]`, from: 'aim_meeting', to: 'busy', why: a === false ? `"${title}" is not a meeting toward the aim, so it is kept as busy time without its title.` : `"${title}" could not be checked now, so it is kept as busy time without its title; send it again later to keep the title.` });
        return { ...rest, kind: 'busy' as const };
      });
      return { fields: { ...f, blocks }, changes };
    },
  };
}

// ---------- settings ----------

export interface SettingsDraft { timezone?: string; tracking?: Tracking; weekly_target?: number; weekly_review_email?: boolean; post_to?: Network[]; public_work?: PublicWork; onboarding?: Onboarding }

const isInt = (x: unknown, min: number, max: number) => typeof x === 'number' && Number.isInteger(x) && x >= min && x <= max;

/**
 * Rule settings.onboarding: the person's own answers about themselves, checked for their types
 * in code only (never sent to a model). Answers a request for the first wrong field, or the
 * cleaned value.
 */
export function checkOnboarding(o: unknown): { ok: true; value: Onboarding } | { ok: false; field: string; problem: string; example: string } {
  const bad = (field: string, problem: string, example: string) => ({ ok: false as const, field: `onboarding.${field}`, problem, example });
  if (!o || typeof o !== 'object' || Array.isArray(o)) return bad('', 'onboarding is an object.', '{"reason": "ideas", "version": 2, "source": null, "before": {"days_last_week": 1}}');
  const a = o as Record<string, unknown>;
  const known = ['reason', 'version', 'source', 'before', 'control_after', 'day7_seen'];
  const extra = Object.keys(a).find(k => !known.includes(k));
  if (extra) return bad(extra, `Not an onboarding field; send ${known.join(', ')}.`, 'reason');
  const v: Onboarding = {};
  if (a.reason !== undefined) {
    if (!ONBOARDING_REASONS.includes(a.reason as OnboardingReason)) return bad('reason', `One of ${ONBOARDING_REASONS.join(', ')}.`, 'ideas');
    v.reason = a.reason as OnboardingReason;
  }
  if (a.version !== undefined) {
    if (!isInt(a.version, 1, 5)) return bad('version', 'The onboarding version, a whole number 1 to 5.', '2');
    v.version = a.version as number;
  }
  if (a.source !== undefined) {
    if (a.source !== null && (typeof a.source !== 'string' || a.source.length > 120)) return bad('source', 'Where the person came from, up to 120 characters, or null.', 'reel-missed-tuesday');
    v.source = a.source === null || !(a.source as string).trim() ? null : (a.source as string).trim();
  }
  if (a.control_after !== undefined) {
    if (!isInt(a.control_after, 1, 5)) return bad('control_after', 'How much in control of the week the person feels now, a whole number 1 to 5.', '3');
    v.control_after = a.control_after as number;
  }
  if (a.day7_seen !== undefined) {
    if (a.day7_seen !== true) return bad('day7_seen', 'true once the day-7 review was shown; it is never taken back.', 'true');
    v.day7_seen = true;
  }
  if (a.before !== undefined) {
    const b = a.before as Record<string, unknown>;
    if (!b || typeof b !== 'object' || Array.isArray(b)) return bad('before', 'before is an object of the answers.', '{"days_last_week": 1, "hard_last_done": "longer", "control": 2}');
    const fields = ['days_last_week', 'hard_last_done', 'open_ideas', 'free_hours_week', 'plans_dropped_year', 'control'];
    const x = Object.keys(b).find(k => !fields.includes(k));
    if (x) return bad(`before.${x}`, `Not a "before" answer; send ${fields.join(', ')}.`, 'days_last_week');
    const before: OnboardingBefore = {};
    if (b.days_last_week !== undefined) { if (!isInt(b.days_last_week, 0, 7)) return bad('before.days_last_week', 'Days last week with something toward the aim, a whole number 0 to 7.', '2'); before.days_last_week = b.days_last_week as number; }
    if (b.hard_last_done !== undefined) { if (!HARD_LAST_DONE.includes(b.hard_last_done as HardLastDone)) return bad('before.hard_last_done', `When the hard part was last done: one of ${HARD_LAST_DONE.join(', ')}.`, 'this_month'); before.hard_last_done = b.hard_last_done as HardLastDone; }
    if (b.open_ideas !== undefined) { if (!isInt(b.open_ideas, 0, 1000)) return bad('before.open_ideas', 'Ideas open right now, a whole number 0 to 1000.', '12'); before.open_ideas = b.open_ideas as number; }
    if (b.free_hours_week !== undefined) { if (typeof b.free_hours_week !== 'number' || !Number.isFinite(b.free_hours_week) || b.free_hours_week < 0 || b.free_hours_week > 168) return bad('before.free_hours_week', 'Free hours in a week, a number 0 to 168.', '6'); before.free_hours_week = b.free_hours_week as number; }
    if (b.plans_dropped_year !== undefined) { if (!isInt(b.plans_dropped_year, 0, 1000)) return bad('before.plans_dropped_year', 'Plans dropped this year, a whole number 0 to 1000.', '3'); before.plans_dropped_year = b.plans_dropped_year as number; }
    if (b.control !== undefined) { if (!isInt(b.control, 1, 5)) return bad('before.control', 'How much in control of the week the person feels, a whole number 1 to 5.', '2'); before.control = b.control as number; }
    v.before = before;
  }
  return { ok: true, value: v };
}

export function settingsSpec(rules: RuleBook): Spec<SettingsDraft> {
  const s = rules.settings;
  return {
    kind: 'settings', tool: 'set_settings', saveUnjudged: true, task: '', describe: f => f,
    code(f) {
      if (f.timezone !== undefined) {
        rules.rule('settings.timezone');
        try { new Intl.DateTimeFormat('en-US', { timeZone: f.timezone }); } catch {
          return { ok: false, rules: ['settings.timezone'], reply: needsChanges([{ field: 'timezone', problem: 'Use an IANA timezone name.', example: 'Europe/Madrid' }]) };
        }
      }
      if (f.weekly_target !== undefined) {
        rules.rule('settings.weekly_target');
        if (!Number.isInteger(f.weekly_target) || f.weekly_target < s.weekly_target_min || f.weekly_target > s.weekly_target_max) return { ok: false, rules: ['settings.weekly_target'], reply: needsChanges([{ field: 'weekly_target', problem: `A whole number of days, ${s.weekly_target_min} to ${s.weekly_target_max}.`, example: String(s.weekly_target_default) }]) };
      }
      if (f.public_work !== undefined) {
        const pw = f.public_work;
        const tag = /^[A-Za-z0-9_]{1,40}$/;
        const bad = (field: string, problem: string, example: string) => ({ ok: false as const, rules: ['settings.public_work'], reply: needsChanges([{ field, problem, example }]) });
        if (pw.projects.length > 10) return bad('public_work.projects', 'At most 10 public projects.', '');
        if (pw.aim_hashtag && !tag.test(pw.aim_hashtag.replace(/^#/, ''))) return bad('public_work.aim_hashtag', 'A WIP hashtag is letters, digits or _, without spaces.', 'aimyear');
        for (const [i, p] of pw.projects.entries()) {
          if (!p.name?.trim()) return bad(`public_work.projects[${i}].name`, 'Name the project as entries name it.', 'AimYear');
          if (p.hashtag && !tag.test(p.hashtag.replace(/^#/, ''))) return bad(`public_work.projects[${i}].hashtag`, 'A WIP hashtag is letters, digits or _, without spaces.', 'aimyear');
        }
        f = { ...f, public_work: { aim: !!pw.aim, aim_hashtag: pw.aim_hashtag ? pw.aim_hashtag.replace(/^#/, '') : null, projects: pw.projects.map(p => ({ name: p.name.trim(), hashtag: p.hashtag ? p.hashtag.replace(/^#/, '') : null })) } };
      }
      if (f.onboarding !== undefined) {
        rules.rule('settings.onboarding');
        const o = checkOnboarding(f.onboarding);
        if (!o.ok) return { ok: false, rules: ['settings.onboarding'], reply: needsChanges([{ field: o.field, problem: o.problem, example: o.example }]) };
        f = { ...f, onboarding: o.value };
      }
      return { ok: true, fields: f, changes: [] };
    },
    questions: () => ({}), jevSettles: () => true, apply: f => ({ fields: f, changes: [] }),
  };
}
