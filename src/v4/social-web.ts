/**
 * Connecting WIP and Bluesky on the web, not in a chat (decided 2026-12-18: OpenAI's plugin
 * review, rule 4.2b, refused a tool that takes an API key or an app password; Valentina: "the
 * send should be set from the site or from the app"). No MCP tool takes a login any more.
 *
 * The page: GET /social?t=<uid>.<expiry>.<HMAC>, a short-lived signed link, like the web
 * checkout's (src/checkout.ts). The link is the proof: no sign-in on the page, it works for an
 * hour, and it only ever changes the connections of the uid inside it. Links come from
 * POST /social/link (the app and agents, signed in) and from the posting tools' answers when
 * nothing is connected (connect_url).
 *  - WIP: "Connect WIP" goes through WIP's OAuth (wip.co/oauth/authorize, scopes public write)
 *    when WIP_OAUTH_CLIENT_ID and WIP_OAUTH_CLIENT_SECRET are set; until then the page takes the
 *    WIP API key in a form on this page.
 *  - Bluesky: the handle and an app password in a form on this page (atproto OAuth later).
 *  - Disconnect either one.
 * The login is checked against the network, sealed (src/social/crypto.ts) and never shown again,
 * through the same V4Posting.connect as before.
 *
 * Env: SOCIAL_LINK_SECRET (32+ characters), else CHECKOUT_LINK_SECRET (the HMAC label differs,
 * so a checkout link is never a connect link). Without either, there is no page.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { usableUid } from '../pro.js';
import type { Network } from './types.js';

export const SOCIAL_LINK_TTL_MS = 60 * 60_000;
export const WIP_STATE_TTL_MS = 15 * 60_000;
export const WIP_AUTHORIZE = 'https://wip.co/oauth/authorize';
export const WIP_TOKEN = 'https://wip.co/oauth/token';
export const WIP_SCOPES = 'public write';

export interface WipOAuth { clientId: string; clientSecret: string }
export interface SocialWebConfig { key: Buffer; wip: WipOAuth | null }

export function socialWebConfig(env: Record<string, string | undefined> = process.env): SocialWebConfig | null {
  const secret = (env.SOCIAL_LINK_SECRET?.trim() || env.CHECKOUT_LINK_SECRET?.trim() || '');
  if (secret.length < 32) return null;
  const id = env.WIP_OAUTH_CLIENT_ID?.trim(), sec = env.WIP_OAUTH_CLIENT_SECRET?.trim();
  return { key: Buffer.from(secret, 'utf8'), wip: id && sec ? { clientId: id, clientSecret: sec } : null };
}

type Label = 'social_connect:v1' | 'wip_state:v1';
const sig = (key: Buffer, label: Label, uid: string, exp: number) => createHmac('sha256', key).update(`${label}:${uid}:${exp}`).digest('base64url');

export function signedToken(key: Buffer, label: Label, uid: string, expiresAt: Date): string {
  const exp = Math.floor(expiresAt.getTime() / 1000);
  return `${uid}.${exp}.${sig(key, label, uid, exp)}`;
}

/** The uid a token was made for, or null when it is not one of ours, is for another use, or has expired. */
export function verifySignedToken(key: Buffer, label: Label, token: unknown, now: Date): string | null {
  if (typeof token !== 'string' || token.length > 300) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [uid, expText, got] = parts;
  if (!usableUid(uid) || !/^\d{1,12}$/.test(expText)) return null;
  const exp = Number(expText);
  const want = Buffer.from(sig(key, label, uid, exp)), have = Buffer.from(got);
  if (have.length !== want.length || !timingSafeEqual(have, want)) return null;
  return exp * 1000 > now.getTime() ? uid : null;
}

export interface SocialLink { url: string; expires_at: string }

export function socialLink(base: URL, key: Buffer, uid: string, now: Date): SocialLink | null {
  if (!usableUid(uid)) return null;
  const expiresAt = new Date(now.getTime() + SOCIAL_LINK_TTL_MS);
  const u = new URL('/social', base);
  u.searchParams.set('t', signedToken(key, 'social_connect:v1', uid, expiresAt));
  return { url: u.href, expires_at: new Date(Math.floor(expiresAt.getTime() / 1000) * 1000).toISOString() };
}

export const wipRedirectUri = (base: URL) => new URL('/social/wip/callback', base).href;

export function wipAuthorizeUrl(base: URL, cfg: SocialWebConfig, uid: string, now: Date): string | null {
  if (!cfg.wip) return null;
  const u = new URL(WIP_AUTHORIZE);
  u.searchParams.set('client_id', cfg.wip.clientId);
  u.searchParams.set('redirect_uri', wipRedirectUri(base));
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', WIP_SCOPES);
  u.searchParams.set('state', signedToken(cfg.key, 'wip_state:v1', uid, new Date(now.getTime() + WIP_STATE_TTL_MS)));
  return u.href;
}

/** WIP's OAuth tokens as the sealed secret keeps them (strings only). */
export interface WipTokens { accessToken: string; refreshToken?: string; expiresAt?: string }

async function wipTokenCall(body: Record<string, string>, f: typeof fetch, now: Date): Promise<WipTokens> {
  let r: Response;
  try {
    r = await f(WIP_TOKEN, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(body).toString(), signal: AbortSignal.timeout(15000) });
  } catch { throw new Error('WIP did not answer. Try again later.'); }
  const j = await r.json().catch(() => null) as any;
  // Never WIP's free text: only its error name, as in src/social/clients.ts.
  if (!r.ok || typeof j?.access_token !== 'string') {
    const why = /^[a-z_]{3,40}$/.test(String(j?.error ?? '')) ? ` (${j.error})` : '';
    throw new Error(`WIP refused the sign-in${why}. Try again.`);
  }
  const out: WipTokens = { accessToken: j.access_token };
  if (typeof j.refresh_token === 'string' && j.refresh_token) out.refreshToken = j.refresh_token;
  if (Number.isFinite(j.expires_in) && j.expires_in > 0) out.expiresAt = new Date(now.getTime() + Number(j.expires_in) * 1000).toISOString();
  return out;
}

