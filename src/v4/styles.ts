/**
 * Working styles: the hook only (proposals/backend-redesign.md, "Working styles"). A style is
 * data: what every level of the judge receives for one person (JEV thresholds, an addition to
 * the model instructions, the voice of speak). Off for everyone: settings.style is empty and
 * set_settings does not expose it. Every model call receives the resolved style (or none), and
 * every gate decision logs its id and version, so styles can be compared on outcomes later.
 *
 * Layers, in a fixed order: the core rules, then the style, then the person's preferences. A
 * style may change only what the rules file marks adjustable (threshold, emphasis).
 */
import type { StyleRef } from './types.js';
import type { RuleBook } from './rules.js';

/** One style document, v4/.../styles/{id} (ours, versioned). */
export interface StyleDoc {
  id: string;
  version: number;
  name: string;
  /** JEV: how sure the gate must be before a JEV answer settles a write (rules marked adjustable: threshold). */
  jev_min_confidence?: number;
  /** Haiku and the strongest model: an addition to the instructions (emphasis, what to praise or push), after the rules. */
  model_addition?: string;
  /** The voice of speak, the brief and the verdict (used from step 4). */
  voice?: string;
}

/** What the gate receives for one person: the style in force, or null. */
export interface ResolvedStyle { ref: StyleRef; jev_min_confidence?: number; model_addition?: string; voice?: string }

export interface StyleSource { get(id: string): Promise<StyleDoc | null> }

/**
 * The person's style, if the feature flag lets them have one. enabled: AIMYEAR_V4_STYLES=on
 * (per user and per plan comes with the product decision). A threshold outside 0.5–0.99 is
 * ignored, so a style can't switch the gate off.
 */
export async function resolveStyle(ref: StyleRef | null, source: StyleSource | null, rules: RuleBook, enabled: boolean): Promise<ResolvedStyle | null> {
  if (!enabled || !ref || !source) return null;
  const doc = await source.get(ref.id).catch(() => null);
  if (!doc || doc.version !== ref.version) return null;
  const thresholdAdjustable = [...rules.rules.values()].some(r => r.adjustable === 'threshold');
  const t = doc.jev_min_confidence;
  return {
    ref,
    ...(thresholdAdjustable && typeof t === 'number' && t >= 0.5 && t <= 0.99 ? { jev_min_confidence: t } : {}),
    ...(doc.model_addition ? { model_addition: doc.model_addition } : {}),
    ...(doc.voice ? { voice: doc.voice } : {}),
  };
}

export const stylesEnabled = (env: NodeJS.ProcessEnv = process.env) => /^(on|true|1)$/i.test(env.AIMYEAR_V4_STYLES ?? '');
