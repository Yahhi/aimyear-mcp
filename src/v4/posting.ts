/**
 * Posting progress in public, v4 (docs/public-posting.md; proposals/backend-redesign.md,
 * "Account and sharing": carried over in behaviour). WIP and Bluesky, Pro only.
 *
 *  - connect: the login is checked against the network, sealed (src/social/crypto.ts) and
 *    stored under the v4 root; remove disconnects. Called from the web page (src/v4/social-web.ts,
 *    GET /social), never from an MCP tool: no tool takes a login (OpenAI rule 4.2b, 2026-12-18).
 *    A WIP OAuth token that has expired is refreshed when the account is opened.
 *  - get_post_draft: the day's post written from the record and nothing else: the entries
 *    toward the aim in the person's words, the main step, routines, days this week. Bluesky gets
 *    one post (src/social/draft.ts), WIP one todo per project (aim work, public projects).
 *  - add_post: publishes, only when the person asks, with their edits. One post per day,
 *    network and project: a retry never posts twice.
 *  - The one automatic post: finished work the person made public (settings public_work: aim
 *    work, or a named project) queues a WIP todo that posts 10 minutes later unless cancelled
 *    (edit_auto_post cancel), or at once with the person's words (edit_auto_post text). Work on
 *    the same project within 2 hours joins the queued todo. /tick sends due ones.
 *
 * The network clients, sealing and draft writing are the current service's (src/social/*).
 */
import { randomUUID } from 'node:crypto';
import { addDays, localDate } from '../dates.js';
import { APP_PASSWORD, BLUESKY_MAX, blueskyClient, graphemes, NetworkError, wipClient, type NetworkClient } from '../social/clients.js';
import { open, seal } from '../social/crypto.js';
import { buildDraft, buildWipTodos, nothingToPost, WIP_MAX, type DayFacts, type WipGroup } from '../social/draft.js';
import { JOIN_MS, MAX_ATTEMPTS, RETRY_MS, todoText, UNDO_MS } from '../social/auto-rules.js';
import type { PostRecord, SocialAccount } from '../types.js';
import { done, needsChanges, refused, type Reply } from './envelope.js';
import { autoPendingId, type PendingQueue } from './pending.js';
import { V4Plans } from './plan.js';
import type { V4Service } from './service.js';
import { type Entry, type Network, type V4AutoPost, type V4Settings } from './types.js';
import type { SocialLink, WipTokens } from './social-web.js';

const NAME: Record<Network, string> = { wip: 'WIP', bluesky: 'Bluesky' };
export const PRO_ONLY = 'Posting your progress to WIP and Bluesky is part of AimYear Pro.';
// No link in the answer: the instructions say what to do with pro_required (ChatGPT clients get no get_pro_link).
const proRefusal = () => refused(PRO_ONLY, { code: 'pro_required' });
/** Never the network's words beyond a safe message (src/social/clients.ts makes them). */
const safe = (e: unknown) => e instanceof NetworkError || (e as Error)?.name === 'SealError' ? (e as Error).message : 'it did not answer as expected';

export interface PostingDeps {
  clients: Record<Network, NetworkClient>;
  pending: PendingQueue;
  /** A fresh link to the web page where the person connects WIP and Bluesky (src/v4/social-web.ts); null when the page is off. */
  connectLink?: (uid: string) => SocialLink | null;
  /** Refreshes an expired WIP OAuth token (only when WIP's OAuth is set up). */
  wipRefresh?: (refreshToken: string) => Promise<WipTokens>;
}
/** Compose windows with the day's text filled in: the person posts it by hand, with no login on
 *  AimYear's side (X and Threads have no connection here; Bluesky works either way). */
export function shareLinks(text: string): { bluesky: string; x: string; threads: string } {
  const t = encodeURIComponent(text);
  return { bluesky: `https://bsky.app/intent/compose?text=${t}`, x: `https://x.com/intent/post?text=${t}`, threads: `https://www.threads.com/intent/post?text=${t}` };
}

export const realClients = (): Record<Network, NetworkClient> => ({ wip: wipClient(), bluesky: blueskyClient() });

