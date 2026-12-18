/**
 * The v4 service (staging until cutover): its own Express app and entry point
 * (src/v4/index.ts), next to the current service, sharing what works: the OAuth 2.1 flow and
 * its Firestore collections (src/oauth.ts), the Firebase ID token check, the Origin check,
 * the call log and the problems.dev outbox. The tool surface is new (src/v4/tools.ts) and
 * the data lives under the new root (src/v4/store.ts).
 *
 * Auth on /mcp, as in src/http.ts: a static token (AIMYEAR_TOKENS), a Firebase ID token, or
 * an OAuth access token; without one only the public JSON-RPC methods answer.
 */
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { getAuth } from 'firebase-admin/auth';
import { isPublicBody } from '../access.js';
import { instrument, logRefused, type CallContext } from '../calllog.js';
import { dropUnservedVersionHeader, isChatGptClient, looksLikeJwt, originAllowed, type VerifyIdToken } from '../http.js';
import { FirestoreOAuthProvider, SCOPE } from '../oauth.js';
import * as problems from '../problems.js';
import { agentName, firestoreAccountBackend, type AccountBackend } from '../account.js';
import { checkoutConfig, checkoutCsp, checkoutInfoPage, checkoutPage, newNonce, PLAIN_CSP, verifyCheckoutToken, type CheckoutConfig } from '../checkout.js';
import { paddleWebhookConfig, postReceipt, proPurchase, verifyPaddleSignature, type PaddleWebhookConfig } from '../paddle.js';
import type { createPro } from '../pro.js';
import { initFirestore } from '../store.js';
import { timingSafeEqual, createHash } from 'node:crypto';
import { V4Account } from './account.js';
import { deleteV4Account, firestoreV4Delete, type V4DeleteBackend } from './delete.js';
import { PLATFORMS, realPushSender, registerDevice, reportLive, syncTimer, unregisterDevice, type Platform, type PushDeps } from './push.js';
import { OAuth2Client } from 'google-auth-library';
import { v4Pro } from './pro.js';
import { firestorePending } from './pending.js';
import { realClients, V4Posting, type PostingDeps } from './posting.js';
import { SOCIAL_CSP, socialInfoPage, socialLink, socialPage, socialWebConfig, verifySignedToken, wipAuthorizeUrl, wipExchange, wipRefresh, type SocialWebConfig } from './social-web.js';
import { NETWORKS, type Network } from './types.js';
import { v4Tick } from './tick.js';
import { CaptureError, V4Capture } from './capture.js';
import { V4IdeaSuggest } from './idea-suggest.js';
import { ChatError, chatDailyFromEnv, chatModelFromEnv, readChatBody, V4Chat, type ChatModel } from './chat.js';
import { readProposeBody, V4PathChange } from './path-change.js';
import { googleSpeechFromEnv, SPEECH_MAX_BYTES, SpeechRefused, SpeechUnavailable, type SpeechToText } from './speech.js';
import { armSchedules, type WeeklyDeps } from './weekly.js';
import { DEFAULT_FROM, sesSender } from '../review/deliver.js';
import { unsubscribeKey, unsubscribePage, verifyUnsubscribeToken } from '../review/unsubscribe.js';
import { VERSION } from '../version.js';
import { claudeReviewerFromEnv } from './gate/claude.js';
import { Gate } from './gate/gate.js';
import { jevFromEnv } from './gate/jev.js';
import { firestoreGateLog } from './gate/log.js';
import { firestoreGateCache } from './gate/cache.js';
import { rules } from './rules.js';
import { V4Service } from './service.js';
import { FirestoreV4Store, firestoreStyles, v4Root } from './store.js';
import { stylesEnabled } from './styles.js';
import { registerV4Tools, V4_INSTRUCTIONS, V4_INSTRUCTIONS_NO_COMMERCE, V4_TOOL_NAMES } from './tools.js';

/** v4's own release: above the old server's 0.16.0, recorded in surface-v4.lock.json (test/surface-v4.test.ts). */
export const V4_VERSION = '0.28.1';

export function buildV4Server(svc: V4Service | null, who = '', account: V4Account | null = null, posting: V4Posting | null = null, noCommerce = false): McpServer {
  const server = new McpServer({ name: 'aimyear', version: V4_VERSION }, { instructions: noCommerce ? V4_INSTRUCTIONS_NO_COMMERCE : V4_INSTRUCTIONS });
  registerV4Tools(server, svc, who, account, posting, noCommerce);
  return server;
}

const sameSecret = (a: string, b: string) => {
  const h = (x: string) => createHash('sha256').update(x).digest();
  return timingSafeEqual(h(a), h(b));
};

let realPosting: PostingDeps | null = null;
/** The network clients and the /tick queue, made once. */
export const productionPosting = () => (realPosting ??= { clients: realClients(), pending: firestorePending(initFirestore) });

let realPush: PushDeps | null = null;
/** FCM and the /tick queue, for the pushes (src/v4/push.ts), made once. */
export const productionPush = (): PushDeps => (realPush ??= { sender: realPushSender, pending: productionPosting().pending });

