/**
 * The Pro line for the next version (docs/pricing.md, "Next version"; rule answer.free_line):
 * storage and the check of correct data on every save are free for everyone. Every reasoned
 * answer beyond that check is Pro: reviews, the verdict, what to push first, choosing a better
 * idea or replacing a stopped step, and placing ideas on the path with why they fit.
 *
 * The gate never asks here: its answers (saved, needs changes, refused, belongs elsewhere) and
 * the entry classification behind the record are the free check. In step 1 the only reasoned
 * answers are the slots in get_brief for the verdict and push-first, which come in step 4; they
 * already pass through reasoned() so the line is drawn in one place.
 */

export const REASONED = ['verdict', 'push_first', 'review', 'better_idea', 'replace_stopped_step', 'place_idea'] as const;
export type Reasoned = (typeof REASONED)[number];

export type ProCheck = (uid: string) => Promise<boolean>;

export type ReasonedResult<T> =
  | { available: true; value: T }
  | { available: false; pro_required: true; feature: Reasoned };

/** A reasoned answer: built only for Pro. A failing Pro check counts as not Pro (fails closed). */
export async function reasoned<T>(isPro: ProCheck, uid: string, feature: Reasoned, build: () => Promise<T>): Promise<ReasonedResult<T>> {
  const ok = await isPro(uid).catch(() => false);
  if (!ok) return { available: false, pro_required: true, feature };
  return { available: true, value: await build() };
}
