/** Local preview of the gift postcard: npx tsx scripts/card-preview.ts, then open the printed URL. In-memory gift, no Firestore, no email. */
import { createApp } from '../src/http.js';
import { checkoutConfig } from '../src/checkout.js';
import { giftConfig, MemoryGifts, newGift } from '../src/gift.js';
import { FirestoreOAuthProvider } from '../src/oauth.js';

const ENV = { PADDLE_ENV: 'sandbox', PADDLE_CLIENT_TOKEN: 'test_preview_client_token_000', PADDLE_PRICE_YEARLY: 'pri_previewyearly', PADDLE_PRICE_MONTHLY: 'pri_previewmonthly', CHECKOUT_LINK_SECRET: 'preview-only-secret-0123456789-0123456789', PADDLE_PRICE_GIFT: 'pri_previewgift' };
const port = Number(process.env.PORT ?? 8787);
const base = new URL(`http://localhost:${port}`);
const checkout = checkoutConfig(ENV, () => {})!;
const store = new MemoryGifts();
await store.create(newGift('txn_preview', {
  to_name: process.env.TO ?? 'Marta', to_email: null, deliver_on: '2026-12-24', tz: 'UTC', from_name: process.env.FROM ?? 'Valentina', from_email: 'me@example.com',
  message: process.env.MSG ?? 'Happy New Year! This is your year for the book. Three months of a little push every day, from me.',
}, new Date(), 'AIM-7KQ2-MX4P-9RTW'));
const app = createApp({
  tokens: new Map(), baseUrl: base, provider: new FirestoreOAuthProvider(new URL('/mcp', base), {} as any), checkout,
  gifts: () => ({ cfg: giftConfig(checkout, ENV, () => {})!, store, baseUrl: base, promo: {} as any, sender: {} as any, isPro: async () => false, afterProChange: async () => {} }),
});
app.listen(port, () => console.log(`${base.href}gift/card?code=AIM-7KQ2-MX4P-9RTW`));
