/**
 * AimYear Pro as a gift (docs/gifts.md in the AimYear project): someone buys 3 months of Pro
 * for another person on the web, the other person gets a code and redeems it.
 *
 * 1. GET /gift: the gift page. The buyer fills who it is for, their email (optional: empty
 *    means "send the code to me, I'll hand it over"), the day it should arrive, a message and
 *    their own name and email. Paddle's overlay checkout sells the one-time gift price; the
 *    order travels in the transaction's custom data (flat `gift_*` keys).
 * 2. Paddle's transaction.completed reaches POST /paddle/webhook: a transaction with the gift
 *    price becomes users-independent record gifts/{txn} with a new code (create-if-absent, so
 *    a replay changes nothing). The order is checked again here: never trust the page.
 * 3. /tick sends the emails: the buyer's at once (the code, and when the recipient gets it),
 *    the recipient's at 09:00 on the chosen day in the buyer's timezone.
 * 4. GET /gift/redeem?code=…: the recipient signs in (the same Firebase sign-in as the app)
 *    and the page posts the code to POST /gift/redeem. The server grants RevenueCat's
 *    promotional entitlement for three months to that uid, then writes users/{uid}/aim/pro
 *    so the app sees Pro at once. Redeeming is on the web, never in the iOS app: App Review
 *    refuses apps that unlock features with their own codes (guideline 3.1.1); the app only
 *    reads the Pro that is already there (3.1.3(b), multiplatform).
 * 5. A full refund or chargeback (adjustment.created / adjustment.updated, approved) voids an
 *    unused code, or revokes the promotional Pro of a used one.
 *
 * A refund can land while the same code is being redeemed (between the claim and the write
 * after RevenueCat answers). Both sides write with updateIf, so neither overwrites the other:
 * redeem() saves its result only while the gift is still "redeeming" for that uid and takes
 * the grant back when it finds "void"; the refund revokes a gift it finds "redeeming" too.
 *
 * Env: everything of src/checkout.ts (the client token and environment), plus
 *  PADDLE_PRICE_GIFT   pri_… of the one-time "AimYear Pro, 3 months, gift" price
 *  AIMYEAR_GIFT_FROM   optional, default "AimYear <gifts@aimyear.com>"
 * and REVENUECAT_SECRET_KEY (already set for the Pro check) for the promotional grant.
 */
import { randomInt } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { initFirestore } from './store.js';
import { usableUid } from './pro.js';
import { addDays, atLocal, isValidDate, localDate } from './dates.js';
import type { CheckoutConfig } from './checkout.js';
import type { EmailMessage, EmailSender } from './review/deliver.js';

export const GIFT_MONTHS = 3;
export const RC_GIFT_DURATION = 'three_month';
export const DEFAULT_GIFT_FROM = 'AimYear <gifts@aimyear.com>';
export const SUPPORT = 'support@aimyear.com';
export const DELIVER_AT = '09:00';
/** A claim that never finished (the process died mid-grant) is free again after this. */
export const LEASE_MS = 2 * 60_000;
const RC_API = 'https://api.revenuecat.com/v1';

export interface GiftConfig { price: string; checkout: CheckoutConfig; from: string }

/** The gift's settings, or null when PADDLE_PRICE_GIFT is not set (then /gift says "not sold yet"). */
export function giftConfig(checkout: CheckoutConfig | null, env: Record<string, string | undefined> = process.env, warn: (m: string) => void = m => console.error(`[gift] ${m}`)): GiftConfig | null {
  const price = env.PADDLE_PRICE_GIFT?.trim() || '';
  if (!price) return null;
  if (!checkout) { warn('gifts off: the web checkout (PADDLE_ENV, PADDLE_CLIENT_TOKEN, …) is not set up'); return null; }
  if (!/^pri_[a-z0-9]+$/i.test(price)) { warn('gifts off: PADDLE_PRICE_GIFT must be a Paddle price id (pri_…)'); return null; }
  if (price === checkout.prices.yearly || price === checkout.prices.monthly) { warn('gifts off: PADDLE_PRICE_GIFT is a subscription price'); return null; }
  return { price, checkout, from: env.AIMYEAR_GIFT_FROM?.trim() || DEFAULT_GIFT_FROM };
}

// ---- the order the buyer typed ----

export interface GiftOrder {
  to_name: string;
  /** null: the code goes only to the buyer, who hands it over. */
  to_email: string | null;
  /** YYYY-MM-DD in tz: the day the recipient's email goes out. */
  deliver_on: string;
  tz: string;
  from_name: string;
  from_email: string;
  message: string;
}

export const LIMITS = { name: 60, email: 254, message: 400 } as const;
const EMAIL = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/;

const validTz = (tz: string) => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } };
const clean = (v: unknown) => (typeof v === 'string' ? v.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '').trim() : '');

/**
 * The order from the page or from Paddle's custom data, checked. Delivery can be today (or
 * yesterday, for a buyer a few hours behind the server's idea of today) up to a year ahead.
 * With repair (a paid order from Paddle), what does not hold is fixed instead of refused, so
 * someone who paid always gets a code: a bad recipient email becomes "code to the buyer", a
 * bad day becomes today, long text is cut. A bad buyer email stays empty: no buyer email then.
 */