const autoKey = (project: string | null) => project ? `project:${project.toLowerCase()}` : 'aim';

export class V4Posting {
  constructor(private svc: V4Service, private deps: PostingDeps) {}
  private get k() { return this.svc.kit(); }
  private get uid() { return this.k.store.uid; }
  private async pro() { return this.k.isPro(this.uid).catch(() => false); }

  // ---------- connections ----------

  /** Where the person connects a network: the web page's link, for answers that need one. */
  connectHint(): { speak: string; data: { connect_url?: string } } {
    const link = this.deps.connectLink?.(this.uid) ?? null;
    return link
      ? { speak: `The person connects WIP or Bluesky on the AimYear page (connect_url, works for an hour) or in the app, Account.`, data: { connect_url: link.url } }
      : { speak: 'The person connects WIP or Bluesky in the AimYear app, Account.', data: {} };
  }

  async connect(a: { network: Network; api_key?: string; handle?: string; app_password?: string; wip_oauth?: WipTokens; remove?: boolean }): Promise<Reply> {
    const store = this.k.store;
    if (a.remove) {
      const had = (await store.listSocial()).some(x => x.network === a.network);
      await store.deleteSocial(a.network);
      return done(had ? `${NAME[a.network]} disconnected: AimYear no longer posts there, and its saved login is deleted.` : `${NAME[a.network]} was not connected.`, { network: a.network, connected: false });
    }
    if (!(await this.pro())) return proRefusal();
    let secret: Record<string, string>;
    if (a.network === 'wip' && a.wip_oauth?.accessToken) {
      secret = { accessToken: a.wip_oauth.accessToken, ...(a.wip_oauth.refreshToken ? { refreshToken: a.wip_oauth.refreshToken } : {}), ...(a.wip_oauth.expiresAt ? { expiresAt: a.wip_oauth.expiresAt } : {}) };
    } else if (a.network === 'wip') {
      const key = a.api_key?.trim();
      if (!key) return needsChanges([{ field: 'api_key', problem: 'WIP needs the API key (wip.co, your settings, API).', example: 'wip_sk_...' }]);
      secret = { apiKey: key };
    } else {
      const id = a.handle?.trim().replace(/^@/, '');
      const pw = a.app_password?.trim().toLowerCase();
      if (!id || !pw) return needsChanges([{ field: !id ? 'handle' : 'app_password', problem: 'Bluesky needs the handle and an app password.', example: 'name.bsky.social' }]);
      if (!APP_PASSWORD.test(pw)) return needsChanges([{ field: 'app_password', problem: 'That is not a Bluesky app password (xxxx-xxxx-xxxx-xxxx). Make one in Bluesky, Settings, Privacy and security, App passwords. Never the account password.', example: 'abcd-efgh-ijkl-mnop' }]);
      secret = { identifier: id, appPassword: pw };
    }
    let acc: SocialAccount;
    try {
      const sealed = seal(secret, this.uid, a.network); // first: nothing is checked without a safe way to store it
      const conn = await this.deps.clients[a.network].open(secret);
      acc = { network: a.network, handle: conn.handle, connectedAt: this.k.now().toISOString(), secret: sealed };
    } catch (e) { return refused(`${NAME[a.network]} not connected: ${safe(e)}`, { code: 'network' }); }
    await store.saveSocial(acc);
    return done(`${NAME[a.network]} connected as ${acc.handle}. AimYear posts there only when you say so${a.network === 'wip' ? ', and by itself only for work you made public (set_settings public_work)' : ''}.`, { network: a.network, handle: acc.handle, connected: true });
  }

  // ---------- the day's draft ----------

