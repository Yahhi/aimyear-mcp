/**
 * Pushes on v4 (docs/notifications.md, "Next version"): Pro only, to every device the app
 * registered, wherever the timer was started (an agent or the app). Ported from the current
 * service (src/push.ts, src/live.ts, src/notifier.ts): FCM through firebase-admin, which also
 * carries the iPhone's pushes and Live Activity (the APNs key lives in the Firebase project,
 * so the server needs no key of its own).
 *
 * - Timer: when a session starts or stops, the iPhone's Live Activity is started, updated or
 *   ended by push, and Android gets a data message for its ongoing notification. While a
 *   session runs, a stand-up at the end of each focus block, then the stop reminder.
 * - Nudges, at most one a day besides the timer reminders: the morning "push this first" from
 *   the brief (not on Sunday), and the Sunday verdict with the week against the weekly target.
 *
 * Everything is sent from the /tick queue (src/v4/pending.ts) except the timer sync, which
 * runs right after the start or stop that caused it. A failed push never fails that write.
 */
import { createHash } from 'node:crypto';
import { getMessaging, type BatchResponse, type Message, type MulticastMessage } from 'firebase-admin/messaging';
import { addDays, atLocal, isoWeekday, localDate } from '../dates.js';
import { nextReviewDue } from '../review/schedule.js';
import type { Pending, PendingQueue } from './pending.js';
import type { V4Service } from './service.js';
import { WEEKDAYS, type Timer, type V4Settings } from './types.js';

export const PLATFORMS = ['ios', 'android', 'macos'] as const;
export type Platform = (typeof PLATFORMS)[number];

/** {root}/users/{uid}/devices/{id}: one device the app registered (id: a hash of the token). */
export interface V4Device {
  id: string;
  token: string;
  platform: Platform;
  /** iPhone, iOS 17.2+: ActivityKit's push-to-start token, so the server can start the Live Activity. */
  live_start_token: string | null;
  /** The push token of the Live Activity showing on this iPhone now: updates and ends it. */
  live_token: string | null;
  /** When the server last started the Live Activity by push: one start per timer run. */
  live_started_at: string | null;
  registered_at: string;
  last_seen: string;
}
/** A device write: its id plus only the fields that change (a merge). */
export type DevicePatch = Pick<V4Device, 'id'> & Partial<V4Device>;

export const deviceId = (token: string) => createHash('sha256').update(token).digest('hex').slice(0, 40);

/** FCM, as firebase-admin sends it; tests pass a fake. */
export interface PushSender {
  multicast(m: MulticastMessage): Promise<BatchResponse>;
  send(m: Message): Promise<string>;
}
export const realPushSender: PushSender = {
  multicast: m => getMessaging().sendEachForMulticast(m),
  send: m => getMessaging().send(m),
};

export interface PushDeps { sender: PushSender; pending: PendingQueue }

// ---------- timing ----------

/** A focus block: a stand-up comes at its end (the current service's default, 25 / 5). */
export const FOCUS_MIN = 25;
export const BREAK_MIN = 5;
/** From this long on, the reminder asks whether the work is done instead, every STOP_EVERY_MIN. */
export const STOP_AFTER_MIN = 180;
export const STOP_EVERY_MIN = 60;
/** After this long nothing more is sent for the run: the person is not there. */
export const GIVE_UP_MIN = 480;
/** The morning nudge, local time. */
export const MORNING = '08:00';
/** A Live Activity this old is shown as stale. */
const STALE_AFTER_S = 4 * 3600;

export const standupPendingId = (uid: string) => `standup-${uid}`;
export const morningPendingId = (uid: string) => `morning-${uid}`;
export const sundayPendingId = (uid: string) => `sunday-verdict-${uid}`;

/** The minutes after the timer's start when reminder n (1, 2, ...) is due. */
export function reminderAt(n: number): number {
  const standups = Math.floor(STOP_AFTER_MIN / FOCUS_MIN);
  return n <= standups ? n * FOCUS_MIN : standups * FOCUS_MIN + (n - standups) * STOP_EVERY_MIN;
}

// ---------- devices (the app's routes) ----------

const pro = (svc: V4Service) => { const k = svc.kit(); return k.isPro(k.store.uid).catch(() => false); };

