/**
 * The weekly review email, v4 (docs/weekly-review.md; proposals/backend-redesign.md, build step
 * 4: "the weekly review email uses it"). Sunday 19:00 in the person's timezone, Pro only, on
 * unless they turned it off (set_settings weekly_review_email, or the email's unsubscribe link),
 * once per person and week.
 *
 * The email is get_review for the week: the facts, then the verdict and what to push first.
 * It rides on the v4 pending queue that /tick drains (src/v4/pending.ts): one doc per person,
 * kept current by get_brief, set_settings and the RevenueCat webhook, re-armed after each
 * Sunday. Once per week holds: the pending doc is claimed before it runs, and
 * {root}/users/{uid}/emails/{monday} is checked and written before the email goes out.
 *
 * Sending is SES behind EmailSender (src/review/deliver.ts), so tests use a fake.
 */
import type { EmailSender } from '../review/deliver.js';
import { nextReviewDue, reviewWindow } from '../review/schedule.js';
import { unsubscribeUrl } from '../review/unsubscribe.js';
import { reviewPendingId, type Pending, type PendingQueue } from './pending.js';
import { armNudges } from './push.js';
import type { V4Service } from './service.js';
import type { Facts } from './review.js';
import type { V4Settings, Verdict } from './types.js';

/** A failed send on Sunday evening is tried again this much later, while it is still Sunday evening. */
const RETRY_MS = 15 * 60000;

/** Queue (or move) the person's next Sunday review, or drop it when they turned it off. */
export async function armWeeklyReview(svc: V4Service, pending: PendingQueue, s: V4Settings, now: Date): Promise<string | null> {
  const uid = svc.kit().store.uid;
  const id = reviewPendingId(uid);
  if (s.weekly_review_email === false) { await pending.remove(id); return null; }
  const next = nextReviewDue(s.timezone, now);
  const cur = await pending.get(id);
  if (cur?.due_at !== next.dueAt) await pending.save({ id, uid, kind: 'weekly_review', ref: next.week, due_at: next.dueAt });
  return next.dueAt;
}

/**
 * Everything queued ahead for one person: the Sunday email and the nudges (src/v4/push.ts).
 * Called on writes (an entry, settings, Pro starting), never from get_brief, which stays read-only.
 */
export async function armSchedules(svc: V4Service, pending: PendingQueue, s: V4Settings, now: Date) {
  await armWeeklyReview(svc, pending, s, now);
  await armNudges(svc, pending, s, now);
}

export interface WeeklyDeps {
  serviceFor: (uid: string) => V4Service;
  pending: PendingQueue;
  isPro: (uid: string) => Promise<boolean>;
  emailOf: (uid: string) => Promise<string | null>;
  sender: EmailSender;
  baseUrl: URL;
  /** The HMAC key for unsubscribe links (src/review/unsubscribe.ts); null: nothing is sent. */
  key: Buffer | null;
  from: string;
}

export interface WeeklyResult { sent: number; failed: number; reason?: string; continued?: string | null }

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const LABEL: Record<Verdict['label'], string> = { on_track: 'On track', behind: 'Behind', not_working: 'Not working yet' };

/** The email from get_review's answer: the facts in words, the verdict, what to push first. */
export function renderWeekly(r: { speak: string; facts: Facts; verdict: Verdict | null }, link: string) {
  const f = r.facts, v = r.verdict;
  const subject = `${v ? `${LABEL[v.label]}: ` : ''}${f.days_toward_aim} of ${f.weekly_target} days toward ${f.aim ? `"${f.aim.title}"` : 'your aim'} this week`;
  const lines = [
    `Your week, ${f.from} to ${f.to}.`,
    '',
    `Days toward the aim: ${f.days_toward_aim} of ${f.weekly_target}.`,
    `Entries toward the aim: ${f.entries_toward_aim}${f.hard_share !== null ? `, ${Math.round(f.hard_share * f.entries_toward_aim)} on the hard part` : ''}.`,
    ...(f.aim && f.aim.value !== null && f.aim.target !== null ? [`The number: ${f.aim.value} of ${f.aim.target} by ${f.aim.deadline}.`] : []),
    ...(f.steps_done.length ? ['', 'Done:', ...f.steps_done.map(x => `- ${x.title}${x.done_note ? `: ${x.done_note}` : ''}`)] : []),
    ...(f.steps_stopped.length ? ['', 'Stopped:', ...f.steps_stopped.map(x => `- ${x.title}${x.stop_reason ? `: ${x.stop_reason}` : ''}`)] : []),
    ...(v ? ['', `${LABEL[v.label]}. ${v.words}`] : []),
    ...(v?.push_first.step ? ['', `First this week: ${v.push_first.step.title}${v.push_first.why ? ` (${v.push_first.why})` : ''}`] : v?.push_first.question ? ['', `The question for this week: ${v.push_first.question}`] : []),
    '',
    'Open your AI and say /aim to plan the week.',
    '',
    `Stop these emails: ${link}`,
  ];
  const text = lines.join('\n');
  const html = `<!doctype html><html><body style="font-family:-apple-system,Segoe UI,sans-serif;line-height:1.5;color:#111;max-width:560px">${lines.map(l => l.startsWith('Stop these emails: ') ? `<p style="color:#666;font-size:13px"><a href="${esc(link)}">Stop these emails</a></p>` : l === '' ? '' : `<p style="margin:4px 0">${esc(l)}</p>`).join('')}</body></html>`;
  return { subject, text, html };
}

