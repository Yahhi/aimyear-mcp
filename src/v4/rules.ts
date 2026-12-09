/**
 * The rules file (rules/aimyear-rules.md): AimYear's method and data rules, written once.
 * Every gate level reads it from here: code checks cite rule ids (rule() throws on an id the
 * file does not have, and test/v4-rules.test.ts checks every id the code uses), JEV's
 * questions are built from the rules with an `ask`, and the Claude levels receive the text.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export type Adjustable = 'no' | 'threshold' | 'emphasis';
/** The situations a rule is for (its `when:` line). */
export const SITUATIONS = ['entry', 'aim', 'path', 'progress', 'vault', 'plan', 'routines', 'shape', 'settings', 'verdict'] as const;
export type Situation = typeof SITUATIONS[number];
export interface Rule {
  id: string;
  level: 'code' | 'jev' | 'model';
  adjustable: Adjustable;
  /** A yes/no question JEV answers, with what each answer means. */
  ask?: { type: 'boolean'; yes: string; no: string };
  /** The situations it is for; 'always' rules go to every situation. */
  when: (Situation | 'always')[];
  /** The `##` section it sits in. */
  section: string;
  text: string;
}

export interface Settings {
  version: string;
  jev_min_confidence: number;
  min_session_minutes: number;
  max_entry_minutes: number;
  min_entry_chars: number;
  max_entry_chars: number;
  weekly_target_default: number;
  weekly_target_min: number;
  weekly_target_max: number;
  aim_horizon_days: number;
  max_tracks: number;
  max_stages_per_track: number;
  max_steps_per_stage: number;
  not_working_weeks: number;
  behind_margin: number;
}

export interface RuleBook {
  /** The file's version line plus a hash of its bytes: logged with every gate decision. */
  version: string;
  settings: Settings;
  rules: Map<string, Rule>;
  /** The whole file, as the strongest model receives it. */
  text: string;
  /** Each `##` section's text before its first rule (it holds what its rules share). */
  intros: Map<string, string>;
  rule(id: string): Rule;
}

const NUMERIC: (keyof Settings)[] = ['jev_min_confidence', 'min_session_minutes', 'max_entry_minutes', 'min_entry_chars', 'max_entry_chars', 'weekly_target_default', 'weekly_target_min', 'weekly_target_max', 'aim_horizon_days', 'max_tracks', 'max_stages_per_track', 'max_steps_per_stage', 'not_working_weeks', 'behind_margin'];

export function parseRules(text: string): RuleBook {
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!fm) throw new Error('rules: the file must start with a --- settings block ---');
  const raw: Record<string, string> = {};
  for (const line of fm[1].split('\n')) {
    const m = /^([a-z_]+):\s*(.+)$/.exec(line.trim());
    if (m) raw[m[1]] = m[2].trim();
  }
  const settings = { version: raw.version } as Settings;
  if (!settings.version) throw new Error('rules: version is missing');
  for (const k of NUMERIC) {
    const n = Number(raw[k]);
    if (!Number.isFinite(n)) throw new Error(`rules: ${k} is missing or not a number`);
    (settings as unknown as Record<string, number>)[k] = n;
  }

  const rules = new Map<string, Rule>();
  const intros = new Map<string, string>();
  const body = text.slice(fm[0].length);
  const parts: { section: string; part: string }[] = [];
  // Text before the first ## heading is a section without a title (the file's own preamble).
  body.split(/^## /m).forEach((sec, n) => {
    const [head, ...rest] = sec.split(/^### /m);
    const title = n === 0 ? '' : head.split('\n')[0].trim();
    const intro = n === 0 ? '' : head.split('\n').slice(1).join('\n').trim();
    if (intro) intros.set(title, intro);
    for (const part of rest) parts.push({ section: title, part });
  });
  for (const { section, part } of parts) {
    const lines = part.split('\n');
    const id = lines[0].trim();
    if (!/^[a-z_]+\.[a-z_]+$/.test(id)) throw new Error(`rules: bad rule id "${id}"`);
    if (rules.has(id)) throw new Error(`rules: duplicate rule id ${id}`);
    const meta: Record<string, string> = {};
    let i = 1;
    for (; i < lines.length && lines[i].trim() !== ''; i++) {
      const m = /^([a-z_]+):\s*(.+)$/.exec(lines[i]);
      if (!m) throw new Error(`rules: ${id}: expected "key: value", got "${lines[i]}"`);
      meta[m[1]] = m[2].trim();
    }
    // The text runs to the next ## or ### heading.
    const rest = lines.slice(i).join('\n').split(/^## /m)[0].trim();
    const level = meta.level as Rule['level'];
    const adjustable = meta.adjustable as Adjustable;
    if (!['code', 'jev', 'model'].includes(level)) throw new Error(`rules: ${id}: level must be code, jev or model`);
    if (!['no', 'threshold', 'emphasis'].includes(adjustable)) throw new Error(`rules: ${id}: adjustable must be no, threshold or emphasis`);
    let ask: Rule['ask'];
    if (meta.ask) {
      if (meta.ask !== 'boolean' || !meta.yes || !meta.no) throw new Error(`rules: ${id}: ask: boolean needs yes: and no:`);
      ask = { type: 'boolean', yes: meta.yes, no: meta.no };
    }
    const when = (meta.when ?? '').split(',').map(w => w.trim()).filter(Boolean) as Rule['when'];
    if (!when.length) throw new Error(`rules: ${id}: when: is missing`);
    for (const w of when) if (w !== 'always' && !(SITUATIONS as readonly string[]).includes(w)) throw new Error(`rules: ${id}: unknown situation "${w}"`);
    rules.set(id, { id, level, adjustable, ask, when, section, text: rest });
  }
  const hash = createHash('sha256').update(text).digest('hex').slice(0, 8);
  return {
    version: `${settings.version}+${hash}`, settings, rules, text, intros,
    rule(id) { const r = rules.get(id); if (!r) throw new Error(`rules: no rule ${id} in rules/aimyear-rules.md`); return r; },
  };
}