export async function registerDevice(svc: V4Service, deps: PushDeps, a: { token: string; platform: Platform; live_start_token?: string | null }, now = new Date()) {
  const store = svc.kit().store;
  const id = deviceId(a.token);
  const cur = (await store.listDevices()).find(d => d.id === id);
  const iso = now.toISOString();
  await store.saveDevice({
    id, token: a.token, platform: a.platform, last_seen: iso,
    ...(cur ? {} : { registered_at: iso, live_token: null, live_started_at: null, live_start_token: null }),
    ...(a.live_start_token !== undefined ? { live_start_token: a.live_start_token || null } : {}),
  });
  const s = await svc.kit().settings();
  await armNudges(svc, deps.pending, s, now);
  // A timer that runs now shows on the new device at once.
  if (a.platform === 'ios' || a.platform === 'android') await syncTimer(svc, deps, { only: id, now });
  return { ok: true, devices: (await store.listDevices()).length };
}

export async function unregisterDevice(svc: V4Service, deps: PushDeps, token: string, now = new Date()) {
  const store = svc.kit().store;
  await store.deleteDevice(deviceId(token));
  const left = await store.listDevices();
  if (!left.length) {
    // Nothing to push to: the queue keeps nothing for this person.
    const uid = store.uid;
    for (const id of [standupPendingId(uid), morningPendingId(uid), sundayPendingId(uid)]) await deps.pending.remove(id);
  } else await armNudges(svc, deps.pending, await svc.kit().settings(), now);
  return { ok: true, devices: left.length };
}

// ---------- the timer: Live Activity, Android, stand-ups ----------

/** The Swift type in the app (AimTimerAttributes): the push names it. */
export const ATTRIBUTES_TYPE = 'AimTimerAttributes';
/** The activity's content. Keys match AimTimerAttributes.ContentState in the app. */
export interface LiveContent { sessionId: string; task: string; startedAt: number; detail: string; count: number }

export function liveContent(timer: Timer, aimTitle: string | null): LiveContent | null {
  if (!timer.running.length) return null;
  const s = [...timer.running].sort((a, b) => b.started_at.localeCompare(a.started_at))[0];
  // A continued session counts from where its clock would have started (rule timer.pause).
  const clock = Date.parse(s.resumed_at ?? s.started_at) - (s.ran_ms ?? 0);
  return { sessionId: s.id, task: s.what, startedAt: Math.floor(clock / 1000), detail: aimTitle ?? '', count: timer.running.length };
}

type LiveEvent = 'start' | 'update' | 'end';

/** One FCM HTTP v1 message for a Live Activity: `fcmToken` addresses the app, `liveToken` the activity. */
export function liveMessage(event: LiveEvent, fcmToken: string, liveToken: string, content: LiveContent | null, now = new Date()): Message {
  const ts = Math.floor(now.getTime() / 1000);
  const state = content ?? { sessionId: '', task: '', startedAt: ts, detail: '', count: 0 };
  const aps: Record<string, unknown> = { timestamp: ts, event, 'content-state': state };
  if (event === 'start') {
    aps['attributes-type'] = ATTRIBUTES_TYPE;
    aps.attributes = {};
    // A push-to-start needs an alert; no sound, so a timer started on the Mac does not ring the phone.
    aps.alert = { title: state.task, body: state.detail ? `Timer running · ${state.detail}` : 'Timer running' };
  }
  if (event !== 'end') aps['stale-date'] = state.startedAt + STALE_AFTER_S;
  else aps['dismissal-date'] = ts;
  return { token: fcmToken, apns: { liveActivityToken: liveToken, headers: { 'apns-push-type': 'liveactivity', 'apns-priority': '10' }, payload: { aps } } };
}

/** Android's ongoing notification: a data message the app turns into it (or removes). */
export function androidTimerMessage(tokens: string[], content: LiveContent | null): MulticastMessage {
  const data: Record<string, string> = content
    ? { kind: 'timer', running: '1', session_id: content.sessionId, what: content.task, started_at: String(content.startedAt), count: String(content.count), aim: content.detail }
    : { kind: 'timer', running: '0', count: '0' };
  return { tokens, data, android: { priority: 'high', ttl: 3_600_000 } };
}

const GONE = /registration-token-not-registered|invalid-argument|unregistered|not-found/i;
const codeOf = (e: unknown) => `${(e as { code?: string }).code ?? ''} ${(e as Error).message ?? ''}`.trim();

export interface TimerSync { live: { device: string; event: LiveEvent; ok: boolean; error?: string }[]; android: number; standup: string | null }

/**
 * After a session starts or stops (and when a device registers): every iPhone's Live Activity
 * matches what runs, Android gets the timer's state, and the stand-up is queued or dropped.
 * Pro only. Never throws.
 */
