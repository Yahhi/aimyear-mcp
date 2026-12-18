/**
 * v4's Firestore layout: a new root, the old collections untouched (proposals/backend-redesign.md,
 * "Data model"). No reads from or writes to the old users/{uid}/... layout.
 *
 * Firestore paths alternate collection/document, so "v4/users/{uid}" needs a document between
 * v4 and users: the root is v4/{env}, default v4/main (AIMYEAR_V4_ROOT). Per person:
 *
 *   {root}/users/{uid}                   the person's own document: onboarding_ai_used, nudge_date,
 *                                        free_week (src/v4/free-week.ts), late_verdict_at
 *   {root}/users/{uid}/settings/main     V4Settings
 *   {root}/users/{uid}/aim/main          V4Aim
 *   {root}/users/{uid}/path/main         Path: tracks, stages and steps in one document, so
 *                                        set_path replaces it at once (a person's path is small)
 *   {root}/users/{uid}/progress/{id}     Progress: values of the aim and of countable stages
 *   {root}/users/{uid}/vault/{id}        VaultItem: ideas, people, decisions, notes
 *   {root}/users/{uid}/entries/{id}      Entry
 *   {root}/users/{uid}/timer/main        Timer
 *   {root}/users/{uid}/plans/{date}      DayPlan
 *   {root}/users/{uid}/routines/main     { list: Routine[] }
 *   {root}/users/{uid}/social/{network}  SocialAccount (sealed login)
 *   {root}/users/{uid}/posts/{id}        PostRecord
 *   {root}/users/{uid}/auto_posts/{id}   V4AutoPost
 *   {root}/users/{uid}/emails/{week}     ReviewEmail (src/v4/weekly.ts)
 *   {root}/users/{uid}/pro/main          ProStatus (src/v4/pro.ts)
 *   {root}/pending/{id}                  Pending (src/v4/pending.ts), for /tick
 *   {root}/users/{uid}/reviews/{id}      Verdict: the day's (id = date) and the week's (week-<monday>)
 *   {root}/users/{uid}/shape/week        WeekShape
 *   {root}/users/{uid}/day_shapes/{date} DayShape
 *   {root}/users/{uid}/gate_cache/main   the gate's recent decisions (src/v4/gate/cache.ts)
 *   {root}/gate_log/{id}                 every gate decision (src/v4/gate/log.ts)
 *   {root}/styles/{id}                   working styles (ours)
 */
import type { Firestore } from 'firebase-admin/firestore';
import type { StyleSource, StyleDoc } from './styles.js';
import { EMPTY_PATH, type DayShape, type Entry, type Path, type Progress, type RunningSession, type PausedSession, ranMs, type Timer, type V4Aim, type V4Settings, type V4Step, type VaultItem, type Verdict, type WeekShape, type DayPlan, type Routine, type V4AutoPost, type ReviewEmail } from './types.js';
import type { PostRecord, SocialAccount } from '../types.js';
import type { DevicePatch, V4Device } from './push.js';
import { openStepsForJudging } from './path.js';
import type { FreeWeekStart } from './free-week.js';

export const v4Root = (env: NodeJS.ProcessEnv = process.env) => (env.AIMYEAR_V4_ROOT ?? 'v4/main').replace(/^\/+|\/+$/g, '');