export function parseOrder(x: unknown, now = new Date(), repair = false): { ok: true; order: GiftOrder } | { ok: false; error: string } {
  const o = (x ?? {}) as Record<string, unknown>;
  const pick = (k: string) => clean(o[`gift_${k}`] ?? o[k]);
  const tz = pick('tz') || 'UTC';
  const order: GiftOrder = {
    to_name: pick('to_name'), to_email: pick('to_email').toLowerCase() || null, deliver_on: pick('deliver_on'),
    tz: validTz(tz) ? tz : 'UTC', from_name: pick('from_name'), from_email: pick('from_email').toLowerCase(), message: pick('message'),
  };
  const today = localDate(now, order.tz);
  if (!order.deliver_on) order.deliver_on = today;
  const okEmail = (e: string) => EMAIL.test(e) && e.length <= LIMITS.email;
  const okDay = (d: string) => isValidDate(d) && d >= addDays(today, -1) && d <= addDays(today, 366);
  if (repair) {
    order.to_name = order.to_name.slice(0, LIMITS.name) || 'a friend';
    order.from_name = order.from_name.slice(0, LIMITS.name) || 'A friend';
    if (order.to_email !== null && !okEmail(order.to_email)) order.to_email = null;
    if (!okEmail(order.from_email)) order.from_email = '';
    order.message = order.message.slice(0, LIMITS.message);
    if (!okDay(order.deliver_on)) order.deliver_on = today;
    return { ok: true, order };
  }
  if (!order.to_name || order.to_name.length > LIMITS.name) return { ok: false, error: `Who is it for? A name up to ${LIMITS.name} characters.` };
  if (!order.from_name || order.from_name.length > LIMITS.name) return { ok: false, error: `Your name, up to ${LIMITS.name} characters: the email says who it is from.` };
  if (!okEmail(order.from_email)) return { ok: false, error: 'Your email: the code and the receipt go there.' };
  if (order.to_email !== null && !okEmail(order.to_email)) return { ok: false, error: 'Their email does not look right. Leave it empty to get the code yourself.' };
  if (order.message.length > LIMITS.message) return { ok: false, error: `The message can be up to ${LIMITS.message} characters.` };
  if (!okDay(order.deliver_on)) return { ok: false, error: 'Pick a day from today to a year from now.' };
  return { ok: true, order };
}

/** The order as Paddle custom data: flat string values only. */
export const orderCustomData = (o: GiftOrder): Record<string, string> => ({
  aimyear_gift: '1', gift_to_name: o.to_name, gift_to_email: o.to_email ?? '', gift_deliver_on: o.deliver_on, gift_tz: o.tz,
  gift_from_name: o.from_name, gift_from_email: o.from_email, gift_message: o.message,
});

// ---- codes ----