export async function syncTimer(svc: V4Service, deps: PushDeps, opts: { only?: string; now?: Date } = {}): Promise<TimerSync> {
  const now = opts.now ?? svc.kit().now();
  const out: TimerSync = { live: [], android: 0, standup: null };
  try {
    const k = svc.kit();
    const uid = k.store.uid;
    const [timer, devices] = await Promise.all([k.store.getTimer(), k.store.listDevices()]);
    if (!timer.running.length && !opts.only) await deps.pending.remove(standupPendingId(uid));
    if (!devices.length || !(await pro(svc))) return out;
    if (timer.running.length && timer.started_at && !opts.only) out.standup = await armStandup(deps.pending, uid, timer.started_at, now);
    const content = liveContent(timer, (await k.store.getAim())?.title ?? null);
    const targets = devices.filter(d => !opts.only || d.id === opts.only);
    const androids = targets.filter(d => d.platform === 'android');
    if (androids.length) {
      const r = await deps.sender.multicast(androidTimerMessage(androids.map(d => d.token), content));
      out.android = r.successCount;
      await dropGone(svc, androids, r);
    }
    for (const d of targets.filter(x => x.platform === 'ios' && (x.live_start_token || x.live_token || x.live_started_at))) {
      const next: DevicePatch = { id: d.id };
      const push = async (event: LiveEvent, liveToken: string) => {
        try {
          await deps.sender.send(liveMessage(event, d.token, liveToken, content, now));
          out.live.push({ device: `…${d.token.slice(-8)}`, event, ok: true });
          return true;
        } catch (e) {
          const code = codeOf(e);
          out.live.push({ device: `…${d.token.slice(-8)}`, event, ok: false, error: code.slice(0, 120) });
          if (GONE.test(code)) { if (event === 'start') next.live_start_token = null; else next.live_token = null; }
          return false;
        }
      };
      if (content) {
        if (d.live_token) await push('update', d.live_token);
        else if (d.live_start_token && !d.live_started_at) { if (await push('start', d.live_start_token)) next.live_started_at = now.toISOString(); }
      } else {
        if (d.live_token) { await push('end', d.live_token); next.live_token = null; }
        if (d.live_started_at) next.live_started_at = null;
      }
      if (Object.keys(next).length > 1) await k.store.saveDevice(next);
    }
  } catch (e) { console.error('[push] timer sync failed', (e as Error).message); }
  return out;
}

/** Queues the next reminder of this timer run, unless one is queued for it already. */
async function armStandup(pending: PendingQueue, uid: string, startedAt: string, now: Date, after?: number): Promise<string | null> {
  const id = standupPendingId(uid);
  const cur = await pending.get(id);
  if (after === undefined && cur && cur.ref.startsWith(`${startedAt}#`)) return cur.due_at;
  const start = Date.parse(startedAt);
  let n = after === undefined ? 1 : after + 1;
  // A timer started long ago (the queue was off): the next reminder from now, not a burst of old ones.
  while (start + reminderAt(n) * 60_000 <= now.getTime() && reminderAt(n) < GIVE_UP_MIN) n++;
  if (reminderAt(n) >= GIVE_UP_MIN) { await pending.remove(id); return null; }
  const due = new Date(start + reminderAt(n) * 60_000).toISOString();
  await pending.save({ id, uid, kind: 'standup', ref: `${startedAt}#${n}`, due_at: due });
  return due;
}

/** What the phone says about its Live Activity (POST /devices/live-activity), ported from src/live.ts reportLive. */
export async function reportLive(svc: V4Service, deps: PushDeps, token: string, report: { start_token?: string | null; activity_token?: string | null; ended?: boolean }, now = new Date()) {
  const store = svc.kit().store;
  const d = (await store.listDevices()).find(x => x.id === deviceId(token));
  if (!d) return { ok: false as const, reason: 'device not registered' };
  const next: DevicePatch = { id: d.id, last_seen: now.toISOString() };
  if (report.start_token !== undefined) next.live_start_token = report.start_token || null;
  if (report.ended) {
    // An older activity ending must not clear the one that shows.
    if (!report.activity_token || report.activity_token === d.live_token) {
      next.live_token = null;
      // Swiped away while the timer runs: not started again for this run.
      if ((await store.getTimer()).running.length) next.live_started_at = d.live_started_at ?? now.toISOString();
    }
  } else if (report.activity_token !== undefined) next.live_token = report.activity_token || null;
  await store.saveDevice(next);
  // A new activity token gets the current state at once, so a change made before it arrived is not lost.
  const sent = report.activity_token && !report.ended ? (await syncTimer(svc, deps, { only: d.id, now })).live : [];
  return { ok: true as const, start_token: !!(next.live_start_token ?? d.live_start_token), activity: !!(next.live_token !== undefined ? next.live_token : d.live_token), sent };
}

// ---------- alerts ----------