/** The service for one person, wired to production: Firestore, JEV, Claude, the Pro check, the automatic WIP todo. */
export function productionServices() {
  const rb = rules();
  const root = v4Root();
  const gate = new Gate({ rules: rb, jev: jevFromEnv(), reviewer: claudeReviewerFromEnv(), log: firestoreGateLog(initFirestore, root), cache: firestoreGateCache(initFirestore, root) });
  const styles = stylesEnabled() ? firestoreStyles(initFirestore(), root) : null;
  return (uid: string) => new V4Service({
    store: new FirestoreV4Store(uid, initFirestore(), root), gate, isPro: u => v4Pro(root).isPro(u),
    styles, stylesEnabled: stylesEnabled(), defaultTimezone: process.env.AIMYEAR_TZ,
    // get_brief is read-only: the Sunday email and the nudges are queued on writes instead (an entry,
    // a settings change, device registration, Pro starting) and re-queued by /tick after each delivery.
    onEntry: async (e, st, svc) => {
      await armSchedules(svc, productionPosting().pending, st, new Date()).catch(err => console.error('[v4 entry] arming failed', (err as Error).message));
      return new V4Posting(svc, productionPosting()).onEntry(e, st);
    },
    onSettings: async (st, svc) => { await armSchedules(svc, productionPosting().pending, st, new Date()); },
    onTimer: svc => syncTimer(svc, productionPush()),
  });
}

export interface V4AppOptions {
  tokens: Map<string, string>;
  baseUrl: URL;
  extraOrigins?: string[];
  provider?: FirestoreOAuthProvider;
  verifyIdToken?: VerifyIdToken;
  /** Tests pass services over an in-memory store; production uses productionServices(). */
  serviceFor?: (uid: string) => V4Service;
  /** The OAuth tokens and clients (src/account.ts); tests pass a fake. */
  accountBackend?: AccountBackend;
  /** Pro (src/v4/pro.ts); tests pass their own. */
  pro?: ReturnType<typeof createPro>;
  /** REVENUECAT_WEBHOOK_AUTH; tests pass their own. */
  webhookAuth?: string;
  checkout?: CheckoutConfig | null;
  paddleWebhook?: PaddleWebhookConfig | null;
  emailOf?: (uid: string) => Promise<string | null>;
  fetchFn?: typeof fetch;
  /** The network clients and the queue for posting; tests pass fakes. */
  posting?: PostingDeps;
  /** After Pro changes for someone (webhook): v4 queues their weekly review (src/v4/weekly.ts). */
  afterProChange?: (uid: string) => Promise<void>;
  /** The weekly review email: tests pass a fake sender; production uses SES. */
  weekly?: () => WeeklyDeps;
  /** The unsubscribe links' key (src/review/unsubscribe.ts). */
  unsubscribeKey?: Buffer | null;
  /** Server speech recognition for /ideas/transcribe; tests pass a fake, null turns it off. */
  speech?: SpeechToText | null;
  /** The v4 part of deleting an account (src/v4/delete.ts); tests pass a fake. */
  v4Delete?: V4DeleteBackend;
  /** FCM and the queue for the pushes; tests pass a fake sender. */
  push?: PushDeps;
  /** Checks Cloud Scheduler's call to POST /tick; tests pass their own, production checks Google's signed token. */
  verifyTick?: VerifyTick;
  /** The weekly review email is sent from /tick (AIMYEAR_V4_EMAIL=1); off by default on this service. */
  emailOn?: boolean;
  /** Reasoned answers per account in the app's onboarding without Pro (V4_ONBOARDING_AI_QUOTA, default 30; 0 turns it off). */
  onboardingQuota?: number;
  /** The app's chat (src/v4/chat.ts): tests pass a fake model; production Claude through WIF (null without it). */
  chatModel?: ChatModel | null;
  /** Chat messages per person per day (V4_CHAT_DAILY, default 40; 0 turns the chat off). */
  chatDaily?: number;
  /** The web page that connects WIP and Bluesky (src/v4/social-web.ts); null turns it off. */
  socialWeb?: SocialWebConfig | null;
  /** OPENAI_APPS_CHALLENGE: the token OpenAI's plugin dashboard fetches to verify the domain. */
  openaiChallenge?: string;
}

/** True when a Bearer token on POST /tick is a Google-signed identity token of the scheduler's account. */
export type VerifyTick = (token: string) => Promise<boolean>;

/**
 * Cloud Scheduler signs each POST /tick with a Google identity token for its own service account
 * (AIMYEAR_TICK_INVOKER), audience <base>/tick, as on the current service (no secret in the URL).
 */
export function googleTickVerifier(baseUrl: URL, invoker = process.env.AIMYEAR_TICK_INVOKER?.trim()): VerifyTick {
  const client = new OAuth2Client();
  const audience = new URL('/tick', baseUrl).href;
  return async token => {
    if (!invoker || !token) return false;
    try {
      const p = (await client.verifyIdToken({ idToken: token, audience })).getPayload();
      return !!p && p.email === invoker && p.email_verified === true;
    } catch { return false; }
  };
}

/** V4_ONBOARDING_AI_QUOTA: a whole number, 0 or more; anything else means the default, 30. */
export function onboardingQuotaFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.V4_ONBOARDING_AI_QUOTA ?? '');
  return env.V4_ONBOARDING_AI_QUOTA?.trim() && Number.isInteger(n) && n >= 0 ? n : 30;
}

/**
 * A call made in the AimYear app's onboarding: the header x-aimyear-context: onboarding, honored
 * only with the app's own Firebase sign-in. An agent (OAuth or a static token) sending it gets
 * nothing extra: agents stay free without reasoning.
 */
