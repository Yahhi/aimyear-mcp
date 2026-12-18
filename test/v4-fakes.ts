import type { DevicePatch, V4Device } from '../src/v4/push.js';
/** In-memory stand-ins for the v4 tests: the store, JEV and the Claude reviewer. No network, no Firestore. */
import { Gate } from '../src/v4/gate/gate.js';
import type { Answer, Decider, Decision, Questions } from '../src/v4/gate/jev.js';
import type { ModelAnswer, ModelCall, Reviewer } from '../src/v4/gate/claude.js';
import { MemoryGateLog } from '../src/v4/gate/log.js';
import type { GateCache } from '../src/v4/gate/cache.js';
import { rules } from '../src/v4/rules.js';
import { V4Service, type ServiceDeps } from '../src/v4/service.js';
import { EMPTY_TIMER, pausedTimer, resumedTimer, timerWithout, type V4Store } from '../src/v4/store.js';
import { EMPTY_PATH, type DayShape, type Entry, type Path, type Progress, type RunningSession, type Step, type Timer, type V4Aim, type V4Settings, type VaultItem, type Verdict, type WeekShape, type DayPlan, type Routine, type V4AutoPost, type ReviewEmail } from '../src/v4/types.js';
import type { PostRecord, SocialAccount } from '../src/types.js';
import { openStepsForJudging } from '../src/v4/path.js';
import type { StyleDoc, StyleSource } from '../src/v4/styles.js';
import type { FreeWeekStart } from '../src/v4/free-week.js';