async function dropGone(svc: V4Service, targets: V4Device[], r: BatchResponse) {
  await Promise.all(r.responses.map(async (x, i) => {
    if (!x.success && GONE.test(codeOf(x.error))) await svc.kit().store.deleteDevice(targets[i].id);
  }));
}

/** One alert to every device of the person; tokens that are gone are dropped. */
/** [collapse]: a new alert of the same kind replaces the one still on the phone (the APNs
 * collapse id, the Android tag), so yesterday's morning step doesn't stay next to today's (her
 * screenshot, 2026-12-16: "two the same notifications"). */
export async function alertAll(svc: V4Service, deps: PushDeps, a: { title: string; body: string; data: Record<string, string>; timeSensitive?: boolean; channel: 'aimyear_timer' | 'aimyear_nudges'; collapse?: string }) {
  const devices = await svc.kit().store.listDevices();
  if (!devices.length) return { sent: 0, failed: 0, reason: 'no registered devices' };
  const r = await deps.sender.multicast({
    tokens: devices.map(d => d.token),
    notification: { title: a.title, body: a.body },
    data: a.data,
    apns: { ...(a.collapse ? { headers: { 'apns-collapse-id': a.collapse } } : {}), payload: { aps: { sound: 'default', 'interruption-level': a.timeSensitive ? 'time-sensitive' : 'active' } } },
    android: { priority: a.timeSensitive ? 'high' : 'normal', notification: { channelId: a.channel, sound: 'default', ...(a.collapse ? { tag: a.collapse } : {}) } },
  });
  await dropGone(svc, devices, r);
  return { sent: r.successCount, failed: r.failureCount };
}

export function reminderText(n: number, elapsedMin: number, what: string): { kind: 'standup' | 'stop_reminder'; title: string; body: string } {
  if (reminderAt(n) <= STOP_AFTER_MIN) return { kind: 'standup', title: 'Stand up', body: `${elapsedMin} minutes on "${what}". Walk for ${BREAK_MIN} minutes. The timer keeps running.` };
  const h = Math.floor(elapsedMin / 60), m = elapsedMin % 60;
  return { kind: 'stop_reminder', title: 'Still working?', body: `"${what}" has run ${h} h${m ? ` ${m} min` : ''}. If you're done, stop it and say what changed.` };
}

export interface PushResult { sent: number; failed: number; reason?: string; continued?: string | null }

/** A due stand-up or stop reminder, already claimed by the tick. */
export async function deliverStandup(p: Pending, svc: V4Service, deps: PushDeps, now = new Date()): Promise<PushResult> {
  const [anchor, nStr] = p.ref.split('#');
  const n = Number(nStr) || 1;
  const timer = await svc.kit().store.getTimer();
  if (!timer.running.length || timer.started_at !== anchor) return { sent: 0, failed: 0, reason: 'the timer run is over' };
  if (!(await pro(svc))) return { sent: 0, failed: 0, reason: 'not Pro' };
  const elapsed = Math.round((now.getTime() - Date.parse(anchor)) / 60_000);
  const what = [...timer.running].sort((a, b) => b.started_at.localeCompare(a.started_at))[0].what;
  const t = reminderText(n, elapsed, what);
  const r = await alertAll(svc, deps, { title: t.title, body: t.body, data: { kind: t.kind, started_at: anchor }, timeSensitive: true, channel: 'aimyear_timer' });
  const continued = await armStandup(deps.pending, p.uid, anchor, now, n);
  return { ...r, continued };
}

// ---------- nudges: the morning step and the Sunday verdict ----------

/** The next morning nudge (not on Sunday: that day has the verdict), from now. */
export function nextMorning(tz: string, now: Date): { date: string; dueAt: string } {
  let date = localDate(now, tz);
  for (let i = 0; i < 8; i++) {
    const at = atLocal(date, MORNING, tz);
    if (at.getTime() > now.getTime() && isoWeekday(date) !== 7) return { date, dueAt: at.toISOString() };
    date = addDays(date, 1);
  }
  return { date, dueAt: atLocal(date, MORNING, tz).toISOString() };
}

/** Queue (or move) the morning nudge and the Sunday verdict; drop them without a device. */
export async function armNudges(svc: V4Service, pending: PendingQueue, s: V4Settings, now: Date) {
  const store = svc.kit().store;
  const uid = store.uid;
  if (!(await store.listDevices()).length) {
    await pending.remove(morningPendingId(uid)); await pending.remove(sundayPendingId(uid));
    return null;
  }
  const m = nextMorning(s.timezone, now);
  const sun = nextReviewDue(s.timezone, now);
  const want: Pending[] = [
    { id: morningPendingId(uid), uid, kind: 'morning', ref: m.date, due_at: m.dueAt },
    { id: sundayPendingId(uid), uid, kind: 'sunday_verdict', ref: sun.sunday, due_at: sun.dueAt },
  ];
  for (const p of want) if ((await pending.get(p.id))?.due_at !== p.due_at) await pending.save(p);
  return { morning: m.dueAt, sunday: sun.dueAt };
}