export interface V4Store {
  readonly uid: string;
  getSettings(): Promise<V4Settings | null>;
  saveSettings(s: V4Settings): Promise<void>;
  getAim(): Promise<V4Aim | null>;
  saveAim(a: V4Aim): Promise<void>;
  getPath(): Promise<Path>;
  savePath(p: Path): Promise<void>;
  /** The open steps of each track's current stage, in order: what an entry can belong to. */
  getOpenSteps(): Promise<V4Step[]>;
  saveProgress(p: Progress): Promise<void>;
  /** Values of one target ("aim" or a stage id), or of all, oldest first. */
  listProgress(target?: string): Promise<Progress[]>;
  getVaultItem(id: string): Promise<VaultItem | null>;
  saveVaultItem(v: VaultItem): Promise<void>;
  deleteVaultItem(id: string): Promise<void>;
  /** The whole vault (a person's vault is small; search runs in memory). */
  listVault(): Promise<VaultItem[]>;
  getEntry(id: string): Promise<Entry | null>;
  saveEntry(e: Entry): Promise<void>;
  deleteEntry(id: string): Promise<void>;
  /** Entries whose local date is within [from, to], oldest first. */
  listEntries(from: string, to: string): Promise<Entry[]>;
  getTimer(): Promise<Timer>;
  /** Adds a running session unless one with the same words runs already (then returns it). Atomic. */
  startSession(s: RunningSession, now: string): Promise<{ started: boolean; session: RunningSession }>;
  /** Removes a running or paused session and saves its entry (or nothing, under the minimum) in one step. false: it is gone already. */
  stopSession(id: string, entry: Entry | null, now: string): Promise<boolean>;
  /** Stops the clock of a running session and keeps it as paused (rule timer.pause). null: it does not run. Atomic. */
  pauseSession(id: string, now: string): Promise<PausedSession | null>;
  /** Runs a paused session again from now. null: it is not paused. Atomic. */
  resumeSession(id: string, now: string): Promise<RunningSession | null>;
  getPlan(date: string): Promise<DayPlan | null>;
  savePlan(p: DayPlan): Promise<void>;
  listPlans(from: string, to: string): Promise<DayPlan[]>;
  getRoutines(): Promise<Routine[]>;
  saveRoutines(list: Routine[]): Promise<void>;
  listSocial(): Promise<SocialAccount[]>;
  saveSocial(a: SocialAccount): Promise<void>;
  deleteSocial(network: string): Promise<void>;
  getPost(id: string): Promise<PostRecord | null>;
  savePost(p: PostRecord): Promise<void>;
  listPosts(date: string): Promise<PostRecord[]>;
  getAutoPost(id: string): Promise<V4AutoPost | null>;
  saveAutoPost(a: V4AutoPost): Promise<void>;
  listAutoPosts(sinceIso: string): Promise<V4AutoPost[]>;
  getEmail(week: string): Promise<ReviewEmail | null>;
  saveEmail(e: ReviewEmail): Promise<void>;
  getReview(id: string): Promise<Verdict | null>;
  saveReview(v: Verdict): Promise<void>;
  getWeekShape(): Promise<WeekShape | null>;
  saveWeekShape(w: WeekShape): Promise<void>;
  getDayShape(date: string): Promise<DayShape | null>;
  saveDayShape(d: DayShape): Promise<void>;
  /**
   * The onboarding AI allowance (docs/pricing.md): takes one reasoned answer if fewer than
   * `limit` were taken, atomically. The count lives on the person's own document.
   */
  takeOnboardingAi(limit: number): Promise<{ taken: boolean; used: number }>;
  /** The free first week (src/v4/free-week.ts), or null before it started. */
  getFreeWeek(): Promise<FreeWeekStart | null>;
  /** Starts the free week unless it started already, atomically: the one on record is answered. */
  startFreeWeek(w: FreeWeekStart): Promise<{ started: boolean; week: FreeWeekStart }>;
  /** The one free first-week verdict after the week (service.ts firstWeekReview): true, and marked, the first time only. Atomic. */
  takeLateVerdict(at: string): Promise<boolean>;
  /** The devices the app registered for pushes (src/v4/push.ts). */
  listDevices(): Promise<V4Device[]>;
  /** Writes only the fields given (a merge): two reports at once must not undo each other. */
  saveDevice(d: DevicePatch): Promise<void>;
  deleteDevice(id: string): Promise<void>;
  /** One nudge a day (docs/notifications.md): true, and marked, if none was sent on this local date. Atomic. */
  takeNudge(date: string): Promise<boolean>;
  /** One message of the app's chat (src/v4/chat.ts) on this local date, up to `limit` a day. Atomic. */
  takeChatTurn(date: string, limit: number): Promise<{ taken: boolean; used: number }>;
}

export const EMPTY_TIMER = (): Timer => ({ running: [], started_at: null, updated_at: '' });

/** The timer without session `id`, running or paused. started_at is when the clock started for what runs now. */
export function timerWithout(t: Timer, id: string, now: string): Timer {
  const running = t.running.filter(r => r.id !== id);
  const paused = (t.paused ?? []).filter(r => r.id !== id);
  return { running, paused, started_at: running.length ? t.started_at : null, updated_at: now };
}

/** Session `id` moved from running to paused, with the time it ran so far. null: it does not run. */
export function pausedTimer(t: Timer, id: string, now: string): { timer: Timer; session: PausedSession } | null {
  const s = t.running.find(r => r.id === id);
  if (!s) return null;
  const session: PausedSession = { ...s, ran_ms: ranMs(s, Date.parse(now)), paused_at: now };
  delete session.resumed_at;
  const running = t.running.filter(r => r.id !== id);
  return { timer: { running, paused: [...(t.paused ?? []), session], started_at: running.length ? t.started_at : null, updated_at: now }, session };
}

