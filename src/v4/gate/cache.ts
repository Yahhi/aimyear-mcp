/**
 * Same text, same answer: the gate's model decisions, remembered per account for a day.
 *
 * The model levels (JEV's confidences near the threshold, Haiku sampling) can answer the same
 * write differently on a retry: one entry passed in one take and got needs_changes in the next.
 * So once a write has been settled by a model level, the same write gets the same decision
 * until the entry expires. The key is the rules version, the kind of write, the write
 * normalized (case and spaces; for an entry its words, kind, project and area, not its time)
 * and the aim (its words and numbers, not its current value). A new rules version or a changed
 * aim asks again. The code level still runs every time (duplicates, ranges, the clock), and a
 * write nobody could judge is never cached.
 *
 * Stored in one small document per person, {root}/users/{uid}/gate_cache/main, at most
 * MAX_ENTRIES decisions, each for TTL_MS; deleting the account deletes it.
 */
import { createHash } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import type { Reply } from '../envelope.js';
import type { JudgedBy, V4Aim } from '../types.js';
import type { Answers } from './gate.js';
import type { Level } from './log.js';

export const TTL_MS = 24 * 3600_000;
export const MAX_ENTRIES = 50;

/** A settled model decision: the answers that saved the write, or the reply that stopped it. */
export type CachedDecision =
  | { kind: 'passed'; level: Level; answers: Answers; rationale: string | null; judged_by: JudgedBy; broken: string[] }
  | { kind: 'stopped'; level: Level; reply: Reply; broken: string[] };

export interface GateCache {
  get(uid: string, key: string, now: Date): Promise<CachedDecision | null>;
  put(uid: string, key: string, d: CachedDecision, now: Date): Promise<void>;
}

const norm = (x: unknown): unknown =>
  typeof x === 'string' ? x.replace(/\s+/g, ' ').trim().toLowerCase()
    : Array.isArray(x) ? x.map(norm)
      : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x as object).sort().map(k => [k, norm((x as Record<string, unknown>)[k])]))
        : x ?? null;

/** The aim as judged: what it is, not how far it has come. */
const aimKey = (a: V4Aim | null) => a ? { kind: a.kind, title: a.title, metric: a.metric ?? null, baseline: a.baseline ?? null, target: a.target ?? null, deadline: a.deadline, why: a.why ?? null, area: a.area ?? null } : null;

export function cacheKey(rulesVersion: string, kind: string, write: unknown, aim: V4Aim | null): string {
  return createHash('sha256').update(JSON.stringify([rulesVersion, kind, norm(write), norm(aimKey(aim))])).digest('hex').slice(0, 32);
}

interface Stored { at: string; exp: string; d: CachedDecision }

/** Keeps the newest MAX_ENTRIES unexpired decisions. */
function prune(map: Record<string, Stored>, now: Date): Record<string, Stored> {
  const live = Object.entries(map).filter(([, v]) => Date.parse(v.exp) > now.getTime());
  live.sort((a, b) => b[1].at.localeCompare(a[1].at));
  return Object.fromEntries(live.slice(0, MAX_ENTRIES));
}

export class MemoryGateCache implements GateCache {
  readonly byUid = new Map<string, Record<string, Stored>>();
  async get(uid: string, key: string, now: Date) {
    const v = this.byUid.get(uid)?.[key];
    return v && Date.parse(v.exp) > now.getTime() ? structuredClone(v.d) : null;
  }
  async put(uid: string, key: string, d: CachedDecision, now: Date) {
    const map = { ...(this.byUid.get(uid) ?? {}), [key]: { at: now.toISOString(), exp: new Date(now.getTime() + TTL_MS).toISOString(), d: structuredClone(d) } };
    this.byUid.set(uid, prune(map, now));
  }
}

export function firestoreGateCache(db: () => Firestore, root: string): GateCache {
  const doc = (uid: string) => db().doc(`${root}/users/${uid}/gate_cache/main`);
  return {
    async get(uid, key, now) {
      const v = ((await doc(uid).get()).get('entries') as Record<string, Stored> | undefined)?.[key];
      return v && Date.parse(v.exp) > now.getTime() ? v.d : null;
    },
    async put(uid, key, d, now) {
      // No transaction: two writes at once may drop one remembered decision, never a record.
      const ref = doc(uid);
      const cur = ((await ref.get()).get('entries') as Record<string, Stored> | undefined) ?? {};
      const entries = prune({ ...cur, [key]: { at: now.toISOString(), exp: new Date(now.getTime() + TTL_MS).toISOString(), d: JSON.parse(JSON.stringify(d)) } }, now);
      await ref.set({ entries });
    },
  };
}