/** No 0/O, 1/I/L, U: nothing to misread on a printed card. 30^12 codes, so no guessing. */
const ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
export function newCode(): string {
  const group = () => Array.from({ length: 4 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  return `AIM-${group()}-${group()}-${group()}`;
}
/** A code as typed (any case, spaces, missing dashes) in its canonical form, or null. */
export function normalizeCode(input: unknown): string | null {
  if (typeof input !== 'string' || input.length > 60) return null;
  let s = input.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.startsWith('AIM')) s = s.slice(3);
  if (s.length !== 12 || [...s].some(c => !ALPHABET.includes(c))) return null;
  return `AIM-${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8)}`;
}

// ---- the record ----

export type GiftStatus = 'paid' | 'redeeming' | 'redeemed' | 'void';
export interface Gift {
  /** The Paddle transaction id. */
  id: string;
  code: string;
  status: GiftStatus;
  order: GiftOrder;
  createdAt: string;
  /** When the buyer's email is due; null once sent (or never, after a refund). */
  buyerDueAt: string | null;
  buyerSentAt: string | null;
  /** When the recipient's email is due; null once sent, redeemed or voided, or with no recipient email. */
  deliverAt: string | null;
  recipientSentAt: string | null;
  leaseUntil: string | null;
  redeemedBy: string | null;
  redeemedAt: string | null;
  proUntil: string | null;
  voidedAt: string | null;
}

export function newGift(txn: string, order: GiftOrder, now: Date, code = newCode()): Gift {
  return {
    id: txn, code, status: 'paid', order, createdAt: now.toISOString(),
    buyerDueAt: order.from_email ? now.toISOString() : null, buyerSentAt: null,
    deliverAt: order.to_email ? atLocal(order.deliver_on, DELIVER_AT, order.tz).toISOString() : null, recipientSentAt: null,
    leaseUntil: null, redeemedBy: null, redeemedAt: null, proUntil: null, voidedAt: null,
  };
}

export type ClaimResult = { ok: true; gift: Gift } | { ok: false; why: 'unknown' | 'redeemed' | 'void' | 'busy'; gift?: Gift };

export interface GiftStore {
  /** Create-if-absent; false when a gift with this id exists (a replayed notification). */
  create(g: Gift): Promise<boolean>;
  get(id: string): Promise<Gift | null>;
  byCode(code: string): Promise<Gift | null>;
  update(id: string, patch: Partial<Gift>): Promise<void>;
  /** Atomically: applies the patch only when ok(gift) holds. Returns the gift as it was before, or null when unknown. */
  updateIf(id: string, ok: (g: Gift) => boolean, patch: Partial<Gift>): Promise<Gift | null>;
  /** Atomically: a paid gift (or one whose claim lease ran out) becomes redeeming for uid. */
  claim(code: string, uid: string, now: Date): Promise<ClaimResult>;
  /** Gifts with an email due: buyer's or recipient's. */
  due(nowIso: string, limit: number): Promise<{ kind: 'buyer' | 'recipient'; gift: Gift }[]>;
}

function claimDecision(g: Gift | null, uid: string, now: Date): ClaimResult {
  if (!g) return { ok: false, why: 'unknown' };
  if (g.status === 'void') return { ok: false, why: 'void', gift: g };
  if (g.status === 'redeemed') return { ok: false, why: 'redeemed', gift: g };
  if (g.status === 'redeeming' && g.leaseUntil && Date.parse(g.leaseUntil) > now.getTime()) return { ok: false, why: 'busy', gift: g };
  return { ok: true, gift: { ...g, status: 'redeeming', redeemedBy: uid, leaseUntil: new Date(now.getTime() + LEASE_MS).toISOString() } };
}

export class FirestoreGifts implements GiftStore {
  constructor(private readonly db: Firestore = initFirestore()) {}
  private col() { return this.db.collection('gifts'); }
  async create(g: Gift) {
    try { await this.col().doc(g.id).create(g); return true; } catch (e) { if ((e as { code?: number }).code === 6) return false; throw e; }
  }
  async get(id: string) { const s = await this.col().doc(id).get(); return s.exists ? (s.data() as Gift) : null; }
  async byCode(code: string) { const s = await this.col().where('code', '==', code).limit(1).get(); return s.empty ? null : (s.docs[0].data() as Gift); }
  async update(id: string, patch: Partial<Gift>) { await this.col().doc(id).update(patch); }
  async updateIf(id: string, ok: (g: Gift) => boolean, patch: Partial<Gift>) {
    return this.db.runTransaction(async tx => {
      const ref = this.col().doc(id);
      const s = await tx.get(ref);
      if (!s.exists) return null;
      const g = s.data() as Gift;
      if (ok(g)) tx.update(ref, patch);
      return g;
    });
  }
  async claim(code: string, uid: string, now: Date): Promise<ClaimResult> {
    return this.db.runTransaction(async tx => {
      const s = await tx.get(this.col().where('code', '==', code).limit(1));
      const g = s.empty ? null : (s.docs[0].data() as Gift);
      const d = claimDecision(g, uid, now);
      if (d.ok) tx.update(s.docs[0].ref, { status: d.gift.status, redeemedBy: uid, leaseUntil: d.gift.leaseUntil });
      return d;
    });
  }
  async due(nowIso: string, limit: number) {
    // Firestore range filters skip null, so a sent or cancelled email never comes back.
    const [b, r] = await Promise.all([
      this.col().where('buyerDueAt', '<=', nowIso).limit(limit).get(),
      this.col().where('deliverAt', '<=', nowIso).limit(limit).get(),
    ]);
    return [...b.docs.map(d => ({ kind: 'buyer' as const, gift: d.data() as Gift })), ...r.docs.map(d => ({ kind: 'recipient' as const, gift: d.data() as Gift }))];
  }
}

/** The same store in memory, for tests. */
export class MemoryGifts implements GiftStore {
  readonly all = new Map<string, Gift>();
  async create(g: Gift) { if (this.all.has(g.id)) return false; this.all.set(g.id, structuredClone(g)); return true; }
  async get(id: string) { const g = this.all.get(id); return g ? structuredClone(g) : null; }
  async byCode(code: string) { const g = [...this.all.values()].find(x => x.code === code); return g ? structuredClone(g) : null; }
  async update(id: string, patch: Partial<Gift>) { const g = this.all.get(id); if (!g) throw new Error('no gift'); this.all.set(id, { ...g, ...structuredClone(patch) }); }
  async updateIf(id: string, ok: (g: Gift) => boolean, patch: Partial<Gift>) {
    const g = this.all.get(id);
    if (!g) return null;
    const before = structuredClone(g);
    if (ok(before)) this.all.set(id, { ...g, ...structuredClone(patch) });
    return before;
  }
  async claim(code: string, uid: string, now: Date) {
    const d = claimDecision(await this.byCode(code), uid, now);
    if (d.ok) this.all.set(d.gift.id, structuredClone(d.gift));
    return d;
  }
  async due(nowIso: string, limit: number) {
    const out: { kind: 'buyer' | 'recipient'; gift: Gift }[] = [];
    for (const g of this.all.values()) {
      if (g.buyerDueAt !== null && g.buyerDueAt <= nowIso) out.push({ kind: 'buyer', gift: structuredClone(g) });
      if (g.deliverAt !== null && g.deliverAt <= nowIso) out.push({ kind: 'recipient', gift: structuredClone(g) });
    }
    return out.slice(0, limit * 2);
  }
}

// ---- Paddle notifications ----

export type GiftEvent =
  | { kind: 'paid'; txn: string; order: GiftOrder }
  | { kind: 'refunded'; txn: string };

type PaddleEvent = { event_type?: unknown; occurred_at?: unknown; data?: Record<string, unknown> };

/**
 * A gift purchase or a gift refund in a Paddle notification, or null for anything else
 * (Pro subscriptions, the other products in the same Paddle account).
 * The transaction must carry the gift price, so a forged custom data on another product
 * never makes a gift. A refund is recognised by its transaction id: callers look it up.
 */
export function giftEvent(event: unknown, cfg: GiftConfig, now = new Date()): GiftEvent | null {
  const e = event as PaddleEvent;
  const d = e?.data;
  if (!d) return null;
  if (e.event_type === 'transaction.completed') {
    if (typeof d.id !== 'string' || !/^txn_[a-z0-9]+$/i.test(d.id)) return null;
    const items = Array.isArray(d.items) ? (d.items as { price?: { id?: unknown } | null; price_id?: unknown }[]) : [];
    if (!items.some(i => String(i?.price?.id ?? i?.price_id ?? '') === cfg.price)) return null;
    // The order is checked against the day the buyer paid, not the day the notification arrives.
    const paidAt = typeof d.billed_at === 'string' && !Number.isNaN(Date.parse(d.billed_at)) ? new Date(d.billed_at) : now;
    const p = parseOrder(d.custom_data, paidAt, true);
    return p.ok ? { kind: 'paid', txn: d.id, order: p.order } : null;
  }
  if (e.event_type === 'adjustment.created' || e.event_type === 'adjustment.updated') {
    const full = d.type === undefined || d.type === 'full';
    if (d.status !== 'approved' || !(d.action === 'refund' || d.action === 'chargeback') || !full) return null;
    if (typeof d.transaction_id !== 'string' || !/^txn_[a-z0-9]+$/i.test(d.transaction_id)) return null;
    return { kind: 'refunded', txn: d.transaction_id };
  }
  return null;
}

// ---- RevenueCat: the promotional entitlement ----

export interface Promo {
  /** Grants three months of the entitlement; returns when it ends. Throws when RevenueCat does not take it. */
  grant(uid: string): Promise<string | null>;
  revoke(uid: string): Promise<void>;
}

export function revenueCatPromo(f: typeof fetch, key: string | undefined, entitlement: string, now: () => Date = () => new Date()): Promo {
  const call = async (path: string, body: unknown) => {
    if (!key) throw new Error('no RevenueCat key');
    const r = await f(`${RC_API}${path}`, {
      method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) throw new Error(`RevenueCat answered ${r.status}`);
    return r.json().catch(() => null);
  };
  const ent = (uid: string) => `/subscribers/${encodeURIComponent(uid)}/entitlements/${encodeURIComponent(entitlement)}`;
  return {
    async grant(uid) {
      // RevenueCat grants only to a customer it knows (404, code 7259, otherwise: tested
      // 2026-11-30). Someone who redeems before ever opening the app is not one yet, and
      // GET /subscribers/{id} creates the customer.
      if (!key) throw new Error('no RevenueCat key');
      const g = await f(`${RC_API}/subscribers/${encodeURIComponent(uid)}`, { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
      if (!g.ok) throw new Error(`RevenueCat answered ${g.status}`);
      const body = await call(`${ent(uid)}/promotional`, { duration: RC_GIFT_DURATION });
      const exp = (body as { subscriber?: { entitlements?: Record<string, { expires_date?: unknown }> } } | null)?.subscriber?.entitlements?.[entitlement]?.expires_date;
      if (typeof exp === 'string' && !Number.isNaN(Date.parse(exp))) return new Date(Date.parse(exp)).toISOString();
      const t = now(); t.setUTCMonth(t.getUTCMonth() + GIFT_MONTHS);
      return t.toISOString();
    },
    async revoke(uid) { await call(`${ent(uid)}/revoke_promotionals`, {}); },
  };
}

// ---- the service ----

export class GiftError extends Error {
  constructor(readonly code: 'invalid_code' | 'already_redeemed' | 'refunded' | 'busy' | 'already_pro' | 'not_set_up', message: string) { super(message); }
}

export interface GiftDeps {
  cfg: GiftConfig;
  store: GiftStore;
  promo: Promo;
  sender: EmailSender;
  /** The server's public URL, for the redeem link. */
  baseUrl: URL;
  isPro: (uid: string) => Promise<boolean>;
  /** After a grant or revoke: write users/{uid}/aim/pro for the app, queue the weekly review. */
  afterProChange: (uid: string) => Promise<void>;
  now?: () => Date;
}

export const redeemUrl = (base: URL, code: string) => { const u = new URL('/gift/redeem', base); u.searchParams.set('code', code); return u.href; };
/** The postcard page (src/giftcard.ts). */
export const cardUrl = (base: URL, code: string, design?: string) => {
  const u = new URL('/gift/card', base); u.searchParams.set('code', code);
  if (design) u.searchParams.set('d', design);
  return u.href;
};

export const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const niceDate = (date: string) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

/** The email to the person who paid: the code, and what happens next. */
export function buyerEmail(g: Gift, base: URL, from: string): EmailMessage {
  const o = g.order, link = redeemUrl(base, g.code), card = cardUrl(base, g.code);
  const next = o.to_email
    ? `We'll email it to ${o.to_name} (${o.to_email}) on ${niceDate(o.deliver_on)}, in the morning, with your message. The code and a postcard are here too, in case you'd rather hand it over yourself.`
    : `You chose to give it yourself. Send ${o.to_name} the postcard in any chat, print it, or write the code on a card of your own.`;
  const cardLine = `Make it a postcard: ${card}\nPick one of 10 pictures. The card has your message, the code and a QR code that opens the redeem page.`;
  const text = `Thank you, ${o.from_name}.

Your gift for ${o.to_name}: 3 months of AimYear Pro.

Gift code: ${g.code}
Redeem at: ${link}

${next}

${cardLine}

The 3 months start on the day ${o.to_name} redeems the code. Nothing renews after them, and the code doesn't expire.

Paddle sends the receipt for the payment separately. Questions, or a refund within 30 days for any reason: ${SUPPORT}

AimYear · https://aimyear.com`;
  const html = `<div style="font:16px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;max-width:520px;margin:auto;color:#1d1b19">
<p>Thank you, ${esc(o.from_name)}.</p>
<p>Your gift for <b>${esc(o.to_name)}</b>: 3 months of AimYear Pro.</p>
<p style="font:600 22px/1.4 ui-monospace,Menlo,monospace;letter-spacing:1px;background:#f3efe9;border-radius:10px;padding:14px;text-align:center">${esc(g.code)}</p>
<p>Redeem at <a href="${esc(link)}">${esc(link)}</a></p>
<p>${esc(next)}</p>
<p style="text-align:center"><a href="${esc(card)}" style="display:inline-block;background:#2f6b4f;color:#fff;text-decoration:none;font-weight:600;padding:12px 22px;border-radius:10px">Make it a postcard</a></p>
<p style="color:#6b665f;font-size:14px;text-align:center">Pick one of 10 pictures. The card has your message, the code and a QR code that opens the redeem page.</p>
<p style="color:#6b665f;font-size:14px">The 3 months start on the day ${esc(o.to_name)} redeems the code. Nothing renews after them, and the code doesn't expire. Paddle sends the receipt for the payment separately. Questions or a refund (30 days, any reason): <a href="mailto:${SUPPORT}">${SUPPORT}</a></p>
<p style="color:#6b665f;font-size:14px">AimYear · <a href="https://aimyear.com">aimyear.com</a></p></div>`;
  return { to: o.from_email, from, subject: `Your AimYear gift for ${o.to_name}`, text, html, headers: { 'Reply-To': SUPPORT } };
}

/** The email to the person the gift is for. */
export function recipientEmail(g: Gift, base: URL, from: string): EmailMessage {
  const o = g.order, link = redeemUrl(base, g.code);
  const msg = o.message ? `\n${o.from_name} wrote:\n"${o.message}"\n` : '';
  const text = `Hi ${o.to_name},

${o.from_name} gave you 3 months of AimYear Pro.
${msg}
AimYear keeps one aim for your year and a main step for each day. Pro adds reminders on your phone, the running timer on the iPhone Lock Screen and a review email every Sunday.

Your gift code: ${g.code}

1. Open ${link}
2. Sign in or create an account (Google, Apple or email).
3. Get the AimYear app on iPhone or Android and sign in with the same account. Pro is already on.

The 3 months start when you redeem, and nothing is charged after them.

Questions: ${SUPPORT}
AimYear · https://aimyear.com`;
  const html = `<div style="font:16px/1.5 -apple-system,Segoe UI,Roboto,sans-serif;max-width:520px;margin:auto;color:#1d1b19">
<p>Hi ${esc(o.to_name)},</p>
<p><b>${esc(o.from_name)}</b> gave you 3 months of AimYear Pro.</p>
${o.message ? `<blockquote style="margin:0 0 16px;padding:10px 14px;border-left:3px solid #2f6b4f;background:#f3efe9;border-radius:6px">${esc(o.message).replace(/\n/g, '<br>')}</blockquote>` : ''}
<p>AimYear keeps one aim for your year and a main step for each day. Pro adds reminders on your phone, the running timer on the iPhone Lock Screen and a review email every Sunday.</p>
<p style="font:600 22px/1.4 ui-monospace,Menlo,monospace;letter-spacing:1px;background:#f3efe9;border-radius:10px;padding:14px;text-align:center">${esc(g.code)}</p>
<p style="text-align:center"><a href="${esc(link)}" style="display:inline-block;background:#2f6b4f;color:#fff;text-decoration:none;font-weight:600;padding:12px 22px;border-radius:10px">Redeem the gift</a></p>
<p>Sign in or create an account, then get the AimYear app on iPhone or Android and sign in with the same account. Pro is already on.</p>
<p style="color:#6b665f;font-size:14px">The 3 months start when you redeem, and nothing is charged after them. Questions: <a href="mailto:${SUPPORT}">${SUPPORT}</a> · <a href="https://aimyear.com">aimyear.com</a></p></div>`;
  return { to: o.to_email!, from, subject: `${o.from_name} gave you 3 months of AimYear Pro`, text, html, headers: { 'Reply-To': SUPPORT } };
}

export function giftService(deps: GiftDeps) {
  const now = () => (deps.now ?? (() => new Date()))();

  /** One gift event from Paddle. Throws when it should be retried. */
  async function handle(ev: GiftEvent): Promise<string> {
    if (ev.kind === 'paid') {
      if (!ev.order.from_email) console.error(`[gift] ${ev.txn}: no usable buyer email, the code is only in the record`);
      const created = await deps.store.create(newGift(ev.txn, ev.order, now()));
      return created ? 'created' : 'exists';
    }
    const g = await deps.store.get(ev.txn);
    if (!g || g.status === 'void') return 'nothing';
    // Revoke before voiding: a failed revoke leaves the gift as it was, and Paddle's retry tries again.
    let revoked: string | null = null;
    if (g.status === 'redeemed' && g.redeemedBy) { await takeBack(g.redeemedBy); revoked = g.redeemedBy; }
    // Being redeemed right now: revoke too. If the grant lands after this, redeem() finds "void" and takes it back itself.
    if (g.status === 'redeeming' && g.redeemedBy) {
      await takeBack(g.redeemedBy).then(() => { revoked = g.redeemedBy; }, e => console.error(`[gift] ${g.id}: revoke of a gift being redeemed failed`, (e as Error).message));
    }
    const before = await deps.store.updateIf(g.id, x => x.status !== 'void', { status: 'void', voidedAt: now().toISOString(), deliverAt: null, buyerDueAt: null, leaseUntil: null });
    if (!before || before.status === 'void') return 'nothing';
    // Redeemed between the read and the write: take that grant back too. A retry would find "void", so say it loudly.
    if (before.status === 'redeemed' && before.redeemedBy && before.redeemedBy !== revoked) {
      await takeBack(before.redeemedBy).catch(e => console.error(`[gift] ${g.id}: refunded but Pro of ${before.redeemedBy} not revoked, revoke it in RevenueCat by hand`, (e as Error).message));
    }
    return 'voided';
  }

  /** Revokes the gift's promotional Pro and syncs the app. Throws when RevenueCat does not take it. */
  async function takeBack(uid: string) {
    await deps.promo.revoke(uid);
    await deps.afterProChange(uid).catch(e => console.error('[gift] pro sync after revoke failed', (e as Error).message));
  }

  /** Sends the emails that are due. One failure does not stop the others; it is tried next tick. */
  async function sendDue(limit = 20): Promise<{ sent: number; failed: number }> {
    const t = now();
    let sent = 0, failed = 0;
    for (const { kind, gift } of await deps.store.due(t.toISOString(), limit)) {
      try {
        if (kind === 'buyer') {
          await deps.sender.send(buyerEmail(gift, deps.baseUrl, deps.cfg.from));
          await deps.store.update(gift.id, { buyerDueAt: null, buyerSentAt: now().toISOString() });
        } else {
          // Redeemed before the day (handed over by hand) or refunded: nothing to send.
          if (gift.status === 'paid' && gift.order.to_email) await deps.sender.send(recipientEmail(gift, deps.baseUrl, deps.cfg.from));
          await deps.store.update(gift.id, { deliverAt: null, recipientSentAt: gift.status === 'paid' ? now().toISOString() : null });
        }
        sent++;
      } catch (e) { failed++; console.error(`[gift] ${kind} email for ${gift.id} failed`, (e as Error).message); }
    }
    return { sent, failed };
  }

  /** Redeems a code for a signed-in account. */
  async function redeem(uid: string, input: unknown): Promise<{ pro_until: string | null; months: number; speak: string }> {
    if (!usableUid(uid)) throw new GiftError('invalid_code', 'Sign in again, then try the code.');
    const code = normalizeCode(input);
    if (!code) throw new GiftError('invalid_code', 'That is not an AimYear gift code. It looks like AIM-XXXX-XXXX-XXXX.');
    if (await deps.isPro(uid)) throw new GiftError('already_pro', 'This account already has AimYear Pro, so the code stays unused. Redeem it when your Pro ends, or pass it on.');
    const c = await deps.store.claim(code, uid, now());
    if (!c.ok) {
      if (c.why === 'redeemed') throw new GiftError('already_redeemed', c.gift?.redeemedBy === uid ? 'You already redeemed this code: Pro is on for this account.' : 'This code was already redeemed.');
      if (c.why === 'void') throw new GiftError('refunded', 'This gift was refunded, so the code no longer works.');
      if (c.why === 'busy') throw new GiftError('busy', 'This code is being redeemed right now. Try again in a minute.');
      throw new GiftError('invalid_code', 'We could not find this code. Check it letter by letter, or write to support@aimyear.com.');
    }
    // The claim is ours only while the gift is still "redeeming" for this uid: a refund may void it
    // during the grant, or (after the lease) someone else may claim it. Never overwrite either.
    const stillOurs = (g: Gift) => g.status === 'redeeming' && g.redeemedBy === uid;
    let proUntil: string | null;
    try { proUntil = await deps.promo.grant(uid); } catch (e) {
      await deps.store.updateIf(c.gift.id, stillOurs, { status: 'paid', redeemedBy: null, leaseUntil: null }).catch(() => {});
      throw e;
    }
    const at = now().toISOString();
    const before = await deps.store.updateIf(c.gift.id, stillOurs, { status: 'redeemed', redeemedBy: uid, redeemedAt: at, proUntil, leaseUntil: null, deliverAt: null });
    if (!before || !stillOurs(before)) {
      await takeBack(uid).catch(e => console.error(`[gift] ${c.gift.id}: Pro of ${uid} granted on a lost claim, revoke it in RevenueCat by hand`, (e as Error).message));
      if (before?.status === 'void') throw new GiftError('refunded', 'This gift was refunded, so the code no longer works.');
      throw new GiftError('busy', 'This code is being redeemed right now. Try again in a minute.');
    }
    await deps.afterProChange(uid).catch(e => console.error('[gift] pro sync after grant failed', (e as Error).message));
    const until = proUntil ? new Date(proUntil).toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : null;
    return { pro_until: proUntil, months: GIFT_MONTHS, speak: `Pro is on${until ? ` until ${until}` : ''}. Open the AimYear app and sign in with this account.` };
  }

  return { handle, sendDue, redeem };
}

// ---- the pages ----

const STYLE = `:root{--bg:#faf8f5;--card:#fff;--fg:#1d1b19;--muted:#6b665f;--line:#e6e1da;--accent:#2f6b4f;--accent-fg:#fff;--warn:#fff4d6;--soft:#f3efe9}
@media (prefers-color-scheme:dark){:root{--bg:#161514;--card:#1f1e1c;--fg:#f1eee9;--muted:#a39d94;--line:#34312d;--accent:#5fae86;--accent-fg:#0d1a13;--warn:#3a3220;--soft:#2a2826}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:16px}
main{background:var(--card);border:1px solid var(--line);border-radius:16px;max-width:460px;width:100%;padding:28px}
h1{font-size:22px;margin:0 0 6px}p{margin:0 0 16px;color:var(--muted)}b{color:var(--fg)}a{color:var(--accent)}
label{display:block;font-size:14px;font-weight:600;margin:0 0 4px;color:var(--fg)}label span{font-weight:400;color:var(--muted)}
input,textarea{font:inherit;width:100%;min-height:44px;border:1px solid var(--line);border-radius:10px;background:var(--bg);color:var(--fg);padding:8px 12px;margin-bottom:14px}
textarea{min-height:88px;resize:vertical}
button{font:inherit;width:100%;min-height:44px;border-radius:10px;border:1px solid var(--line);background:var(--card);color:var(--fg);cursor:pointer;margin-bottom:10px}
button.go{border:0;background:var(--accent);color:var(--accent-fg);font-weight:600;min-height:48px}button:disabled{opacity:.6;cursor:default}
.test{background:var(--warn);border-radius:10px;padding:10px 12px;font-size:14px;color:var(--fg)}
.code{font:600 20px/1.4 ui-monospace,Menlo,monospace;letter-spacing:1px;background:var(--soft);border-radius:10px;padding:12px;text-align:center;color:var(--fg)}
.price{font-size:15px;color:var(--fg)}.small{font-size:13px}.err{color:#c0392b}.hide{display:none}hr{border:0;border-top:1px solid var(--line);margin:16px 0}`;

export function shell(title: string, body: string, style = ''): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><meta name="color-scheme" content="light dark"><title>${esc(title)}</title><style>${STYLE}${style}</style></head>
<body><main>${body}</main></body></html>`;
}

export const giftOffPage = () => shell('AimYear gift', '<h1>Gifts are not sold yet</h1><p>Check back soon, or get AimYear Pro for yourself in the app.</p>');

const LEGAL = '<p class="small">One payment, nothing renews. By paying you agree to the <a href="https://aimyear.com/terms.html">terms</a>. <a href="https://aimyear.com/privacy.html">Privacy</a>. <a href="https://aimyear.com/refunds.html">Refunds</a>: 30 days, any reason. Paddle handles the payment and sends the receipt.</p>';

/** The gift page: the order form, then Paddle's overlay checkout for the gift price. */
export function giftPage(cfg: GiftConfig, nonce: string): string {
  const data = JSON.stringify({ env: cfg.checkout.env, token: cfg.checkout.clientToken, price: cfg.price, limits: LIMITS }).replace(/</g, '\\u003c');
  const test = cfg.checkout.env === 'sandbox'
    ? '<p class="test"><b>Test mode</b> (Paddle sandbox): no real money is taken. Pay with card 4242 4242 4242 4242, any future date, any 3-digit code.</p>'
    : '';
  const body = `<h1>Give 3 months of AimYear Pro</h1>
<p>For someone with a big aim this year. Pro gives them reminders on their phone, the running timer on the iPhone Lock Screen and a review email every Sunday. <span class="price" id="price"></span></p>
${test}
<form id="order" novalidate>
<label for="to_name">Who is it for?</label><input id="to_name" maxlength="${LIMITS.name}" autocomplete="off" required>
<label for="to_email">Their email <span>(empty: you get the code and a postcard to send yourself)</span></label><input id="to_email" type="email" maxlength="${LIMITS.email}" autocomplete="off">
<label for="deliver_on">When should it arrive?</label><input id="deliver_on" type="date" required>
<label for="message">Your message <span>(optional)</span></label><textarea id="message" maxlength="${LIMITS.message}"></textarea>
<hr>
<label for="from_name">Your name</label><input id="from_name" maxlength="${LIMITS.name}" autocomplete="name" required>
<label for="from_email">Your email <span>(the code and the receipt)</span></label><input id="from_email" type="email" maxlength="${LIMITS.email}" autocomplete="email" required>
<button class="go" id="go" type="submit" disabled>Continue to payment</button>
<p id="msg" class="err small" role="alert"></p>
</form>
${LEGAL}
<section id="done" class="hide"><h1>Thank you</h1><p>The code is on its way to your email. <span id="when"></span></p></section>
<script id="cfg" type="application/json">${data}</script>
<script nonce="${nonce}" src="https://cdn.paddle.com/paddle/v2/paddle.js"></script>
<script nonce="${nonce}">
(function () {
  var cfg = JSON.parse(document.getElementById('cfg').textContent);
  var $ = function (id) { return document.getElementById(id); };
  var say = function (t) { $('msg').textContent = t || ''; };
  var tz = 'UTC'; try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch (e) {}
  var d = new Date(), pad = function (n) { return (n < 10 ? '0' : '') + n; };
  var today = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  var max = new Date(d.getTime() + 365 * 864e5);
  $('deliver_on').value = today; $('deliver_on').min = today;
  $('deliver_on').max = max.getFullYear() + '-' + pad(max.getMonth() + 1) + '-' + pad(max.getDate());
  if (!window.Paddle) { say('The payment page could not load. Check your connection and reload.'); return; }
  if (cfg.env === 'sandbox') Paddle.Environment.set('sandbox');
  var order = null;
  Paddle.Initialize({
    token: cfg.token,
    eventCallback: function (e) {
      if (e && e.name === 'checkout.completed') {
        $('order').classList.add('hide'); $('done').classList.remove('hide');
        $('when').textContent = order && order.to_email ? 'We email ' + order.to_name + ' on the day you picked.' : 'The email has a postcard you can send in any chat, or print.';
      }
      if (e && e.name === 'checkout.error') say('The checkout could not open. Reload the page and try again.');
    },
  });
  Paddle.PricePreview({ items: [{ priceId: cfg.price, quantity: 1 }] }).then(function (r) {
    var li = (r.data.details.lineItems || [])[0];
    if (li) $('price').textContent = li.formattedTotals.total + ', paid once.';
  }).catch(function () {});
  var emailOk = function (s) { return /^[^\\s@<>"',;]+@[^\\s@<>"',;]+\\.[^\\s@<>"',;]+$/.test(s); };
  $('go').disabled = false;
  $('order').onsubmit = function (e) {
    e.preventDefault(); say();
    var v = function (id) { return $(id).value.trim(); };
    var o = { to_name: v('to_name'), to_email: v('to_email').toLowerCase(), deliver_on: v('deliver_on') || today, tz: tz, from_name: v('from_name'), from_email: v('from_email').toLowerCase(), message: v('message') };
    if (!o.to_name) return say('Who is it for?');
    if (o.to_email && !emailOk(o.to_email)) return say('Their email does not look right. Leave it empty to get the code yourself.');
    if (o.deliver_on < today) return say('Pick a day from today on.');
    if (!o.from_name) return say('Your name: the email says who it is from.');
    if (!emailOk(o.from_email)) return say('Your email: the code and the receipt go there.');
    order = o;
    var custom = { aimyear_gift: '1' };
    Object.keys(o).forEach(function (k) { custom['gift_' + k] = o[k]; });
    Paddle.Checkout.open({ items: [{ priceId: cfg.price, quantity: 1 }], customer: { email: o.from_email }, customData: custom, settings: { displayMode: 'overlay', variant: 'one-page' } });
  };
})();
</script>`;
  return shell('Give AimYear Pro', body);
}

export interface FirebaseWeb { apiKey: string; authDomain: string; projectId: string; appId: string }

/** The redeem page: sign in with the app's account, then the code is posted to POST /gift/redeem. */
export function redeemPage(code: string | null, firebase: FirebaseWeb, appLinks: { ios: string; android: string }): string {
  const data = JSON.stringify({ code, firebase, links: appLinks }).replace(/</g, '\\u003c');
  const body = `<h1>Redeem your AimYear gift</h1>
<p>3 months of AimYear Pro, starting today. Nothing is charged after them.</p>
<label for="code">Gift code</label><input id="code" class="code" autocomplete="off" autocapitalize="characters" placeholder="AIM-XXXX-XXXX-XXXX">
<section id="signin">
  <p class="small">Sign in with the account you use (or will use) in the AimYear app.</p>
  <button id="google" type="button">Continue with Google</button>
  <button id="apple" type="button">Continue with Apple</button>
  <hr>
  <form id="emailForm"><input id="email" type="email" autocomplete="email" placeholder="Email" required>
  <input id="password" type="password" autocomplete="current-password" placeholder="Password" required>
  <button type="submit">Sign in with email</button></form>
  <p class="small">New to AimYear? <a href="#" id="create">Create an account</a> with this email and password.</p>
</section>
<section id="ready" class="hide">
  <p>Signed in as <b id="who"></b>.</p>
  <button class="go" id="redeem" type="button">Redeem</button>
  <button id="switch" type="button" class="small">Use another account</button>
</section>
<section id="done" class="hide">
  <h1>Pro is on</h1><p id="doneText"></p>
  <p><a id="ios" href="#">Get the app on iPhone</a> · <a id="android" href="#">on Android</a></p>
  <p class="small">Sign in to the app with the same account. If you use AimYear through Claude or ChatGPT, Pro works there too.</p>
</section>
<p id="msg" class="err" role="alert"></p>
<script id="cfg" type="application/json">${data}</script>
<script type="module">
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js';
import { getAuth, GoogleAuthProvider, OAuthProvider, signInWithPopup, signInWithEmailAndPassword, createUserWithEmailAndPassword, onAuthStateChanged, signOut } from 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
const cfg = JSON.parse(document.getElementById('cfg').textContent);
const auth = getAuth(initializeApp(cfg.firebase));
const $ = id => document.getElementById(id);
const say = t => { $('msg').textContent = t || ''; };
const fail = e => say((e && e.code === 'auth/invalid-credential') ? 'Wrong email or password.' : (e && e.message) || String(e));
if (cfg.code) $('code').value = cfg.code;
history.replaceState(null, '', location.pathname);
$('ios').href = cfg.links.ios; $('android').href = cfg.links.android;
onAuthStateChanged(auth, u => {
  const ok = u && !u.isAnonymous;
  $('signin').classList.toggle('hide', !!ok); $('ready').classList.toggle('hide', !ok);
  if (ok) $('who').textContent = u.email || u.displayName || 'your account';
});
$('google').onclick = () => signInWithPopup(auth, new GoogleAuthProvider()).catch(fail);
$('apple').onclick = () => { const p = new OAuthProvider('apple.com'); p.addScope('email'); signInWithPopup(auth, p).catch(fail); };
$('emailForm').onsubmit = e => { e.preventDefault(); say(); signInWithEmailAndPassword(auth, $('email').value, $('password').value).catch(fail); };
$('create').onclick = e => { e.preventDefault(); say(); createUserWithEmailAndPassword(auth, $('email').value, $('password').value).catch(fail); };
$('switch').onclick = () => signOut(auth);
$('redeem').onclick = async () => {
  say(); $('redeem').disabled = true;
  try {
    const token = await auth.currentUser.getIdToken(true);
    const r = await fetch('/gift/redeem', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify({ code: $('code').value }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.speak || j.error || 'Something went wrong. Try again.');
    $('code').disabled = true; $('ready').classList.add('hide'); $('done').classList.remove('hide');
    $('doneText').textContent = j.speak;
  } catch (e) { fail(e); $('redeem').disabled = false; }
};
</script>`;
  return shell('Redeem your AimYear gift', body);
}