export class MemoryV4Store implements V4Store {
  readonly uid = 'u1';
  settings: V4Settings | null = null;
  aim: V4Aim | null = null;
  path: Path = EMPTY_PATH();
  progress = new Map<string, Progress>();
  entries = new Map<string, Entry>();
  vault = new Map<string, VaultItem>();
  reviews = new Map<string, Verdict>();
  plans = new Map<string, DayPlan>();
  social = new Map<string, SocialAccount>();
  posts = new Map<string, PostRecord>();
  autoPosts = new Map<string, V4AutoPost>();
  emails = new Map<string, ReviewEmail>();
  routines: Routine[] = [];
  timer: Timer = EMPTY_TIMER();
  week: WeekShape | null = null;
  days = new Map<string, DayShape>();
  onboardingAiUsed = 0;
  devices = new Map<string, V4Device>();
  nudgeDate: string | null = null;
  freeWeek: FreeWeekStart | null = null;
  lateVerdictAt: string | null = null;
  async takeLateVerdict(at: string) { if (this.lateVerdictAt) return false; this.lateVerdictAt = at; return true; }
  async getFreeWeek() { return structuredClone(this.freeWeek); }
  async startFreeWeek(w: FreeWeekStart) {
    if (this.freeWeek) return { started: false, week: structuredClone(this.freeWeek) };
    this.freeWeek = structuredClone(w);
    return { started: true, week: w };
  }
  async listDevices() { return [...this.devices.values()].map(d => structuredClone(d)); }
  async saveDevice(d: DevicePatch) { this.devices.set(d.id, { ...(this.devices.get(d.id) ?? {}), ...structuredClone(d) } as V4Device); }
  async deleteDevice(id: string) { this.devices.delete(id); }
  async takeNudge(date: string) { if (this.nudgeDate === date) return false; this.nudgeDate = date; return true; }
  chatTurns: { date: string; used: number } = { date: '', used: 0 };
  async takeChatTurn(date: string, limit: number) {
    const used = this.chatTurns.date === date ? this.chatTurns.used : 0;
    if (used >= limit) return { taken: false, used };
    this.chatTurns = { date, used: used + 1 };
    return { taken: true, used: used + 1 };
  }
  writes = 0;
  async takeOnboardingAi(limit: number) {
    if (this.onboardingAiUsed >= limit) return { taken: false, used: this.onboardingAiUsed };
    return { taken: true, used: ++this.onboardingAiUsed };
  }
  /** A one-stage path with these steps, for tests about the classifier's step choice. */
  setSteps(list: { id: string; title: string; status: Step['status'] }[]) {
    this.path = { tracks: [], stages: [{ id: 'st1', track: null, title: 'First stage', kind: 'steps', metric: null, target: null, value: null, due: null, status: 'doing', done_note: null, stop_reason: null, ended_at: null }],
      steps: list.map(x => ({ ...x, stage: 'st1', hard: null, done_note: null, stop_reason: null, replaced_by: null, ended_at: null })), updated_at: '' };
  }
  async getSettings() { return structuredClone(this.settings); }
  async saveSettings(s: V4Settings) { this.settings = structuredClone(s); this.writes++; }
  async getAim() { return structuredClone(this.aim); }
  async saveAim(a: V4Aim) { this.aim = structuredClone(a); this.writes++; }
  async getPath() { return structuredClone(this.path); }
  async savePath(p: Path) { this.path = structuredClone(p); this.writes++; }
  async getOpenSteps() { return openStepsForJudging(this.path); }
  async saveProgress(p: Progress) { this.progress.set(p.id, structuredClone(p)); this.writes++; }
  async listProgress(target?: string) { return [...this.progress.values()].filter(p => !target || p.target === target).sort((a, b) => a.date.localeCompare(b.date) || a.at.localeCompare(b.at)).map(p => structuredClone(p)); }
  async getVaultItem(id: string) { const v = this.vault.get(id); return v ? structuredClone(v) : null; }
  async saveVaultItem(v: VaultItem) { this.vault.set(v.id, structuredClone(v)); this.writes++; }
  async deleteVaultItem(id: string) { this.vault.delete(id); this.writes++; }
  async listVault() { return [...this.vault.values()].map(v => structuredClone(v)); }
  async getEntry(id: string) { const e = this.entries.get(id); return e ? structuredClone(e) : null; }
  async saveEntry(e: Entry) { this.entries.set(e.id, structuredClone(e)); this.writes++; }
  async deleteEntry(id: string) { this.entries.delete(id); this.writes++; }
  async listEntries(from: string, to: string) { return [...this.entries.values()].filter(e => e.date >= from && e.date <= to).sort((a, b) => a.at.localeCompare(b.at)).map(e => structuredClone(e)); }
  async getTimer() { return structuredClone(this.timer); }
  async startSession(s: RunningSession, now: string) {
    const same = this.timer.running.find(r => r.what.toLowerCase() === s.what.toLowerCase());
    if (same) return { started: false, session: structuredClone(same) };
    this.timer = { running: [...this.timer.running, structuredClone(s)], started_at: this.timer.started_at ?? s.started_at, updated_at: now };
    this.writes++;
    return { started: true, session: s };
  }
  async stopSession(id: string, entry: Entry | null, now: string) {
    if (!this.timer.running.some(r => r.id === id) && !(this.timer.paused ?? []).some(r => r.id === id)) return false;
    this.timer = timerWithout(this.timer, id, now);
    if (entry) this.entries.set(entry.id, structuredClone(entry));
    this.writes++;
    return true;
  }
  async pauseSession(id: string, now: string) {
    const out = pausedTimer(this.timer, id, now);
    if (!out) return null;
    this.timer = structuredClone(out.timer); this.writes++;
    return structuredClone(out.session);
  }
  async resumeSession(id: string, now: string) {
    const out = resumedTimer(this.timer, id, now);
    if (!out) return null;
    this.timer = structuredClone(out.timer); this.writes++;
    return structuredClone(out.session);
  }
  async getPlan(date: string) { const p = this.plans.get(date); return p ? structuredClone(p) : null; }
  async savePlan(p: DayPlan) { this.plans.set(p.date, structuredClone(p)); this.writes++; }
  async listPlans(from: string, to: string) { return [...this.plans.values()].filter(p => p.date >= from && p.date <= to).sort((a, b) => a.date.localeCompare(b.date)).map(p => structuredClone(p)); }
  async getRoutines() { return structuredClone(this.routines); }
  async saveRoutines(list: Routine[]) { this.routines = structuredClone(list); this.writes++; }
  async listSocial() { return [...this.social.values()].map(a => structuredClone(a)); }
  async saveSocial(a: SocialAccount) { this.social.set(a.network, structuredClone(a)); this.writes++; }
  async deleteSocial(network: string) { this.social.delete(network); this.writes++; }
  async getPost(id: string) { const p = this.posts.get(id); return p ? structuredClone(p) : null; }
  async savePost(p: PostRecord) { this.posts.set(p.id, structuredClone(p)); this.writes++; }
  async listPosts(date: string) { return [...this.posts.values()].filter(p => p.date === date).map(p => structuredClone(p)); }
  async getAutoPost(id: string) { const a = this.autoPosts.get(id); return a ? structuredClone(a) : null; }
  async saveAutoPost(a: V4AutoPost) { this.autoPosts.set(a.id, structuredClone(a)); this.writes++; }
  async listAutoPosts(sinceIso: string) { return [...this.autoPosts.values()].filter(a => a.created_at >= sinceIso).sort((a, b) => b.created_at.localeCompare(a.created_at)).map(a => structuredClone(a)); }
  async getEmail(week: string) { const e = this.emails.get(week); return e ? structuredClone(e) : null; }
  async saveEmail(e: ReviewEmail) { this.emails.set(e.week, structuredClone(e)); this.writes++; }
  async getReview(id: string) { const v = this.reviews.get(id); return v ? structuredClone(v) : null; }
  async saveReview(v: Verdict) { this.reviews.set(v.id, structuredClone(v)); this.writes++; }
  async getWeekShape() { return structuredClone(this.week); }
  async saveWeekShape(w: WeekShape) { this.week = structuredClone(w); this.writes++; }
  async getDayShape(date: string) { const d = this.days.get(date); return d ? structuredClone(d) : null; }
  async saveDayShape(d: DayShape) { this.days.set(d.date, structuredClone(d)); this.writes++; }
}