export const inOnboarding = (req: express.Request, via: 'token' | 'firebase' | 'oauth' | undefined) =>
  via === 'firebase' && String(req.header('x-aimyear-context') ?? '').trim().toLowerCase() === 'onboarding';

const realVerify: VerifyIdToken = t => { initFirestore(); return getAuth().verifyIdToken(t, true); };

/** The web onboarding (docs/app-first-run.md, "On the web"): the Flutter app built for the
 * browser at app.aimyear.com. It calls this server from another origin, so it is let in by the
 * Origin check and answered with CORS headers; its calls are logged as client "AimYear-web". */
export const WEB_APP_ORIGINS = ['https://app.aimyear.com'];

/** CORS for browsers: the web app, and localhost for running it in development. */
export function corsAllowed(origin: string, extra: string[] = []): boolean {
  if (WEB_APP_ORIGINS.includes(origin) || extra.includes(origin)) return true;
  try { return ['localhost', '127.0.0.1'].includes(new URL(origin).hostname); } catch { return false; }
}

export function createV4App({ tokens, baseUrl, extraOrigins = [], provider, verifyIdToken = realVerify, serviceFor, accountBackend, pro, webhookAuth = process.env.REVENUECAT_WEBHOOK_AUTH, checkout = checkoutConfig(), paddleWebhook = paddleWebhookConfig(), emailOf, fetchFn = (...a) => fetch(...a), afterProChange, posting, weekly, unsubscribeKey: unsubKey = unsubscribeKey(), speech, v4Delete, onboardingQuota = onboardingQuotaFromEnv(), chatModel, chatDaily = chatDailyFromEnv(), push, verifyTick = googleTickVerifier(baseUrl), emailOn = process.env.AIMYEAR_V4_EMAIL === '1', socialWeb = socialWebConfig(), openaiChallenge = process.env.OPENAI_APPS_CHALLENGE }: V4AppOptions) {
  // The posting deps, with the web page's link for answers and WIP's token refresh (src/v4/social-web.ts).
  let withWeb: PostingDeps | null = null;
  const postingDeps = (): PostingDeps => withWeb ??= (() => {
    const base = posting ?? productionPosting();
    const web = socialWeb;
    return {
      ...base,
      connectLink: base.connectLink ?? (web ? (uid: string) => socialLink(baseUrl, web.key, uid, new Date()) : undefined),
      wipRefresh: base.wipRefresh ?? (web?.wip ? (rt: string) => wipRefresh(web.wip!, rt, fetchFn) : undefined),
    };
  })();
  const pushDeps = () => push ?? productionPush();
  const accounts = () => accountBackend ?? firestoreAccountBackend();
  const proCheck = () => pro ?? v4Pro();
  /** Real Pro, else the free first week (src/v4/free-week.ts): what the routes and /tick count as Pro. */
  const proOrFreeWeek = async (uid: string) => (await proCheck().isPro(uid).catch(() => false)) || svcFor(uid).freeWeekActive();
  const emailFor = emailOf ?? (async (uid: string) => (await accounts().authUser(uid))?.email ?? null);
  const accountFor = (uid: string, clientId: string | undefined) => new V4Account(uid, clientId, { backend: accounts(), isPro: u => proCheck().isPro(u), checkout, checkoutBase: baseUrl });
  problems.knowTools(V4_TOOL_NAMES);
  const resourceUrl = new URL('/mcp', baseUrl);
  const oauth = provider ?? new FirestoreOAuthProvider(resourceUrl);
  const resourceMetadata = getOAuthProtectedResourceMetadataUrl(resourceUrl);
  let services: ((uid: string) => V4Service) | null = serviceFor ?? null;
  const svcFor = (uid: string) => (services ??= productionServices())(uid);
  let realWeekly: WeeklyDeps | null = null;
  const weeklyDeps = weekly ?? (() => (realWeekly ??= {
    // Pro or the free first week (src/v4/free-week.ts), like every other Pro check.
    serviceFor: svcFor, pending: postingDeps().pending, isPro: proOrFreeWeek, emailOf: emailFor,
    sender: sesSender(), baseUrl, key: unsubKey, from: process.env.AIMYEAR_REVIEW_FROM?.trim() || DEFAULT_FROM,
  }));
  const onProChange = afterProChange ?? (async (uid: string) => { const svc = svcFor(uid); await armSchedules(svc, postingDeps().pending, await svc.settings(), new Date()); });

  extraOrigins = [...WEB_APP_ORIGINS, ...extraOrigins];
  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  // The web app's calls come from a browser on another origin: preflight and CORS headers.
  app.use((req, res, next) => {
    const origin = req.header('origin');
    if (origin && corsAllowed(origin, extraOrigins)) {
      res.set({
        'Access-Control-Allow-Origin': origin,
        'Vary': 'Origin',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'authorization, content-type, accept, x-aimyear-workplace, x-aimyear-context, mcp-session-id, mcp-protocol-version',
        'Access-Control-Expose-Headers': 'mcp-session-id, www-authenticate',
        'Access-Control-Max-Age': '600',
      });
      if (req.method === 'OPTIONS') { res.status(204).end(); return; }
    }
    next();
  });
  app.get('/health', (_req, res) => { res.json({ ok: true, version: V4_VERSION, rules: rules().version }); });

  app.post('/authorize/approve', express.json({ limit: '16kb' }), (req, res) => {
    oauth.approve(req, res).catch(e => { console.error('[approve]', e); if (!res.headersSent) res.status(500).json({ error: 'Something went wrong. Try again.' }); });
  });
  app.use(mcpAuthRouter({
    provider: oauth, issuerUrl: baseUrl, resourceServerUrl: resourceUrl, scopesSupported: [SCOPE],
    resourceName: 'AimYear', serviceDocumentationUrl: new URL('https://aimyear.com'),
  }));
  // ---- Paddle: a paid AimYear Pro transaction goes to RevenueCat (src/paddle.ts), as on the current service ----
  // Before express.json: the signature is over the raw body. Gifts stay on the current service (docs/v4-cutover.md).
  app.post('/paddle/webhook', express.raw({ type: () => true, limit: '1mb' }), async (req, res) => {
    if (!paddleWebhook || !checkout) { res.status(404).json({ error: 'not set up' }); return; }
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!verifyPaddleSignature(paddleWebhook.secret, req.header('paddle-signature'), raw, new Date())) { res.status(401).json({ error: 'bad signature' }); return; }
    let event: unknown;
    try { event = JSON.parse(raw.toString('utf8')); } catch { res.status(400).json({ error: 'not JSON' }); return; }
    const p = proPurchase(event, checkout);
    if (!p) { res.json({ ok: true, ignored: true }); return; }
    try {
      await postReceipt(fetchFn, paddleWebhook.rcKey, p);
      proCheck().forget(p.uid);
      console.log(`[paddle] ${p.txn} posted to RevenueCat`);
      res.json({ ok: true });
    } catch (e) { console.error(`[paddle] ${p.txn} not posted`, (e as Error).message); res.status(500).json({ error: 'try again' }); }
  });

  // ---- The web checkout page that get_pro_link links to (src/checkout.ts) ----
  app.get('/pro/checkout', async (req, res) => {
    const page = (status: number, html: string, csp = PLAIN_CSP) => {
      res.status(status).set({
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex',
        'X-Frame-Options': 'DENY', 'Referrer-Policy': 'strict-origin', 'Content-Security-Policy': csp,
      }).send(html);
    };
    if (!checkout) { page(404, checkoutInfoPage('off')); return; }
    const uid = verifyCheckoutToken(checkout.key, req.query.t, new Date());
    if (!uid) { page(400, checkoutInfoPage('invalid')); return; }
    try {
      if (await proCheck().isPro(uid)) { page(200, checkoutInfoPage('pro')); return; }
      const email = await emailFor(uid).catch(() => null);
      const nonce = newNonce();
      page(200, checkoutPage(checkout, uid, email, nonce), checkoutCsp(checkout.env, nonce));
    } catch (e) { console.error('[pro/checkout] failed', (e as Error).message); page(500, checkoutInfoPage('invalid')); }
  });

  // ---- OpenAI's plugin dashboard checks the domain by fetching this token as plain text ----
  app.get('/.well-known/openai-apps-challenge', (_req, res) => {
    const token = (openaiChallenge ?? '').trim();
    if (!token) { res.status(404).type('text/plain').send('not set'); return; }
    res.type('text/plain').set('Cache-Control', 'no-store').send(token);
  });

  // ---- Connecting WIP and Bluesky on the web (src/v4/social-web.ts): no MCP tool takes a login ----
  const socialHtml = (res: express.Response, status: number, html: string) => {
    res.status(status).set({
      'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex',
      'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': SOCIAL_CSP,
    }).send(html);
  };
  const socialState = async (uid: string, token: string, message?: { kind: 'ok' | 'error'; text: string }) => {
    const svc = svcFor(uid);
    const [pro, accs] = await Promise.all([proOrFreeWeek(uid).catch(() => false), svc.kit().store.listSocial()]);
    const connected: Partial<Record<Network, string>> = {};
    for (const a of accs) connected[a.network] = a.handle;
    return socialPage({ token, pro, connected, wipOAuth: !!socialWeb?.wip, message });
  };
  const linkUid = (t: unknown) => socialWeb ? verifySignedToken(socialWeb.key, 'social_connect:v1', t, new Date()) : null;
  app.get('/social', async (req, res) => {
    if (!socialWeb) { socialHtml(res, 404, socialInfoPage('off')); return; }
    const uid = linkUid(req.query.t);
    if (!uid) { socialHtml(res, 400, socialInfoPage('invalid')); return; }
    try { socialHtml(res, 200, await socialState(uid, String(req.query.t))); }
    catch (e) { console.error('[social] page failed', (e as Error).message); socialHtml(res, 500, socialInfoPage('invalid')); }
  });
  const form = express.urlencoded({ extended: false, limit: '8kb' });
  const sameSite = (req: express.Request) => { const o = req.header('origin'); return !o || o === 'null' || o === baseUrl.origin; };
  app.post('/social/connect', form, async (req, res) => {
    if (!socialWeb) { socialHtml(res, 404, socialInfoPage('off')); return; }
    const t = String(req.body?.t ?? ''), uid = linkUid(t);
    if (!uid || !sameSite(req)) { socialHtml(res, 400, socialInfoPage('invalid')); return; }
    const network = String(req.body?.network ?? '') as Network;
    if (!NETWORKS.includes(network)) { socialHtml(res, 400, await socialState(uid, t, { kind: 'error', text: 'Choose WIP or Bluesky.' })); return; }
    try {
      const r = await new V4Posting(svcFor(uid), postingDeps()).connect(network === 'wip'
        ? { network, api_key: String(req.body?.api_key ?? '').slice(0, 300) }
        : { network, handle: String(req.body?.handle ?? '').slice(0, 253), app_password: String(req.body?.app_password ?? '').slice(0, 40) }) as { result: string; speak?: string; requests?: { problem: string }[] };
      const ok = r.result === 'done';
      const text = ok ? (r.speak ?? 'Connected.') : r.requests?.length ? r.requests.map(x => x.problem).join(' ') : (r.speak ?? 'Not connected.');
      socialHtml(res, 200, await socialState(uid, t, { kind: ok ? 'ok' : 'error', text }));
    } catch (e) { console.error('[social] connect failed', (e as Error).message); socialHtml(res, 500, await socialState(uid, t, { kind: 'error', text: 'Something went wrong. Try again.' })); }
  });
  app.post('/social/disconnect', form, async (req, res) => {
    if (!socialWeb) { socialHtml(res, 404, socialInfoPage('off')); return; }
    const t = String(req.body?.t ?? ''), uid = linkUid(t);
    if (!uid || !sameSite(req)) { socialHtml(res, 400, socialInfoPage('invalid')); return; }
    const network = String(req.body?.network ?? '') as Network;
    if (!NETWORKS.includes(network)) { socialHtml(res, 400, socialInfoPage('invalid')); return; }
    try {
      const r = await new V4Posting(svcFor(uid), postingDeps()).connect({ network, remove: true }) as { speak?: string };
      socialHtml(res, 200, await socialState(uid, t, { kind: 'ok', text: r.speak ?? 'Disconnected.' }));
    } catch (e) { console.error('[social] disconnect failed', (e as Error).message); socialHtml(res, 500, socialInfoPage('invalid')); }
  });
  // WIP's OAuth: the page's button → wip.co (sign in, allow) → back here with a code.
  app.get('/social/wip/start', (req, res) => {
    const uid = linkUid(req.query.t);
    if (!socialWeb || !uid) { socialHtml(res, 400, socialInfoPage('invalid')); return; }
    const url = wipAuthorizeUrl(baseUrl, socialWeb, uid, new Date());
    if (!url) { socialHtml(res, 404, socialInfoPage('off')); return; }
    res.redirect(302, url);
  });
  app.get('/social/wip/callback', async (req, res) => {
    const uid = socialWeb ? verifySignedToken(socialWeb.key, 'wip_state:v1', req.query.state, new Date()) : null;
    if (!socialWeb?.wip || !uid) { socialHtml(res, 400, socialInfoPage('invalid')); return; }
    const back = socialLink(baseUrl, socialWeb.key, uid, new Date());
    const t = back ? new URL(back.url).searchParams.get('t') ?? '' : '';
    if (typeof req.query.code !== 'string' || !req.query.code || req.query.code.length > 500) {
      socialHtml(res, 200, await socialState(uid, t, { kind: 'error', text: 'WIP was not connected: the sign-in was cancelled or refused.' })); return;
    }
    try {
      const tokens = await wipExchange(baseUrl, socialWeb.wip, req.query.code, fetchFn);
      const r = await new V4Posting(svcFor(uid), postingDeps()).connect({ network: 'wip', wip_oauth: tokens }) as { result: string; speak?: string };
      socialHtml(res, 200, await socialState(uid, t, { kind: r.result === 'done' ? 'ok' : 'error', text: r.speak ?? '' }));
    } catch (e) {
      console.error('[social] WIP callback failed', (e as Error).message);
      socialHtml(res, 200, await socialState(uid, t, { kind: 'error', text: (e as Error).message.startsWith('WIP') ? (e as Error).message : 'WIP was not connected. Try again.' }));
    }
  });

  app.use(express.json({ limit: '1mb' }));

  // ---- RevenueCat: subscription events keep {root}/users/{uid}/pro/main current ----
  app.post('/revenuecat/webhook', async (req, res) => {
    const got = req.header('authorization') ?? '';
    if (!webhookAuth || !got || !sameSecret(got, webhookAuth)) { res.status(401).json({ error: 'unauthorized' }); return; }
    try {
      const updated = await proCheck().applyWebhook(req.body);
      for (const uid of updated) await onProChange(uid).catch(e => console.error('[revenuecat] after Pro change failed', (e as Error).message));
      res.json({ ok: true, updated: updated.length });
    } catch (e) { console.error('[revenuecat] failed', (e as Error).message); res.status(500).json({ error: 'try again' }); }
  });

  if (problems.enabled()) problems.useOutbox(problems.firestoreOutbox(initFirestore));
  const runTick = async (res: express.Response) => {
    try {
      const sent = await problems.drain();
      if (sent) console.log(JSON.stringify({ severity: 'INFO', evt: 'problems_drain', ...sent }));
      const due = await v4Tick({ pending: postingDeps().pending, serviceFor: svcFor, posting: postingDeps(), weekly: weeklyDeps, emailOn, push: pushDeps });
      if (due.auto_posts.posted + due.auto_posts.failed + due.reviews.sent + due.reviews.failed + due.pushes.sent + due.pushes.failed + due.errors) console.log(JSON.stringify({ severity: 'INFO', evt: 'v4_tick', ...due }));
      res.json({ ok: true, problems: sent, ...due });
    } catch (e) { console.error('[tick] failed', (e as Error).message); res.status(500).json({ error: 'try again' }); }
  };
  // Cloud Scheduler, every minute: Google's identity token of AIMYEAR_TICK_INVOKER.
  app.post('/tick', async (req, res) => {
    if (!(await verifyTick((req.header('authorization') ?? '').replace(/^Bearer\s+/i, '').trim()))) { res.status(401).json({ error: 'unauthorized' }); return; }
    await runTick(res);
  });
  // A static token (AIMYEAR_TOKENS) in the path, for scripts.
  app.post('/tick/:token', async (req, res) => {
    if (!tokens.has(String(req.params.token))) { res.status(401).json({ error: 'unauthorized' }); return; }
    await runTick(res);
  });

  // ---- the weekly review email's unsubscribe link (RFC 8058 one-click), v4 settings ----
  // GET shows a confirm button (a link scanner that opens it changes nothing); POST turns the
  // email off: the button, and mail clients' one-click (body List-Unsubscribe=One-Click).
  const unsubToken = (req: express.Request) => String((req.query.t ?? (req.body as { t?: unknown } | undefined)?.t) ?? '');
  const unsubPage = (res: express.Response, status: number, html: string) => { res.status(status).set({ 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }).send(html); };
  app.get('/email/unsubscribe', (req, res) => {
    const t = unsubToken(req);
    if (!unsubKey || !verifyUnsubscribeToken(unsubKey, t)) { unsubPage(res, 400, unsubscribePage('invalid')); return; }
    unsubPage(res, 200, unsubscribePage('confirm', t));
  });
  app.post('/email/unsubscribe', express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
    const uid = unsubKey ? verifyUnsubscribeToken(unsubKey, unsubToken(req)) : null;
    if (!uid) { unsubPage(res, 400, unsubscribePage('invalid')); return; }
    try {
      await svcFor(uid).setSettings({ weekly_review_email: false });
      unsubPage(res, 200, unsubscribePage('done'));
    } catch (e) { console.error('[unsubscribe] failed', (e as Error).message); unsubPage(res, 500, unsubscribePage('invalid')); }
  });

  const identify = async (token: string): Promise<{ uid: string; via: 'token' | 'firebase' | 'oauth'; client: string; clientId?: string } | null | 'invalid'> => {
    if (!token) return null;
    const uid = tokens.get(token);
    if (uid) return { uid, via: 'token', client: `token:${uid}` };
    if (looksLikeJwt(token)) {
      try {
        const d = await verifyIdToken(token);
        if (!d?.uid || d.firebase?.sign_in_provider === 'anonymous') return 'invalid';
        return { uid: d.uid, via: 'firebase', client: 'app' };
      } catch { return 'invalid'; }
    }
    try {
      const info = await oauth.verifyAccessToken(token);
      return { uid: String(info.extra?.uid), via: 'oauth', client: `oauth:${info.clientId.slice(0, 8)}`, clientId: info.clientId };
    } catch { return 'invalid'; }
  };

  // ---- the app's routes: signed in with the same Bearer as /mcp ----
  const signed = (fn: (req: express.Request, res: express.Response, uid: string, via: 'token' | 'firebase' | 'oauth') => Promise<void>) => async (req: express.Request, res: express.Response) => {
    try {
      if (!originAllowed(req.header('origin'), baseUrl, extraOrigins)) { res.status(403).json({ error: 'origin not allowed' }); return; }
      const who = await identify((req.header('authorization') ?? '').replace(/^Bearer\s+/i, '').trim());
      if (!who || who === 'invalid') { res.status(401).set('WWW-Authenticate', `Bearer resource_metadata="${resourceMetadata}"${who === 'invalid' ? ', error="invalid_token"' : ''}`).json({ error: 'sign in required', speak: 'Sign in to AimYear again.' }); return; }
      await fn(req, res, who.uid, who.via);
    } catch (e) {
      if (e instanceof SpeechUnavailable) { res.status(503).json({ error: e.message, code: e.code, speak: e.message }); return; }
      if (e instanceof SpeechRefused || e instanceof CaptureError) { res.status(400).json({ error: e.message, code: e.code, speak: e.message }); return; }
      console.error(`[${req.path}] failed`, (e as Error).message);
      if (!res.headersSent) res.status(500).json({ error: 'Something went wrong. Try again.', speak: 'Something went wrong. Try again.' });
    }
  };
  let realSpeech: SpeechToText | null | undefined;
  const speechOf = () => speech !== undefined ? speech : (realSpeech === undefined ? (realSpeech = googleSpeechFromEnv()) : realSpeech);
  // Spoken ideas (ported from idea-treasury). GET: may the app record for the server? POST: the
  // recording as the body (audio/wav, at most a minute; ?lang=ru-RU) answers { text }; the audio
  // is not kept; 503 speech_unavailable: recognize on the device.
  app.get('/ideas/transcribe', signed(async (_req, res, uid) => { res.set('Cache-Control', 'no-store').json(await new V4Capture(svcFor(uid), speechOf()).speechStatus()); }));
  app.post('/ideas/transcribe', express.raw({ type: 'audio/*', limit: SPEECH_MAX_BYTES }), signed(async (req, res, uid) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw new CaptureError('Send the recording as the request body, with Content-Type audio/wav.');
    const lang = typeof req.query.lang === 'string' ? req.query.lang : 'en-US';
    res.set('Cache-Control', 'no-store').json(await new V4Capture(svcFor(uid), speechOf()).transcribe(req.body, req.header('content-type') ?? '', lang));
  }));
  // POST /ideas/clean { text, language?, about? } answers { text, changed }: misheard words and broken sentences fixed; nothing is saved.
  app.post('/ideas/clean', signed(async (req, res, uid) => {
    const b = (req.body ?? {}) as { text?: unknown; language?: unknown; about?: unknown };
    if (typeof b.text !== 'string') throw new CaptureError('Send the recognized text as { "text": "..." }.');
    res.set('Cache-Control', 'no-store').json(await new V4Capture(svcFor(uid), speechOf()).clean(b.text, typeof b.language === 'string' ? b.language : undefined, typeof b.about === 'string' ? b.about : undefined));
  }));

  // POST /ideas/suggest { language?, reason? } answers { result, speak, ideas: [{ text, why }] }: three
  // whole ideas for the aim (src/v4/idea-suggest.ts); nothing is saved. Pro or the free week (402).
  app.post('/ideas/suggest', signed(async (req, res, uid) => {
    res.set('Cache-Control', 'no-store');
    const r = await new V4IdeaSuggest(svcFor(uid)).suggest((req.body ?? {}) as { language?: unknown; reason?: unknown });
    res.status(r.result === 'refused' && (r as { code?: string }).code === 'pro_required' ? 402 : 200).json(r);
  }));

  // ---- changing the path in the person's own words (src/v4/path-change.ts) ----
  // POST /path/propose { messages, stage?, step?, language? } answers { result, speak, changes, question }:
  // nothing is saved. Pro or the free week (402 pro_required).
  app.post('/path/propose', signed(async (req, res, uid) => {
    res.set('Cache-Control', 'no-store');
    const body = readProposeBody(req.body);
    const r = await new V4PathChange(svcFor(uid)).propose(body);
    res.status(r.result === 'refused' && r.code === 'pro_required' ? 402 : 200).json(r);
  }));
  // POST /path/apply { changes }: what propose returned (or part of it), checked again and written
  // through set_path, edit_step and edit_stage. Free, like those tools.
  app.post('/path/apply', signed(async (req, res, uid) => {
    res.set('Cache-Control', 'no-store');
    res.json(await new V4PathChange(svcFor(uid)).apply((req.body ?? {}).changes));
  }));

  // ---- the app's chat with AimYear (src/v4/chat.ts; docs/app-chat.md) ----
  // POST /chat { messages: [{role: person|aimyear, text}], about?, language? } answers { result, speak,
  // changed, tools }. Pro or the free week (402 pro_required); V4_CHAT_DAILY a day (429 daily_limit).
  let realChat: ChatModel | null | undefined;
  const chatModelOf = () => chatModel !== undefined ? chatModel : (realChat === undefined ? (realChat = chatModelFromEnv()) : realChat);
  // POST /social/link: a fresh one-hour link to the page that connects WIP and Bluesky (the app's
  // Account screen opens it in the browser). 404 when the page is off.
  app.post('/social/link', signed(async (_req, res, uid) => {
    const link = socialWeb ? socialLink(baseUrl, socialWeb.key, uid, new Date()) : null;
    if (!link) { res.status(404).json({ error: 'not available', speak: 'Connecting WIP and Bluesky is not available right now.' }); return; }
    res.set('Cache-Control', 'no-store').json(link);
  }));
  app.post('/chat', signed(async (req, res, uid) => {
    res.set('Cache-Control', 'no-store');
    const r = await new V4Chat(svcFor(uid), { model: chatModelOf(), dailyLimit: chatDaily }).send(readChatBody(req.body));
    const code = (r as { code?: string }).code;
    res.status(r.result === 'refused' ? (code === 'pro_required' ? 402 : code === 'daily_limit' ? 429 : code === 'chat_unavailable' ? 503 : 200) : 200).json(r);
  }));

  // ---- devices for pushes (src/v4/push.ts; docs/notifications.md): the app's Firebase sign-in only ----
  const appOnly = (res: express.Response, via: string) => {
    if (via === 'firebase') return false;
    res.status(403).json({ error: 'Devices are registered by the AimYear app.', code: 'app_only', speak: 'Only the AimYear app registers a device.' });
    return true;
  };
  const tokenOf = (b: unknown) => { const t = (b as { token?: unknown } | undefined)?.token; return typeof t === 'string' && t.length >= 8 && t.length <= 4096 ? t : null; };
  const optToken = (v: unknown) => v === undefined ? undefined : v === null || v === '' ? null : typeof v === 'string' && v.length <= 4096 ? v : undefined;
  // POST /devices { token, platform: ios|android|macos, live_start_token? }: Pro or the free week (402 pro_required).
  app.post('/devices', signed(async (req, res, uid, via) => {
    res.set('Cache-Control', 'no-store');
    if (appOnly(res, via)) return;
    const b = (req.body ?? {}) as { platform?: unknown; live_start_token?: unknown };
    const token = tokenOf(b);
    if (!token || !PLATFORMS.includes(b.platform as Platform)) { res.status(400).json({ error: 'Send { "token": "<FCM token>", "platform": "ios" | "android" | "macos", "live_start_token"?: "..." }.', code: 'bad_request', speak: 'The device could not be registered.' }); return; }
    if (!(await proOrFreeWeek(uid))) { res.status(402).json({ error: 'Notifications are part of AimYear Pro.', code: 'pro_required', speak: 'Notifications are part of AimYear Pro.' }); return; }
    res.json(await registerDevice(svcFor(uid), pushDeps(), { token, platform: b.platform as Platform, live_start_token: optToken(b.live_start_token) }));
  }));
  // POST /devices/unregister { token }: on sign-out or when notifications are turned off.
  app.post('/devices/unregister', signed(async (req, res, uid, via) => {
    res.set('Cache-Control', 'no-store');
    if (appOnly(res, via)) return;
    const token = tokenOf(req.body);
    if (!token) { res.status(400).json({ error: 'Send { "token": "<FCM token>" }.', code: 'bad_request' }); return; }
    res.json(await unregisterDevice(svcFor(uid), pushDeps(), token));
  }));
  // POST /devices/live-activity { token, start_token?, activity_token?, ended? }: the iPhone's Live Activity tokens.
  app.post('/devices/live-activity', signed(async (req, res, uid, via) => {
    res.set('Cache-Control', 'no-store');
    if (appOnly(res, via)) return;
    const b = (req.body ?? {}) as { start_token?: unknown; activity_token?: unknown; ended?: unknown };
    const token = tokenOf(b);
    if (!token) { res.status(400).json({ error: 'Send { "token": "<FCM token>", "start_token"?, "activity_token"?, "ended"? }.', code: 'bad_request' }); return; }
    const r = await reportLive(svcFor(uid), pushDeps(), token, { start_token: optToken(b.start_token), activity_token: optToken(b.activity_token), ended: b.ended === true });
    res.status(r.ok ? 200 : 404).json(r);
  }));

  // POST /account/delete {confirm: true}: the account, its data and the sign-in (src/v4/delete.ts).
  // Only the app's own Firebase sign-in may do it, never an agent's token.
  app.post('/account/delete', signed(async (req, res, uid, via) => {
    res.set('Cache-Control', 'no-store');
    if (via !== 'firebase') { res.status(403).json({ error: 'Delete the account from the AimYear app.', code: 'app_only', speak: 'Deleting the account is done in the AimYear app, signed in as you.' }); return; }
    if ((req.body ?? {}).confirm !== true) { res.status(400).json({ error: 'Pass {"confirm": true} to delete the account and all its data.', code: 'confirm_required', speak: 'Confirm to delete the account.' }); return; }
    const r = await deleteV4Account(uid, v4Delete ?? firestoreV4Delete(initFirestore), accounts());
    proCheck().forget(uid);
    console.log(JSON.stringify({ severity: 'INFO', evt: 'account_deleted', ok: r.ok, deleted: r.deleted }));
    res.status(r.ok ? 200 : 500).json(r);
  }));

  const handle = async (req: express.Request, res: express.Response) => {
    if (!originAllowed(req.header('origin'), baseUrl, extraOrigins)) { res.status(403).json({ error: 'origin not allowed' }); return; }
    const who = await identify((req.header('authorization') ?? '').replace(/^Bearer\s+/i, '').trim());
    const signedIn = who && who !== 'invalid' ? who : null;
    const web = WEB_APP_ORIGINS.includes(req.header('origin') ?? '');
    const ctx: CallContext = { user: signedIn?.uid ?? '', client: web ? 'AimYear-web' : String(req.header('user-agent') ?? '').slice(0, 80), req: String(req.header('x-cloud-trace-context') ?? '').split('/')[0], auth: signedIn?.via ?? 'none', app: 'v4' };
    if (!signedIn && !isPublicBody(req.body)) {
      logRefused(req.body, ctx, 401);
      res.status(401)
        .set('WWW-Authenticate', `Bearer resource_metadata="${resourceMetadata}"${who === 'invalid' ? ', error="invalid_token"' : ''}`)
        .json({ error: who === 'invalid' ? 'invalid or expired token' : 'sign in required', resource_metadata: resourceMetadata });
      return;
    }
    dropUnservedVersionHeader(req);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const base = signedIn ? svcFor(signedIn.uid) : null;
    const svc = base && inOnboarding(req, signedIn?.via) ? base.withOnboarding(onboardingQuota) : base;
    // ChatGPT (its user agent, or an OAuth client registered as ChatGPT) gets the no-commerce surface (rule 5.1).
    let clientName: string | undefined;
    if (signedIn?.via === 'oauth' && signedIn.clientId) { try { clientName = agentName((await oauth.clientsStore.getClient(signedIn.clientId))?.client_name); } catch { /* the user agent decides */ } }
    const noCommerce = isChatGptClient(req.header('user-agent'), clientName);
    const server = buildV4Server(svc, signedIn?.client ?? '', signedIn ? accountFor(signedIn.uid, signedIn.clientId) : null, svc ? new V4Posting(svc, postingDeps()) : null, noCommerce);
    instrument(transport, req.body, ctx);
    res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  };
  const postOnly = (_req: express.Request, res: express.Response) => { res.status(405).set('Allow', 'POST').json({ error: 'stateless server: POST only' }); };
  app.get('/mcp', postOnly); app.delete('/mcp', postOnly);
  app.post('/mcp', (req, res) => handle(req, res).catch(e => { console.error(e); if (!res.headersSent) res.status(500).end(); }));
  app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err?.type === 'entity.parse.failed') { res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
    next(err);
  });
  return app;
}