/** Paused session `id` running again from now. null: it is not paused. */
export function resumedTimer(t: Timer, id: string, now: string): { timer: Timer; session: RunningSession } | null {
  const p = (t.paused ?? []).find(r => r.id === id);
  if (!p) return null;
  const { paused_at: _p, ...rest } = p;
  const session: RunningSession = { ...rest, resumed_at: now };
  return { timer: { running: [...t.running, session], paused: (t.paused ?? []).filter(r => r.id !== id), started_at: t.started_at ?? now, updated_at: now }, session };
}
const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const sameWords = (a: string, b: string) => a.replace(/\s+/g, ' ').trim().toLowerCase() === b.replace(/\s+/g, ' ').trim().toLowerCase();

export class FirestoreV4Store implements V4Store {
  constructor(readonly uid: string, private db: Firestore, private root = v4Root()) {}
  private user() { return this.db.doc(`${this.root}/users/${this.uid}`); }
  private one<T>(col: string, id: string) { return this.user().collection(col).doc(id) as FirebaseFirestore.DocumentReference<T>; }

  async listDevices() { return (await this.user().collection('devices').get()).docs.map(d => d.data() as V4Device); }
  async saveDevice(d: DevicePatch) { await this.one('devices', d.id).set(plain(d), { merge: true }); }
  async deleteDevice(id: string) { await this.one('devices', id).delete(); }
  async takeNudge(date: string) {
    return this.db.runTransaction(async tx => {
      const ref = this.user();
      if ((await tx.get(ref)).get('nudge_date') === date) return false;
      tx.set(ref, { nudge_date: date }, { merge: true });
      return true;
    });
  }

  async takeChatTurn(date: string, limit: number) {
    return this.db.runTransaction(async tx => {
      const ref = this.user();
      const cur = (await tx.get(ref)).get('chat_turns') as { date?: string; used?: number } | undefined;
      const used = cur?.date === date ? Number(cur.used ?? 0) || 0 : 0;
      if (used >= limit) return { taken: false, used };
      tx.set(ref, { chat_turns: { date, used: used + 1 } }, { merge: true });
      return { taken: true, used: used + 1 };
    });
  }

  async takeOnboardingAi(limit: number) {
    return this.db.runTransaction(async tx => {
      const ref = this.user();
      const used = Number((await tx.get(ref)).get('onboarding_ai_used') ?? 0) || 0;
      if (used >= limit) return { taken: false, used };
      tx.set(ref, { onboarding_ai_used: used + 1 }, { merge: true });
      return { taken: true, used: used + 1 };
    });
  }

  async getFreeWeek() { return ((await this.user().get()).get('free_week') as FreeWeekStart | undefined) ?? null; }
  async startFreeWeek(w: FreeWeekStart) {
    return this.db.runTransaction(async tx => {
      const ref = this.user();
      const cur = (await tx.get(ref)).get('free_week') as FreeWeekStart | undefined;
      if (cur?.started_at) return { started: false, week: cur };
      tx.set(ref, { free_week: plain(w) }, { merge: true });
      return { started: true, week: w };
    });
  }

  async takeLateVerdict(at: string) {
    return this.db.runTransaction(async tx => {
      const ref = this.user();
      if ((await tx.get(ref)).get('late_verdict_at')) return false;
      tx.set(ref, { late_verdict_at: at }, { merge: true });
      return true;
    });
  }

