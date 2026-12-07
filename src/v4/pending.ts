/**
 * The v4 queue that /tick drains (src/v4/tick.ts): one document per thing due at a time, at
 * {root}/pending/{id}, across people. Kinds: an automatic WIP todo (auto_post) and the weekly
 * review email (weekly_review). A tick claims a due document in a transaction before running
 * it, so two overlapping ticks never run the same one twice.
 */
import type { Firestore } from 'firebase-admin/firestore';
import { v4Root } from './store.js';

/** auto_post, weekly_review; and the pushes (src/v4/push.ts): standup (the timer's reminders), morning, sunday_verdict. */
export type PendingKind = 'auto_post' | 'weekly_review' | 'standup' | 'morning' | 'sunday_verdict';
export interface Pending { id: string; uid: string; kind: PendingKind; ref: string; due_at: string }

export interface PendingQueue {
  save(p: Pending): Promise<void>;
  get(id: string): Promise<Pending | null>;
  remove(id: string): Promise<void>;
  /** Up to `limit` due ones, claimed (removed) for this tick. */
  claimDue(nowIso: string, limit: number): Promise<Pending[]>;
}

export const autoPendingId = (uid: string, id: string) => `auto-post-${uid}-${id}`;
export const reviewPendingId = (uid: string) => `weekly-review-${uid}`;

export function firestorePending(db: () => Firestore, root = v4Root()): PendingQueue {
  const col = () => db().collection(`${root}/pending`);
  return {
    async save(p) { await col().doc(p.id).set({ ...p }); },
    async get(id) { return ((await col().doc(id).get()).data() as Pending | undefined) ?? null; },
    async remove(id) { await col().doc(id).delete(); },
    async claimDue(nowIso, limit) {
      const snap = await col().where('due_at', '<=', nowIso).orderBy('due_at').limit(limit).get();
      const out: Pending[] = [];
      for (const d of snap.docs) {
        const claimed = await db().runTransaction(async tx => {
          const cur = await tx.get(d.ref);
          if (!cur.exists || (cur.data() as Pending).due_at !== (d.data() as Pending).due_at) return false;
          tx.delete(d.ref);
          return true;
        });
        if (claimed) out.push(d.data() as Pending);
      }
      return out;
    },
  };
}

export class MemoryPending implements PendingQueue {
  items = new Map<string, Pending>();
  async save(p: Pending) { this.items.set(p.id, { ...p }); }
  async get(id: string) { return this.items.get(id) ?? null; }
  async remove(id: string) { this.items.delete(id); }
  async claimDue(nowIso: string, limit: number) {
    const due = [...this.items.values()].filter(p => p.due_at <= nowIso).sort((a, b) => a.due_at.localeCompare(b.due_at)).slice(0, limit);
    for (const p of due) this.items.delete(p.id);
    return due;
  }
}