/** JEV that answers from a function of the questions; records what it was asked. */
export class FakeJev implements Decider {
  readonly model = 'jev-fake';
  calls: { state: unknown; questions: Questions }[] = [];
  constructor(private answer: (id: string, q: Questions[string], state: any) => Answer | Error) {}
  async decide(state: string | Record<string, unknown>, questions: Questions): Promise<Decision> {
    this.calls.push({ state, questions });
    const answers: Record<string, Answer> = {};
    for (const [id, q] of Object.entries(questions)) {
      const a = this.answer(id, q, state);
      if (a instanceof Error) throw a;
      answers[id] = a;
    }
    return { answers, model: this.model, latency_ms: 5 };
  }
}
export const yes = (confidence = 0.95): Answer => ({ answer: true, probabilities: { true: confidence, false: 1 - confidence }, confidence });
export const no = (confidence = 0.95): Answer => ({ answer: false, probabilities: { true: 1 - confidence, false: confidence }, confidence });
export const pick = (option: string, confidence = 0.95): Answer => ({ answer: option, probabilities: { [option]: confidence }, confidence });

/** A model answer in the gate's schema, with defaults. */
export const modelOut = (o: Partial<{ decision: string; answers: Record<string, string>; rationale: string; requests: { field: string; problem: string; example: string }[]; reason: string; belongs: string; rewrite: { field: string; value: string }[]; broken_rules: string[] }>) => ({
  decision: o.decision ?? 'accept',
  answers: Object.entries(o.answers ?? {}).map(([id, answer]) => ({ id, answer })),
  rationale: o.rationale ?? '', requests: o.requests ?? [], reason: o.reason ?? '', belongs: o.belongs ?? '',
  rewrite: o.rewrite ?? [], broken_rules: o.broken_rules ?? [],
});

/** Claude that answers per tier from a script; records every call. */
export class FakeReviewer implements Reviewer {
  calls: ModelCall[] = [];
  constructor(private script: Partial<Record<'haiku' | 'opus', (c: ModelCall) => unknown | Error>>) {}
  async call(c: ModelCall): Promise<ModelAnswer> {
    this.calls.push(c);
    const f = this.script[c.tier];
    if (!f) throw new Error(`no ${c.tier} in the script`);
    const json = f(c);
    if (json instanceof Error) throw json;
    return { json, model: c.tier === 'haiku' ? 'claude-haiku-5-5' : 'claude-opus-5-5', input_tokens: 3000, output_tokens: 200 };
  }
  tiers() { return this.calls.map(c => c.tier); }
}

export const AIM: V4Aim = { kind: 'count', title: '15 paying customers for AimYear Pro', metric: 'paying customers', baseline: 0, target: 15, deadline: '2027-06-30', area: 'money' };

/** 2026-12-09 is a Wednesday. */
export const NOW = new Date('2026-12-09T15:00:00Z');

export function setup(o: { cache?: GateCache | null; jev?: Decider | null; reviewer?: Reviewer | null; aim?: V4Aim | null; now?: Date; isPro?: boolean; styles?: Record<string, StyleDoc>; stylesEnabled?: boolean; onEntry?: ServiceDeps['onEntry']; onSettings?: ServiceDeps['onSettings']; onTimer?: ServiceDeps['onTimer'] } = {}) {
  const store = new MemoryV4Store();
  store.aim = o.aim === undefined ? AIM : o.aim;
  store.settings = { timezone: 'Europe/Madrid', tracking: 'time', weekly_target: 4, style: null, updated_at: '' };
  const log = new MemoryGateLog();
  let now = o.now ?? NOW;
  const gate = new Gate({ rules: rules(), jev: o.jev ?? null, reviewer: o.reviewer ?? null, log, cache: o.cache ?? null, now: () => now, stdout: false });
  const styles: StyleSource | null = o.styles ? { get: async id => o.styles![id] ?? null } : null;
  const svc = new V4Service({ store, gate, isPro: async () => !!o.isPro, styles, stylesEnabled: o.stylesEnabled, now: () => now, onEntry: o.onEntry, onSettings: o.onSettings, onTimer: o.onTimer });
  return { store, log, gate, svc, setNow: (d: Date) => { now = d; } };
}

/** JEV that is sure the entry is toward the aim, concrete and hard. */
export const sureJev = () => new FakeJev(id => id === 'step' ? pick('none') : yes());

/** Reviewer calls other than the after-save check of the aim's number (src/v4/service.ts numberFrom). */
export const gateCalls = (r: FakeReviewer) => r.calls.filter(c => !/the aim's number moved/.test(c.system));