export const RULES_PATH = fileURLToPath(new URL('../../rules/aimyear-rules.md', import.meta.url));
let loaded: RuleBook | null = null;
/** The server's rule book, read once from rules/aimyear-rules.md. */
export const rules = (): RuleBook => (loaded ??= parseRules(readFileSync(RULES_PATH, 'utf8')));

/** A rule's first sentence: how it is listed to a model that does not get it in full. */
export function firstLine(r: Rule): string {
  // A rule with a JEV question is listed by what a yes means; any other by its first sentence.
  const flat = (r.ask ? r.ask.yes : r.text).replace(/\s+/g, ' ').trim();
  const m = /^(.+?\.)(\s|$)/.exec(flat);
  const line = (m ? m[1] : flat);
  return line.length > 200 ? `${line.slice(0, 197).replace(/\s\S*$/, '')}...` : line;
}

/**
 * Progressive disclosure: the rules a model receives for one situation. The rules marked for
 * the situation (or always) in full, grouped under their sections with each section's
 * opening text; every other rule by its id and first line, so the model knows it exists.
 */
export function rulesFor(rb: RuleBook, situation: Situation): { text: string; full: string[]; listed: string[] } {
  const all = [...rb.rules.values()];
  const inFull = (r: Rule) => r.when.includes('always') || r.when.includes(situation);
  const full = all.filter(inFull), listed = all.filter(r => !inFull(r));
  const out: string[] = [];
  const sections = [...new Set(full.map(r => r.section))];
  for (const sec of sections) {
    if (sec) out.push(`## ${sec}`);
    const intro = rb.intros.get(sec);
    if (intro) out.push(intro);
    for (const r of full.filter(x => x.section === sec)) {
      out.push(`### ${r.id}\nlevel: ${r.level}\nadjustable: ${r.adjustable}${r.ask ? `\nyes: ${r.ask.yes}\nno: ${r.ask.no}` : ''}\n\n${r.text}`);
    }
  }
  if (listed.length) {
    out.push('## The other rules, by their first line\n\nThey are for other situations. If one of them decides this write, answer "unsure": the strongest model reads them in full.');
    out.push(listed.map(r => `- ${r.id}: ${firstLine(r)}`).join('\n'));
  }
  return { text: out.join('\n\n'), full: full.map(r => r.id), listed: listed.map(r => r.id) };
}

/** What the code knows about a write's situation, for the notes that point the model to it. */
export interface SituationFacts { hasAim?: boolean; openSteps?: number; laterSteps?: boolean; tracking?: string; firstWeekDay?: number | null }

/**
 * Notes that point the model to what is special about this write, with the rules that decide
 * it. 'all' gives every note a situation can have (for rules/by-situation.md).
 */
export function situationNotes(s: Situation, f: SituationFacts | 'all'): string[] {
  const all = f === 'all';
  const x = all ? {} as SituationFacts : f;
  const out: string[] = [];
  if (s === 'entry') {
    if (all || x.hasAim === false) out.push('No aim is set yet: nothing is toward the aim and there is no step (entry.toward_aim, entry.step).');
    if (all || (x.hasAim && x.openSteps === 0)) out.push('The path has no open step: judge toward the aim against the aim itself; the step is "none" (entry.step).');
    if (all || x.laterSteps) out.push('Some open steps are in a later stage (later_stage: true). Work for them is toward the aim: link the entry to the step it serves (entry.toward_aim, entry.step).');
    if (all || x.tracking === 'moves') out.push('This person records moves only: no minutes and no timer (entry.minutes, timer.moves_only).');
  }
  if ((s === 'plan' || s === 'routines') && (all || x.hasAim === false)) out.push('No aim is set yet: nothing is required to be toward the aim (plan.one_main, routine.toward_aim).');
  if (s === 'verdict' && (all || x.firstWeekDay)) out.push(`This is the first week of the aim${all ? ' (day N)' : ` (day ${x.firstWeekDay})`}: verdict.first_week applies.`);
  return out;
}
