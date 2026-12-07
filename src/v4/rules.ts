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
export interface Rule {
  id: string;
  level: 'code' | 'jev' | 'model';
  adjustable: Adjustable;
  /** A yes/no question JEV answers, with what each answer means. */
  ask?: { type: 'boolean'; yes: string; no: string };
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
  /** The whole file, as the Claude levels receive it. */
  text: string;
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
  const body = text.slice(fm[0].length);
  const parts = body.split(/^### /m).slice(1);
  for (const part of parts) {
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
    rules.set(id, { id, level, adjustable, ask, text: rest });
  }
  const hash = createHash('sha256').update(text).digest('hex').slice(0, 8);
  return {
    version: `${settings.version}+${hash}`, settings, rules, text,
    rule(id) { const r = rules.get(id); if (!r) throw new Error(`rules: no rule ${id} in rules/aimyear-rules.md`); return r; },
  };
}

export const RULES_PATH = fileURLToPath(new URL('../../rules/aimyear-rules.md', import.meta.url));
let loaded: RuleBook | null = null;
/** The server's rule book, read once from rules/aimyear-rules.md. */
export const rules = (): RuleBook => (loaded ??= parseRules(readFileSync(RULES_PATH, 'utf8')));
