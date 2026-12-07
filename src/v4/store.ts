/**
 * v4's Firestore layout: a new root, the old collections untouched (proposals/backend-redesign.md,
 * "Data model"). No reads from or writes to the old users/{uid}/... layout.
 *
 * Firestore paths alternate collection/document, so "v4/users/{uid}" needs a document between
 * v4 and users: the root is v4/{env}, default v4/main (AIMYEAR_V4_ROOT). Per person:
 *
 *   {root}/users/{uid}/settings/main     V4Settings
 *   {root}/users/{uid}/aim/main          V4Aim (written from step 2)
 *   {root}/users/{uid}/steps/{id}        V4Step (written from step 2)
 *   {root}/users/{uid}/entries/{id}      Entry
 *   {root}/users/{uid}/timer/main        Timer
 *   {root}/users/{uid}/shape/week        WeekShape
 *   {root}/users/{uid}/day_shapes/{date} DayShape
 *   {root}/gate_log/{id}                 every gate decision (src/v4/gate/log.ts)
 *   {root}/styles/{id}                   working styles (ours)
 */
import type { Firestore } from 'firebase-admin/firestore';
import type { StyleSource, StyleDoc } from './styles.js';
import type { DayShape, Entry, RunningSession, Timer, V4Aim, V4Settings, V4Step, WeekShape } from './types.js';

export const v4Root = (env: NodeJS.ProcessEnv = process.env) => (env.AIMYEAR_V4_ROOT ?? 'v4/main').replace(/^\/+|\/+$/g, '');

export interface V4Store {
  readonly uid: string;
  getSettings(): Promise<V4Settings | null>;
  saveSettings(s: V4Settings): Promise<void>;
  getAim(): Promise<V4Aim | null>;
  /** Open steps of the path (todo or doing), in order. Empty until step 2 writes the path. */
  getOpenSteps(): Promise<V4Step[]>;
  getEntry(id: string): Promise<Entry | null>;
  saveEntry(e: Entry): Promise<void>;
  deleteEntry(id: string): Promise<void>;
  /** Entries whose local date is within [from, to], oldest first. */
  listEntries(from: string, to: string): Promise<Entry[]>;
  getTimer(): Promise<Timer>;
  /** Adds a running session unless one with the same words runs already (then returns it). Atomic. */
  startSession(s: RunningSession, now: string): Promise<{ started: boolean; session: RunningSession }>;
  /** Removes a running session and saves its entry (or nothing, under the minimum) in one step. false: it no longer runs. */
  stopSession(id: string, entry: Entry | null, now: string): Promise<boolean>;
  getWeekShape(): Promise<WeekShape | null>;
  saveWeekShape(w: WeekShape): Promise<void>;
  getDayShape(date: string): Promise<DayShape | null>;
  saveDayShape(d: DayShape): Promise<void>;
}

export const EMPTY_TIMER = (): Timer => ({ running: [], started_at: null, updated_at: '' });
const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const sameWords = (a: string, b: string) => a.replace(/\s+/g, ' ').trim().toLowerCase() === b.replace(/\s+/g, ' ').trim().toLowerCase();

export class FirestoreV4Store implements V4Store {
  constructor(readonly uid: string, private db: Firestore, private root = v4Root()) {}
  private user() { return this.db.doc(`${this.root}/users/${this.uid}`); }
  private one<T>(col: string, id: string) { return this.user().collection(col).doc(id) as FirebaseFirestore.DocumentReference<T>; }

  async getSettings() { return ((await this.one<V4Settings>('settings', 'main').get()).data() ?? null); }
  async saveSettings(s: V4Settings) { await this.one('settings', 'main').set(plain(s)); }
  async getAim() { return ((await this.one<V4Aim>('aim', 'main').get()).data() ?? null); }
  async getOpenSteps() {
    const snap = await this.user().collection('steps').where('status', 'in', ['todo', 'doing']).get();
    return snap.docs.map(d => d.data() as V4Step & { order?: number }).sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  }
  async getEntry(id: string) { return ((await this.one<Entry>('entries', id).get()).data() ?? null); }
  async saveEntry(e: Entry) { await this.one('entries', e.id).set(plain(e)); }
  async deleteEntry(id: string) { await this.one('entries', id).delete(); }
  async listEntries(from: string, to: string) {
    const snap = await this.user().collection('entries').where('date', '>=', from).where('date', '<=', to).get();
    return snap.docs.map(d => d.data() as Entry).sort((a, b) => a.at.localeCompare(b.at));
  }
  async getTimer() { return ((await this.one<Timer>('timer', 'main').get()).data() ?? EMPTY_TIMER()); }
  async startSession(s: RunningSession, now: string) {
    const ref = this.one<Timer>('timer', 'main');
    return this.db.runTransaction(async tx => {
      const t = (await tx.get(ref)).data() ?? EMPTY_TIMER();
      const same = t.running.find(r => sameWords(r.what, s.what));
      if (same) return { started: false, session: same };
      const next: Timer = { running: [...t.running, s], started_at: t.started_at ?? s.started_at, updated_at: now };
      tx.set(ref, plain(next));
      return { started: true, session: s };
    });
  }
  async stopSession(id: string, entry: Entry | null, now: string) {
    const ref = this.one<Timer>('timer', 'main');
    return this.db.runTransaction(async tx => {
      const t = (await tx.get(ref)).data() ?? EMPTY_TIMER();
      if (!t.running.some(r => r.id === id)) return false;
      const running = t.running.filter(r => r.id !== id);
      tx.set(ref, plain({ running, started_at: running.length ? t.started_at : null, updated_at: now }));
      // The entry's id is the session's: a retried stop writes the same document once.
      if (entry) tx.set(this.one('entries', entry.id), plain(entry));
      return true;
    });
  }
  async getWeekShape() { return ((await this.one<WeekShape>('shape', 'week').get()).data() ?? null); }
  async saveWeekShape(w: WeekShape) { await this.one('shape', 'week').set(plain(w)); }
  async getDayShape(date: string) { return ((await this.one<DayShape>('day_shapes', date).get()).data() ?? null); }
  async saveDayShape(d: DayShape) { await this.one('day_shapes', d.date).set(plain(d)); }
}

/** Working styles, ours: {root}/styles/{id}. Read only when styles are switched on. */
export function firestoreStyles(db: Firestore, root = v4Root()): StyleSource {
  return { async get(id) { return ((await db.doc(`${root}/styles/${id}`).get()).data() as StyleDoc | undefined) ?? null; } };
}