  /** The day's facts for the draft, from the record only. */
  private async facts(date: string, s: V4Settings) {
    const k = this.k;
    const [aim, path, entries, plan] = await Promise.all([k.store.getAim(), k.store.getPath(), k.store.listEntries(date, date), new V4Plans(this.svc).dayView(date)]);
    const toward = entries.filter(e => e.toward_aim);
    const pw = s.public_work;
    const quiet = s.tracking !== 'time';
    const week = await k.week(s, date);
    const groups: WipGroup[] = [];
    if (toward.length) groups.push({ key: 'aim', project: null, hashtag: pw?.aim_hashtag ?? null, done: toward.map(e => e.what) });
    for (const p of pw?.projects ?? []) {
      const on = entries.filter(e => !e.toward_aim && e.project && e.project.toLowerCase() === p.name.toLowerCase());
      if (on.length) groups.push({ key: autoKey(p.name), project: p.name, hashtag: p.hashtag, done: on.map(e => e.what) });
    }
    const stagesDone = path.stages.filter(x => x.status === 'done').length;
    const facts: DayFacts = {
      aim: aim ? { title: aim.title, kind: aim.kind, current: aim.value ?? aim.baseline ?? undefined, target: aim.target ?? undefined, stagesDone, stagesTotal: path.stages.length, reached: aim.kind === 'done' ? aim.value === 1 : undefined } : { title: 'no aim set', kind: 'done', stagesDone: 0, stagesTotal: 0 },
      mainStep: { planned: !!plan.main, done: !!plan.main?.done, title: plan.main?.title ?? null },
      done: toward.map(e => e.what),
      goalMin: quiet ? 0 : toward.reduce((n, e) => n + (e.minutes ?? 0), 0),
      hardMin: quiet ? 0 : toward.filter(e => e.hard).reduce((n, e) => n + (e.minutes ?? 0), 0),
      routines: { full: plan.routines.filter(r => r.level === 'full').length, minimum: plan.routines.filter(r => r.level === 'minimum').length, missed: date < localDate(k.now(), s.timezone) ? plan.routines.filter(r => !r.done).length : 0 },
      moves: { aim: toward.filter(e => e.minutes === null).length, hard: toward.filter(e => e.minutes === null && e.hard).length },
      quiet,
      week: { days: week.days_toward_aim, target: week.weekly_target },
      wip: groups,
    };
    return { facts, hasAim: !!aim };
  }

  private async dateArg(date: string | undefined, s: V4Settings) {
    const today = localDate(this.k.now(), s.timezone);
    const d = date ?? today;
    return d > today || d < addDays(today, -7) ? null : d;
  }

  async draft(a: { date?: string }): Promise<Reply> {
    if (!(await this.pro())) return proRefusal();
    const s = await this.k.settings();
    const date = await this.dateArg(a.date, s);
    if (!date) return needsChanges([{ field: 'date', problem: 'A post is for today or one of the last 7 days.', example: localDate(this.k.now(), s.timezone) }]);
    const { facts, hasAim } = await this.facts(date, s);
    const connected = (await this.k.store.listSocial()).map(x => x.network);
    const posted = (await this.k.store.listPosts(date)).filter(p => p.status === 'posted' && !p.auto).map(p => ({ network: p.network, text: p.text, url: p.url ?? null }));
    if (!hasAim || nothingToPost(facts)) return done(`Nothing recorded toward the aim ${date === localDate(this.k.now(), s.timezone) ? 'today' : `on ${date}`} yet, so there is no post. Ask what was done toward the aim and record it first (add_entry), then draft again.`, { date, bluesky: null, wip: [], connected, posted });
    const bluesky = buildDraft(facts, BLUESKY_MAX);
    const wip = buildWipTodos(facts.wip ?? [], WIP_MAX);
    const hint = connected.length ? null : this.connectHint();
    const share = `share_links open Bluesky, X or Threads with the post filled in, for the person to post by hand; after edits, put the new text, URL-encoded, after text= in the same links. X takes 280 characters.`;
    return done(`The draft for ${date}, from the record: show it to the person. ${connected.length ? 'Post it with add_post only when they say so, with their edits; or ' : 'Nothing is connected, so add_post cannot post yet; '}${share}${hint ? ` To post from AimYear instead: ${hint.speak}` : ''}`, { date, bluesky, wip, connected, posted, share_links: shareLinks(bluesky), ...(hint?.data ?? {}) });
  }