/** One due weekly_review pending, already claimed by the tick. */
export async function deliverWeekly(p: Pending, deps: WeeklyDeps, now = new Date()): Promise<WeeklyResult> {
  const svc = deps.serviceFor(p.uid);
  const k = svc.kit();
  const s = await k.settings();
  const rearm = () => armWeeklyReview(svc, deps.pending, s, now);
  if (s.weekly_review_email === false) return { sent: 0, failed: 0, reason: 'weekly review email is off' };
  const win = reviewWindow(s.timezone, now);
  if (!win.open) return { sent: 0, failed: 0, reason: win.reason, continued: await rearm() };
  // Free gets none. Not re-armed: Pro starting (webhook), the next entry or a settings change arms it again.
  if (!(await deps.isPro(p.uid))) return { sent: 0, failed: 0, reason: 'not Pro' };
  if (!(await k.store.getAim())) return { sent: 0, failed: 0, reason: 'no aim set', continued: await rearm() };
  if (!deps.key) return { sent: 0, failed: 0, reason: 'no unsubscribe key on this server (AIMYEAR_SOCIAL_KEY or AIMYEAR_UNSUBSCRIBE_KEY)', continued: await rearm() };
  const to = await deps.emailOf(p.uid);
  if (!to) return { sent: 0, failed: 0, reason: 'the account has no email', continued: await rearm() };
  const prev = await k.store.getEmail(win.week);
  if (prev && prev.status !== 'failed') return { sent: 0, failed: 0, reason: `week of ${win.week} already ${prev.status}`, continued: await rearm() };
  const attempt_at = now.toISOString();
  await k.store.saveEmail({ week: win.week, status: 'sending', attempt_at });
  let mail;
  const link = unsubscribeUrl(deps.baseUrl, deps.key, p.uid);
  try {
    const r = await svc.getReview({ period: 'week' }) as unknown as { result: string; speak: string; facts: Facts; verdict: Verdict | null };
    if (r.result !== 'done') throw new Error(r.result);
    mail = renderWeekly(r, link);
  } catch (e) {
    await k.store.saveEmail({ week: win.week, status: 'failed', attempt_at, error: `compose: ${(e as Error).message}`.slice(0, 300) });
    return { sent: 0, failed: 1, reason: 'could not write the review', continued: await rearm() };
  }
  try {
    const { messageId } = await deps.sender.send({ to, from: deps.from, subject: mail.subject, text: mail.text, html: mail.html, headers: { 'List-Unsubscribe': `<${link}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } });
    await k.store.saveEmail({ week: win.week, status: 'sent', attempt_at, sent_at: new Date().toISOString(), message_id: messageId });
    return { sent: 1, failed: 0, continued: await rearm() };
  } catch (e) {
    await k.store.saveEmail({ week: win.week, status: 'failed', attempt_at, error: String((e as Error).name ?? 'error').slice(0, 100) });
    const retry = new Date(now.getTime() + RETRY_MS);
    if (reviewWindow(s.timezone, retry).open) {
      await deps.pending.save({ ...p, due_at: retry.toISOString() });
      return { sent: 0, failed: 1, reason: 'the email service refused it; trying again', continued: retry.toISOString() };
    }
    return { sent: 0, failed: 1, reason: 'the email service refused it', continued: await rearm() };
  }
}
