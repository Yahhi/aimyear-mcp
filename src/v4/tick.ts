/**
 * What /tick/:token runs on the v4 service, every minute (Cloud Scheduler, as for the current
 * service): the due documents of the v4 pending queue (src/v4/pending.ts), each claimed before
 * it runs: automatic WIP todos (src/v4/posting.ts) and weekly review emails (src/v4/weekly.ts).
 * The problems.dev outbox is drained next to it (src/v4/http.ts).
 */
import type { PendingQueue } from './pending.js';
import { V4Posting, type PostingDeps } from './posting.js';
import type { V4Service } from './service.js';
import { deliverWeekly, type WeeklyDeps } from './weekly.js';

/** At most this many due documents per tick; the rest wait a minute. */
export const TICK_LIMIT = 50;

export interface TickDeps {
  pending: PendingQueue;
  serviceFor: (uid: string) => V4Service;
  posting: PostingDeps;
  /** Made only when a weekly review is due (it builds the SES sender). */
  weekly: () => WeeklyDeps;
}

export interface TickResult { auto_posts: { posted: number; failed: number; skipped: number }; reviews: { sent: number; failed: number; skipped: number }; errors: number }

export async function v4Tick(deps: TickDeps, now = new Date()): Promise<TickResult> {
  const out: TickResult = { auto_posts: { posted: 0, failed: 0, skipped: 0 }, reviews: { sent: 0, failed: 0, skipped: 0 }, errors: 0 };
  const due = await deps.pending.claimDue(now.toISOString(), TICK_LIMIT);
  for (const p of due) {
    try {
      if (p.kind === 'auto_post') {
        const svc = deps.serviceFor(p.uid);
        const x = await svc.kit().store.getAutoPost(p.ref);
        if (!x || x.status !== 'queued') { out.auto_posts.skipped++; continue; }
        const r = await new V4Posting(svc, deps.posting).send(x);
        out.auto_posts[r.status === 'posted' ? 'posted' : r.status === 'failed' ? 'failed' : 'skipped']++;
      } else {
        const r = await deliverWeekly(p, deps.weekly(), now);
        if (r.sent) out.reviews.sent++; else if (r.failed) out.reviews.failed++; else out.reviews.skipped++;
        if (r.reason) console.log(JSON.stringify({ severity: 'INFO', evt: 'v4_weekly_review', uid: p.uid, reason: r.reason }));
      }
    } catch (e) {
      out.errors++;
      console.error(`[v4 tick] ${p.kind} failed`, (e as Error).name, (e as Error).message?.slice(0, 200));
    }
  }
  return out;
}