  // ---------- posting ----------

  private async conn(network: Network) {
    const acc = (await this.k.store.listSocial()).find(x => x.network === network);
    if (!acc) return null;
    let secret = open(acc.secret, this.uid, network);
    // A WIP OAuth token past its expiry: refresh it first and keep the new one, sealed again.
    if (network === 'wip' && secret.accessToken && secret.expiresAt && secret.refreshToken && this.deps.wipRefresh
      && Date.parse(secret.expiresAt) - 60_000 <= this.k.now().getTime()) {
      try {
        const t = await this.deps.wipRefresh(secret.refreshToken);
        secret = { accessToken: t.accessToken, refreshToken: t.refreshToken ?? secret.refreshToken, ...(t.expiresAt ? { expiresAt: t.expiresAt } : {}) };
        await this.k.store.saveSocial({ ...acc, secret: seal(secret, this.uid, network) });
      } catch (e) { console.error('[v4 posting] WIP refresh failed', (e as Error).message); }
    }
    return this.deps.clients[network].open(secret);
  }

  /** Posts once per id: a record already posted (or being posted) is never sent again. */
  private async postOnce(id: string, date: string, network: Network, text: string, extra: Partial<PostRecord> = {}): Promise<{ status: 'posted' | 'already' | 'failed'; url?: string; error?: string }> {
    const store = this.k.store;
    const prev = await store.getPost(id);
    if (prev && (prev.status === 'posted' || prev.status === 'posting')) return { status: 'already', url: prev.url };
    const attemptAt = this.k.now().toISOString();
    await store.savePost({ id, date, network, status: 'posting', text, attemptAt, ...extra });
    try {
      const c = await this.conn(network);
      if (!c) throw new NetworkError(network, 0, `${NAME[network]} is not connected: connect it on the AimYear page or in the app.`);
      const r = await c.post(text);
      await store.savePost({ id, date, network, status: 'posted', text, attemptAt, postId: r.id, ...(r.url ? { url: r.url } : {}), postedAt: this.k.now().toISOString(), ...extra });
      return { status: 'posted', url: r.url };
    } catch (e) {
      const error = safe(e);
      await store.savePost({ id, date, network, status: 'failed', text, attemptAt, error, ...extra });
      return { status: 'failed', error };
    }
  }

  async post(a: { date?: string; networks?: Network[]; text?: string; wip?: { key?: string; text: string }[] }): Promise<Reply> {
    if (!(await this.pro())) return proRefusal();
    const s = await this.k.settings();
    const date = await this.dateArg(a.date, s);
    if (!date) return needsChanges([{ field: 'date', problem: 'A post is for today or one of the last 7 days.', example: localDate(this.k.now(), s.timezone) }]);
    const connected = (await this.k.store.listSocial()).map(x => x.network);
    if (!connected.length) { const h = this.connectHint(); return { ...refused(`No network is connected. ${h.speak}`, { code: 'not_connected' }), ...h.data }; }
    const targets = (a.networks?.length ? a.networks : s.post_to?.length ? s.post_to : connected).filter(n => connected.includes(n));
    if (!targets.length) { const h = this.connectHint(); return { ...refused(`${(a.networks ?? []).map(n => NAME[n]).join(' and ')} not connected. ${h.speak}`, { code: 'not_connected' }), ...h.data }; }
    const { facts, hasAim } = await this.facts(date, s);
    if (!a.text && !a.wip && (!hasAim || nothingToPost(facts))) return refused('Nothing recorded toward the aim that day, so there is nothing to post. Record what was done first (add_entry).', { code: 'nothing_to_post' });
    const results: { network: Network; key: string; status: string; url?: string; error?: string }[] = [];
    if (targets.includes('bluesky')) {
      const text = (a.text ?? buildDraft(facts, BLUESKY_MAX)).trim();
      if (graphemes(text) > BLUESKY_MAX) return needsChanges([{ field: 'text', problem: `Bluesky takes ${BLUESKY_MAX} characters; this is ${graphemes(text)}.`, example: '' }]);
      results.push({ network: 'bluesky', key: 'day', ...(await this.postOnce(`${date}_bluesky`, date, 'bluesky', text)) });
    }
    if (targets.includes('wip')) {
      const todos = a.wip?.length ? a.wip.map((w, i) => ({ key: w.key ?? (i ? `custom-${i}` : 'aim'), text: w.text.trim() }))
        : a.text && !targets.includes('bluesky') ? [{ key: 'aim', text: a.text.trim() }]
          : buildWipTodos(facts.wip ?? [], WIP_MAX).map(t => ({ key: t.key, text: t.text }));
      for (const t of todos) {
        if (graphemes(t.text) > WIP_MAX) return needsChanges([{ field: 'wip', problem: `A WIP todo takes ${WIP_MAX} characters.`, example: '' }]);
        results.push({ network: 'wip', key: t.key, ...(await this.postOnce(`${date}_wip_${t.key.replace(/[^a-z0-9:_-]/gi, '_')}`, date, 'wip', t.text)) });
      }
    }
    const said = results.map(r => `${NAME[r.network]}${r.key !== 'day' && r.key !== 'aim' ? ` (${r.key.replace(/^project:/, '')})` : ''}: ${r.status === 'posted' ? 'posted' : r.status === 'already' ? 'already posted that day' : `not posted (${r.error})`}`);
    return done(`${said.join('; ')}.`, { date, results });
  }