export const wipExchange = (base: URL, oauth: WipOAuth, code: string, f: typeof fetch = fetch, now = new Date()) =>
  wipTokenCall({ grant_type: 'authorization_code', code, redirect_uri: wipRedirectUri(base), client_id: oauth.clientId, client_secret: oauth.clientSecret }, f, now);

export const wipRefresh = (oauth: WipOAuth, refreshToken: string, f: typeof fetch = fetch, now = new Date()) =>
  wipTokenCall({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: oauth.clientId, client_secret: oauth.clientSecret }, f, now);

// ---------- the page ----------

/** No script at all: forms post back to this origin only, and the page is never framed. */
export const SOCIAL_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

export interface SocialPageState {
  token: string;
  pro: boolean;
  connected: Partial<Record<Network, string>>; // network -> handle
  wipOAuth: boolean;
  message?: { kind: 'ok' | 'error'; text: string };
}

const STYLE = `body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#f6f7f9;color:#1d2330;margin:0;padding:32px 16px}
main{max-width:520px;margin:0 auto;background:#fff;border-radius:16px;padding:28px;box-shadow:0 2px 12px rgba(0,0,0,.06)}
h1{font-size:1.35rem;margin:0 0 6px}p{line-height:1.5}.muted{color:#5b6475;font-size:.92rem}
section{border-top:1px solid #e6e8ec;padding-top:18px;margin-top:18px}h2{font-size:1.05rem;margin:0 0 8px}
label{display:block;font-size:.88rem;margin:10px 0 4px}input{width:100%;box-sizing:border-box;padding:10px;border:1px solid #cdd2da;border-radius:8px;font-size:1rem}
button,.btn{display:inline-block;margin-top:12px;padding:10px 16px;border:0;border-radius:8px;background:#0f9d8a;color:#fff;font-size:.95rem;text-decoration:none;cursor:pointer}
.link{background:none;color:#b3261e;padding:0;margin-left:8px}.note{padding:10px 12px;border-radius:8px;margin:12px 0}
.ok{background:#e6f6f1;color:#0b6b5d}.error{background:#fdecea;color:#8a1c14}form.inline{display:inline}`;

export function socialPage(s: SocialPageState): string {
  const t = esc(s.token);
  const disconnect = (n: Network) => `<form class="inline" method="post" action="/social/disconnect"><input type="hidden" name="t" value="${t}"><input type="hidden" name="network" value="${n}"><button class="link" type="submit">Disconnect</button></form>`;
  const wip = s.connected.wip
    ? `<p>Connected as <strong>${esc(s.connected.wip)}</strong>.${disconnect('wip')}</p>`
    : !s.pro ? '<p class="muted">Not connected.</p>'
      : s.wipOAuth
        ? `<p class="muted">You sign in on wip.co and allow AimYear to post todos. AimYear never sees your password.</p><a class="btn" href="/social/wip/start?t=${encodeURIComponent(s.token)}">Connect WIP</a>`
        : `<form method="post" action="/social/connect"><input type="hidden" name="t" value="${t}"><input type="hidden" name="network" value="wip">
<label for="k">Your WIP API key (wip.co/api, API keys)</label><input id="k" name="api_key" type="password" autocomplete="off" required maxlength="300" placeholder="wip_sk_...">
<button type="submit">Connect WIP</button></form>`;
  const bsky = s.connected.bluesky
    ? `<p>Connected as <strong>${esc(s.connected.bluesky)}</strong>.${disconnect('bluesky')}</p>`
    : !s.pro ? '<p class="muted">Not connected.</p>'
      : `<form method="post" action="/social/connect"><input type="hidden" name="t" value="${t}"><input type="hidden" name="network" value="bluesky">
<label for="h">Handle</label><input id="h" name="handle" autocomplete="username" required maxlength="253" placeholder="name.bsky.social">
<label for="p">App password (Bluesky, Settings, Privacy and security, App passwords). Never your account password.</label><input id="p" name="app_password" type="password" autocomplete="off" required maxlength="40" placeholder="xxxx-xxxx-xxxx-xxxx">
<button type="submit">Connect Bluesky</button></form>`;
  const note = s.message ? `<div class="note ${s.message.kind}">${esc(s.message.text)}</div>` : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>AimYear: where your progress is posted</title><style>${STYLE}</style></head><body><main>
<h1>Where AimYear posts your progress</h1>
<p class="muted">AimYear posts to WIP and Bluesky only when you ask, and by itself only for work you made public. The login is checked, stored encrypted and never shown again.</p>
${s.pro ? '' : '<p class="note error">Posting your progress is part of AimYear Pro.</p>'}${note}
<section><h2>WIP</h2>${wip}</section>
<section><h2>Bluesky</h2>${bsky}</section>
<p class="muted">This page works for an hour. Open it again from the AimYear app (Account) or ask your agent for a new link.</p>
</main></body></html>`;
}

export function socialInfoPage(kind: 'invalid' | 'off'): string {
  const text = kind === 'off' ? 'Connecting WIP and Bluesky on the web is not available right now.'
    : 'This link has expired or is not valid. Open it again from the AimYear app (Account), or ask your agent for a new link.';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>AimYear</title><style>${STYLE}</style></head><body><main><h1>AimYear</h1><p>${esc(text)}</p></main></body></html>`;
}
