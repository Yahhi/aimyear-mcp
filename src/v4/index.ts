#!/usr/bin/env node
/**
 * The v4 service's entry point: `node dist/v4/index.js` (Cloud Run: the same image as the
 * current service, started with this file; scripts/deploy-v4-staging.sh). Remote only.
 *
 * Env: PORT, AIMYEAR_BASE_URL (the staging URL, the OAuth issuer), AIMYEAR_TOKENS
 * ("token=uid,…", for scripts and the scheduler; on Cloud Run from the Secret Manager secret
 * aimyear-v4-tokens, never a plain value), AIMYEAR_V4_ROOT (default v4/main),
 * AIMYEAR_TZ (the timezone before a person sets theirs), TYPESAFE_API_KEY (+ TYPESAFE_MODEL,
 * default jev-latest; without the key the JEV level is skipped), the Claude federation
 * (ANTHROPIC_FEDERATION_RULE_ID, ANTHROPIC_ORGANIZATION_ID, ANTHROPIC_SERVICE_ACCOUNT_ID,
 * ANTHROPIC_WORKSPACE_ID; without them the Claude levels are skipped), the Pro check
 * (AIMYEAR_PRO_UIDS, REVENUECAT_SECRET_KEY, REVENUECAT_WEBHOOK_AUTH), PROBLEMS_PUBLIC_KEY,
 * AIMYEAR_V4_STYLES (off), posting (AIMYEAR_SOCIAL_KEY), the weekly email (AWS_ROLE_ARN,
 * AWS_REGION, AIMYEAR_REVIEW_FROM, AIMYEAR_UNSUBSCRIBE_KEY), the web checkout and Paddle
 * (as on the current service: PADDLE_*, CHECKOUT_LINK_SECRET, REVENUECAT_PADDLE_PUBLIC_KEY),
 * speech (AIMYEAR_SPEECH=off, SPEECH_ENDPOINT).
 */
import { createV4App } from './http.js';
import { rules } from './rules.js';

const port = Number(process.env.PORT ?? 8788);
const tokens = new Map((process.env.AIMYEAR_TOKENS ?? '').split(',').filter(Boolean).map(p => p.split('=') as [string, string]));
if (tokens.size === 0) { console.error('AIMYEAR_TOKENS is required'); process.exit(2); }
const baseUrl = new URL(process.env.AIMYEAR_BASE_URL ?? `http://localhost:${port}`);
const extraOrigins = (process.env.AIMYEAR_ALLOWED_ORIGINS ?? '').split(',').filter(Boolean);
// Fail at start, not on the first write, when the rules file is missing or broken.
const rb = rules();
createV4App({ tokens, baseUrl, extraOrigins }).listen(port, () =>
  console.error(`aimyear v4 on :${port}, public at ${baseUrl.href}, rules ${rb.version}, JEV ${process.env.TYPESAFE_API_KEY ? 'on' : 'off'}, Claude ${process.env.ANTHROPIC_FEDERATION_RULE_ID ? 'on' : 'off'}`));