const LABEL: Record<string, string> = { on_track: 'On track', behind: 'Behind', not_working: 'Not working yet' };

/** A due morning nudge or Sunday verdict, already claimed by the tick. One nudge a day at most. */
export async function deliverNudge(p: Pending, svc: V4Service, deps: PushDeps, now = new Date()): Promise<PushResult> {
  const k = svc.kit();
  const s = await k.settings();
  const rearm = async () => (await armNudges(svc, deps.pending, s, now))?.[p.kind === 'morning' ? 'morning' : 'sunday'] ?? null;
  if (!(await pro(svc))) return { sent: 0, failed: 0, reason: 'not Pro' };
  if (!(await k.store.getAim())) return { sent: 0, failed: 0, reason: 'no aim set', continued: await rearm() };
  const today = localDate(now, s.timezone);
  // Due on another day (the queue was not running then): too late to say; the next one is queued.
  if (p.ref !== today) return { sent: 0, failed: 0, reason: `due on ${p.ref}, now ${today}: too late`, continued: await rearm() };
  let msg: { title: string; body: string; data: Record<string, string> } | null = null;
  if (p.kind === 'morning') {
    // Only on a working day (docs/notifications.md): not on a day off, not on a day marked none.
    const [week, day] = await Promise.all([k.store.getWeekShape(), k.store.getDayShape(today)]);
    if (day?.level === 'none' || (!day?.level && week?.days_off?.includes(WEEKDAYS[isoWeekday(today) - 1]))) {
      return { sent: 0, failed: 0, reason: 'a day off', continued: await rearm() };
    }
    const b = await svc.getBrief() as unknown as { push_first?: { step?: { id: string; title: string } | null } | null; plan?: { main?: { title: string; done?: boolean } | null; items?: { step?: string | null; done?: boolean }[] }; path?: { current?: { next_step?: { id: string; title: string } | null }[] } };
    // Today's main step is done already: nothing to push first this morning.
    if (b.plan?.main?.done) return { sent: 0, failed: 0, reason: "today's main step is done", continued: await rearm() };
    // A step whose plan item is ticked today is not pushed again.
    const doneToday = new Set((b.plan?.items ?? []).filter(i => i.done && i.step).map(i => i.step as string));
    const open = (s: { id: string; title: string } | null | undefined) => (s && !doneToday.has(s.id) ? s : null);
    // The verdict's pick first, then today's main step, then the next step of the current stage.
    const step = open(b.push_first?.step);
    const main = b.plan?.main ?? null;
    const next = b.path?.current?.map(c => open(c.next_step)).find(Boolean) ?? null;
    const title = step?.title ?? main?.title ?? next?.title;
    const pick = step ?? (main ? null : next);
    if (title) msg = { title: 'Push this first', body: title, data: { kind: 'morning', date: today, ...(pick ? { step_id: pick.id } : {}) } };
  } else {
    const r = await svc.getReview({ period: 'week' }) as unknown as { facts: { days_toward_aim: number; weekly_target: number }; verdict: { label: string; push_first?: { step?: { title: string } | null } } | null };
    const v = r.verdict;
    const next = v?.push_first?.step?.title;
    msg = {
      title: v ? `${LABEL[v.label] ?? 'Your week'}: ${r.facts.days_toward_aim} of ${r.facts.weekly_target} days` : `Your week: ${r.facts.days_toward_aim} of ${r.facts.weekly_target} days`,
      body: `${r.facts.days_toward_aim} of ${r.facts.weekly_target} days toward the aim this week.${next ? ` First next week: ${next}.` : ''}`,
      data: { kind: 'sunday_verdict', date: today, ...(v ? { label: v.label } : {}) },
    };
  }
  if (!msg) return { sent: 0, failed: 0, reason: 'nothing to push first', continued: await rearm() };
  if (!(await k.store.takeNudge(today))) return { sent: 0, failed: 0, reason: 'a nudge was sent today already', continued: await rearm() };
  const r = await alertAll(svc, deps, { ...msg, channel: 'aimyear_nudges', collapse: p.kind === 'morning' ? 'aimyear-morning' : 'aimyear-week' });
  return { ...r, continued: await rearm() };
}
