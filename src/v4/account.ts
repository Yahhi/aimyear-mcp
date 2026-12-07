/**
 * Account tools carried over to v4 (proposals/backend-redesign.md, "Account and sharing"):
 * the agents connected to the account, and the Pro link. The OAuth tokens and clients are the
 * same Firestore collections the current service uses (src/oauth.ts, src/account.ts), so this
 * only wraps AccountService in the v4 envelope.
 *
 * Pro (src/v4/pro.ts) is read from the new layout, {root}/users/{uid}/pro/main, kept by the
 * RevenueCat webhook and the RevenueCat REST API as on the current service; Paddle purchases on
 * the web reach it through RevenueCat (src/paddle.ts).
 */
import { AccountService, type AccountBackend } from '../account.js';
import { checkoutLink, type CheckoutConfig } from '../checkout.js';
import { done, refused, type Reply } from './envelope.js';
import type { ProCheck } from './pro-line.js';

export interface V4AccountDeps {
  backend: AccountBackend;
  isPro: ProCheck;
  /** The web checkout's settings (src/checkout.ts), or null when Pro is not sold on the web. */
  checkout: CheckoutConfig | null;
  /** The server that serves /pro/checkout (this service, or the current one until cutover). */
  checkoutBase: URL;
  now?: () => Date;
}

export class V4Account {
  private acc: AccountService;
  constructor(private uid: string, clientId: string | undefined, private deps: V4AccountDeps) {
    this.acc = new AccountService(deps.backend, uid, clientId);
  }

  async listAgents(): Promise<Reply> {
    const r = await this.acc.listAgents();
    return done(r.speak, { agents: r.agents });
  }

  async deleteAgent(clientId: string): Promise<Reply> {
    const r = await this.acc.disconnectAgent(clientId);
    if (!r.ok) return refused(r.speak, { code: 'not_found' });
    return done(r.speak, { disconnected: r.disconnected });
  }

  async getProLink(): Promise<Reply> {
    if (await this.deps.isPro(this.uid).catch(() => false)) return done('You already have AimYear Pro: nothing to buy.', { pro: true, url: null });
    const link = this.deps.checkout ? checkoutLink(this.deps.checkoutBase, this.deps.checkout, this.uid, this.deps.now?.() ?? new Date()) : null;
    if (!link) return done('Pro is not sold on the web yet. Get AimYear Pro in the AimYear app (App Store or Google Play).', { pro: false, url: null });
    return done(`Open this link to get AimYear Pro for your account, yearly or monthly: ${link.url}. It works for an hour; ask again for a new one.${link.test_mode ? ' Test mode: no real money is taken (card 4242 4242 4242 4242).' : ''} Once paid, Pro turns on here and in the app within a minute or two.`,
      { pro: false, url: link.url, expires_at: link.expires_at, test_mode: link.test_mode });
  }
}