  async getSettings() { return ((await this.one<V4Settings>('settings', 'main').get()).data() ?? null); }
  async saveSettings(s: V4Settings) { await this.one('settings', 'main').set(plain(s)); }
  async getAim() { return ((await this.one<V4Aim>('aim', 'main').get()).data() ?? null); }
  async saveAim(a: V4Aim) { await this.one('aim', 'main').set(plain(a)); }
  async getPath() { return ((await this.one<Path>('path', 'main').get()).data() ?? EMPTY_PATH()); }
  async savePath(p: Path) { await this.one('path', 'main').set(plain(p)); }
  async getOpenSteps() { return openStepsForJudging(await this.getPath()); }
  async saveProgress(p: Progress) { await this.one('progress', p.id).set(plain(p)); }
  async listProgress(target?: string) {
    const col = this.user().collection('progress');
    const snap = await (target ? col.where('target', '==', target) : col).get();
    return snap.docs.map(d => d.data() as Progress).sort((a, b) => a.date.localeCompare(b.date) || a.at.localeCompare(b.at));
  }
  async getVaultItem(id: string) { return ((await this.one<VaultItem>('vault', id).get()).data() ?? null); }
  async saveVaultItem(v: VaultItem) { await this.one('vault', v.id).set(plain(v)); }
  async deleteVaultItem(id: string) { await this.one('vault', id).delete(); }
  async listVault() { return (await this.user().collection('vault').get()).docs.map(d => d.data() as VaultItem); }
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
      const paused = t.paused ?? [];
      if (!t.running.some(r => r.id === id) && !paused.some(r => r.id === id)) return false;
      tx.set(ref, plain(timerWithout(t, id, now)));
      // The entry's id is the session's: a retried stop writes the same document once.
      if (entry) tx.set(this.one('entries', entry.id), plain(entry));
      return true;
    });
  }
  async pauseSession(id: string, now: string) {
    const ref = this.one<Timer>('timer', 'main');
    return this.db.runTransaction(async tx => {
      const t = (await tx.get(ref)).data() ?? EMPTY_TIMER();
      const out = pausedTimer(t, id, now);
      if (!out) return null;
      tx.set(ref, plain(out.timer));
      return out.session;
    });
  }
  async resumeSession(id: string, now: string) {
    const ref = this.one<Timer>('timer', 'main');
    return this.db.runTransaction(async tx => {
      const t = (await tx.get(ref)).data() ?? EMPTY_TIMER();
      const out = resumedTimer(t, id, now);
      if (!out) return null;
      tx.set(ref, plain(out.timer));
      return out.session;
    });
  }
  async getPlan(date: string) { return ((await this.one<DayPlan>('plans', date).get()).data() ?? null); }
  async savePlan(p: DayPlan) { await this.one('plans', p.date).set(plain(p)); }
  async listPlans(from: string, to: string) {
    const snap = await this.user().collection('plans').where('date', '>=', from).where('date', '<=', to).get();
    return snap.docs.map(d => d.data() as DayPlan).sort((a, b) => a.date.localeCompare(b.date));
  }
  async getRoutines() { return (((await this.one<{ list: Routine[] }>('routines', 'main').get()).data())?.list ?? []); }
  async saveRoutines(list: Routine[]) { await this.one('routines', 'main').set(plain({ list })); }
  async listSocial() { return (await this.user().collection('social').get()).docs.map(d => d.data() as SocialAccount); }
  async saveSocial(a: SocialAccount) { await this.one('social', a.network).set(plain(a)); }
  async deleteSocial(network: string) { await this.one('social', network).delete(); }
  async getPost(id: string) { return ((await this.one<PostRecord>('posts', id).get()).data() ?? null); }
  async savePost(p: PostRecord) { await this.one('posts', p.id).set(plain(p)); }
  async listPosts(date: string) { return (await this.user().collection('posts').where('date', '==', date).get()).docs.map(d => d.data() as PostRecord); }
  async getAutoPost(id: string) { return ((await this.one<V4AutoPost>('auto_posts', id).get()).data() ?? null); }
  async saveAutoPost(a: V4AutoPost) { await this.one('auto_posts', a.id).set(plain(a)); }
  async listAutoPosts(sinceIso: string) {
    const snap = await this.user().collection('auto_posts').where('created_at', '>=', sinceIso).get();
    return snap.docs.map(d => d.data() as V4AutoPost).sort((a, b) => b.created_at.localeCompare(a.created_at));
  }
  async getEmail(week: string) { return ((await this.one<ReviewEmail>('emails', week).get()).data() ?? null); }
  async saveEmail(e: ReviewEmail) { await this.one('emails', e.week).set(plain(e)); }
  async getReview(id: string) { return ((await this.one<Verdict>('reviews', id).get()).data() ?? null); }
  async saveReview(v: Verdict) { await this.one('reviews', v.id).set(plain(v)); }
  async getWeekShape() { return ((await this.one<WeekShape>('shape', 'week').get()).data() ?? null); }
  async saveWeekShape(w: WeekShape) { await this.one('shape', 'week').set(plain(w)); }
  async getDayShape(date: string) { return ((await this.one<DayShape>('day_shapes', date).get()).data() ?? null); }
  async saveDayShape(d: DayShape) { await this.one('day_shapes', d.date).set(plain(d)); }
}

/** Working styles, ours: {root}/styles/{id}. Read only when styles are switched on. */
export function firestoreStyles(db: Firestore, root = v4Root()): StyleSource {
  return { async get(id) { return ((await db.doc(`${root}/styles/${id}`).get()).data() as StyleDoc | undefined) ?? null; } };
}
