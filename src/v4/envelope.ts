/**
 * The one reply envelope (proposals/backend-redesign.md, "Every reply can carry the reviewer's
 * word"; rule answer.envelope). Every v4 tool answers with it, reads included.
 *
 *  done               saved or done as sent: say `speak`
 *  done_with_changes  saved, but AimYear changed something: `changes` says what and why
 *  needs_changes      not saved: fix what `requests` lists (field, what is wrong, an example), send again
 *  refused            the reviewer judged it inappropriate for AimYear: say `reason`; off-topic carries `belongs`
 */

export type Result = 'done' | 'done_with_changes' | 'needs_changes' | 'refused';

/** One thing AimYear changed in a saved write. */
export interface Change { field: string; from: unknown; to: unknown; why: string }
/** One thing the person's AI must change before the write is saved. */
export interface Request { field: string; problem: string; example: string }
/** Which level of the gate gave the answer, for the person's AI to know how much to trust it. */
export interface ReviewedBy { level: 'code' | 'jev' | 'haiku' | 'opus'; rules_version: string }

export type Reply<T extends object = object> =
  | ({ result: 'done'; speak: string; reviewed_by?: ReviewedBy } & T)
  | ({ result: 'done_with_changes'; changes: Change[]; speak: string; reviewed_by?: ReviewedBy } & T)
  | { result: 'needs_changes'; requests: Request[]; suggested?: Record<string, unknown>; speak: string; reviewed_by?: ReviewedBy }
  | { result: 'refused'; reason: string; belongs?: string; code?: string; speak: string; reviewed_by?: ReviewedBy };

export const done = <T extends object>(speak: string, data: T = {} as T, reviewed_by?: ReviewedBy): Reply<T> =>
  ({ result: 'done', speak, ...(reviewed_by ? { reviewed_by } : {}), ...data });

/** Saved: `done_with_changes` when anything was changed, else `done`. The changes are said in `speak`. */
export const saved = <T extends object>(speak: string, changes: Change[], data: T, reviewed_by?: ReviewedBy): Reply<T> =>
  changes.length
    ? { result: 'done_with_changes', changes, speak: `${speak} ${changes.map(c => c.why).join(' ')}`.trim(), ...(reviewed_by ? { reviewed_by } : {}), ...data }
    : done(speak, data, reviewed_by);

export const needsChanges = (requests: Request[], speak?: string, suggested?: Record<string, unknown>, reviewed_by?: ReviewedBy): Reply =>
  ({ result: 'needs_changes', requests, ...(suggested && Object.keys(suggested).length ? { suggested } : {}), speak: speak ?? `Not saved yet: ${requests.map(r => r.problem).join(' ')}`, ...(reviewed_by ? { reviewed_by } : {}) });

export const refused = (reason: string, opts: { belongs?: string; code?: string; speak?: string; reviewed_by?: ReviewedBy } = {}): Reply =>
  ({ result: 'refused', reason, ...(opts.belongs ? { belongs: opts.belongs } : {}), ...(opts.code ? { code: opts.code } : {}), speak: opts.speak ?? (opts.belongs ? `${reason} It belongs in ${opts.belongs}.` : reason), ...(opts.reviewed_by ? { reviewed_by: opts.reviewed_by } : {}) });

/** The sentence every write tool's description ends with. */
export const REVIEWED = ' AimYear reviews every write with its own rules, so a well-formed request can still come back as needs_changes (fix what requests lists and call again) or refused (say the reason; off-topic carries belongs: where it goes instead). done_with_changes means saved with changes: tell the person what changed.';