  // ---------- the automatic WIP todo ----------

  /** After an entry is saved: queue (or join) a WIP todo when the person made this work public. */
  async onEntry(e: Entry, s: V4Settings): Promise<{ speak: string; data: Record<string, unknown> } | null> {
    const pw = s.public_work;
    if (!pw) return null;
    const project = e.toward_aim ? null : pw.projects.find(p => e.project && p.name.toLowerCase() === e.project.toLowerCase()) ?? null;
    if (e.toward_aim ? !pw.aim : !project) return null;
    if (e.source === 'added' && e.date !== localDate(this.k.now(), s.timezone)) return null; // past work carried over never posts by itself
    if (!(await this.pro())) return null;
    if (!(await this.k.store.listSocial()).some(x => x.network === 'wip')) return null;
    const hashtag = e.toward_aim ? pw.aim_hashtag : project!.hashtag;
    const key = autoKey(project?.name ?? null);
    const nowMs = this.k.now().getTime();
    const postAt = new Date(nowMs + UNDO_MS).toISOString();
    const recent = (await this.k.store.listAutoPosts(new Date(nowMs - JOIN_MS).toISOString())).find(x => x.key === key && x.status === 'queued');
    const a: V4AutoPost = recent
      ? { ...recent, parts: [...recent.parts, e.what], entries: [...recent.entries, e.id], post_at: postAt, updated_at: new Date(nowMs).toISOString() }
      : { id: randomUUID().slice(0, 10), key, project: project?.name ?? null, hashtag, parts: [e.what], text: '', entries: [e.id], status: 'queued', post_at: postAt, attempts: 0, post_id: null, url: null, error: null, created_at: new Date(nowMs).toISOString(), updated_at: new Date(nowMs).toISOString() };
    a.text = todoText(a.parts, a.hashtag);
    await this.k.store.saveAutoPost(a);
    await this.deps.pending.save({ id: autoPendingId(this.uid, a.id), uid: this.uid, kind: 'auto_post', ref: a.id, due_at: postAt });
    return {
      speak: `${recent ? 'Added to the WIP todo queued earlier' : 'A WIP todo is queued'}: it posts in 10 minutes unless cancelled (edit_auto_post).`,
      data: { auto_post: { id: a.id, text: a.text, post_at: a.post_at } },
    };
  }

  async listAuto(): Promise<Reply> {
    const list = await this.k.store.listAutoPosts(new Date(this.k.now().getTime() - 7 * 86400000).toISOString());
    const queued = list.filter(x => x.status === 'queued');
    return done(queued.length ? `${queued.length} WIP todo${queued.length === 1 ? '' : 's'} queued: ${queued.map(x => `"${x.text.slice(0, 80)}" at ${x.post_at}`).join('; ')}.` : 'No WIP todo is queued.', {
      auto_posts: list.slice(0, 20).map(x => ({ id: x.id, project: x.project, text: x.text, status: x.status, post_at: x.post_at, url: x.url, error: x.error })),
    });
  }

  /** Cancel a queued todo, or post it at once with the person's words (a failed one too). */
  async editAuto(a: { id: string; cancel?: boolean; text?: string }): Promise<Reply> {
    const store = this.k.store;
    const x = await store.getAutoPost(a.id);
    if (!x) return refused(`No automatic post ${a.id}. list_auto_posts shows them.`, { code: 'not_found' });
    if (a.cancel) {
      if (x.status !== 'queued') return refused(`It is already ${x.status}.`, { code: 'conflict' });
      await store.saveAutoPost({ ...x, status: 'cancelled', updated_at: this.k.now().toISOString() });
      await this.deps.pending.remove(autoPendingId(this.uid, x.id));
      return done('Cancelled: that WIP todo will not be posted.', { auto_post: { id: x.id, status: 'cancelled' } });
    }
    if (!a.text?.trim()) return needsChanges([{ field: 'text', problem: 'Send the todo in the person\'s words, or cancel: true.', example: 'shipped the v4 brief: the verdict now sees later stages' }]);
    if (x.status !== 'queued' && x.status !== 'failed') return refused(`It is already ${x.status}.`, { code: 'conflict' });
    await this.deps.pending.remove(autoPendingId(this.uid, x.id));
    const r = await this.send({ ...x, text: todoText([a.text.trim()], x.hashtag) });
    return r.status === 'posted' ? done(`Posted to WIP: "${r.text}".`, { auto_post: { id: x.id, status: 'posted', url: r.url ?? null } }) : refused(`Not posted: ${r.error}.`, { code: 'network' });
  }

  /** Sends one automatic todo (from /tick or an edit). Claimed first, so it posts at most once. */
  async send(x: V4AutoPost): Promise<{ status: 'posted' | 'failed' | 'skipped'; text: string; url?: string; error?: string }> {
    const store = this.k.store;
    const cur = await store.getAutoPost(x.id);
    if (!cur || (cur.status !== 'queued' && cur.status !== 'failed')) return { status: 'skipped', text: x.text };
    const nowIso = this.k.now().toISOString();
    await store.saveAutoPost({ ...cur, text: x.text, status: 'posting', attempts: cur.attempts + 1, updated_at: nowIso });
    const s = await this.k.settings();
    const date = localDate(new Date(cur.created_at), s.timezone);
    const r = await this.postOnce(`${date}_wip_auto_${cur.id}`, date, 'wip', x.text, { auto: true, ...(cur.project ? { projectId: cur.project } : {}) });
    if (r.status === 'posted' || r.status === 'already') {
      const p = await store.getPost(`${date}_wip_auto_${cur.id}`);
      await store.saveAutoPost({ ...cur, text: x.text, status: 'posted', attempts: cur.attempts + 1, post_id: p?.postId ?? null, url: r.url ?? null, error: null, updated_at: this.k.now().toISOString() });
      return { status: 'posted', text: x.text, url: r.url };
    }
    const attempts = cur.attempts + 1;
    const retry = attempts < MAX_ATTEMPTS;
    // A failed record lets the retry post: postOnce never re-sends a posted or posting one.
    await store.saveAutoPost({ ...cur, text: x.text, status: retry ? 'queued' : 'failed', attempts, error: r.error ?? null, updated_at: this.k.now().toISOString(), ...(retry ? { post_at: new Date(this.k.now().getTime() + RETRY_MS).toISOString() } : {}) });
    if (retry) await this.deps.pending.save({ id: autoPendingId(this.uid, cur.id), uid: this.uid, kind: 'auto_post', ref: cur.id, due_at: new Date(this.k.now().getTime() + RETRY_MS).toISOString() });
    return { status: 'failed', text: x.text, error: r.error };
  }
}

