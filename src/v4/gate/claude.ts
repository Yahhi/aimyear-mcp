/**
 * The Claude levels of the gate: Haiku (level 3) and the strongest model (level 4).
 *
 * Access is the one the server already has (src/social/wip-match.ts, src/gcp-identity.ts):
 * Cloud Run's Google identity token, traded for a short-lived Claude API token through
 * Workload Identity Federation (ANTHROPIC_FEDERATION_RULE_ID, ANTHROPIC_ORGANIZATION_ID,
 * optional ANTHROPIC_SERVICE_ACCOUNT_ID and ANTHROPIC_WORKSPACE_ID). No API key is stored or read.
 *
 * Both answer in structured output (a JSON schema), so the gate never parses free text. The
 * strongest model runs with the server-side refusal fallback on, so a declined review is
 * re-run on the fallback model inside the same call.
 */
import Anthropic from '@anthropic-ai/sdk';
import { oidcFederationProvider } from '@anthropic-ai/sdk/lib/credentials/oidc-federation';
import { googleIdentityToken } from '../../gcp-identity.js';

export type Tier = 'haiku' | 'opus';
export const MODELS: Record<Tier, string> = { haiku: 'claude-haiku-5-5', opus: 'claude-opus-5-5' };
/** USD per million tokens (input, output), first-party API rates as of 2026-11. Haiku's are for prompts up to 100K tokens. */
export const PRICES: Record<string, { in: number; out: number }> = {
  'claude-haiku-5-5': { in: 0.10, out: 0.50 },
  'claude-opus-5-5': { in: 4.00, out: 20.00 },
};
export const costOf = (model: string, inTok: number, outTok: number) => {
  const p = PRICES[model] ?? PRICES['claude-opus-5-5'];
  return (inTok * p.in + outTok * p.out) / 1_000_000;
};

export interface ModelCall {
  tier: Tier;
  /** The rules file and the task: the stable part, cached. */
  system: string;
  /** What changes per person (a working style's addition): after the cached part. */
  extra?: string;
  /** The write and its context, as JSON. */
  input: unknown;
  schema: Record<string, unknown>;
}
export interface ModelAnswer {
  /** The parsed JSON, checked by the gate against its own types. */
  json: unknown;
  /** The model that answered (after a fallback, the fallback model). */
  model: string;
  /** Input tokens as billed (cache writes and reads weighted), for the cost estimate. */
  input_tokens: number;
  output_tokens: number;
}

/** The interface the gate is written against: tests use a fake, production Claude through WIF. */
export interface Reviewer { call(c: ModelCall): Promise<ModelAnswer> }

export class ReviewerUnavailable extends Error {}

/** Claude through Workload Identity Federation, or null when the server has none configured (then both model levels are skipped). */
export function claudeReviewerFromEnv(env: NodeJS.ProcessEnv = process.env): Reviewer | null {
  const rule = env.ANTHROPIC_FEDERATION_RULE_ID, org = env.ANTHROPIC_ORGANIZATION_ID;
  if (!rule || !org) return null;
  let client: Anthropic | null = null;
  const get = () => client ??= new Anthropic({
    credentials: oidcFederationProvider({
      identityTokenProvider: () => googleIdentityToken('https://api.anthropic.com'),
      federationRuleId: rule, organizationId: org,
      serviceAccountId: env.ANTHROPIC_SERVICE_ACCOUNT_ID, workspaceId: env.ANTHROPIC_WORKSPACE_ID,
      baseURL: 'https://api.anthropic.com', fetch,
    }),
    // A tool call waits for the review: short, one retry.
    timeout: 45_000, maxRetries: 1,
  });
  return {
    async call(c) {
      const system: Anthropic.TextBlockParam[] = [{ type: 'text', text: c.system, cache_control: { type: 'ephemeral' } }, ...(c.extra ? [{ type: 'text' as const, text: c.extra }] : [])];
      const messages: Anthropic.MessageParam[] = [{ role: 'user', content: JSON.stringify(c.input) }];
      try {
        let stop: string | null, content: { type: string; text?: string }[], model: string, usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null };
        if (c.tier === 'haiku') {
          const r = await get().messages.create({
            model: MODELS.haiku, max_tokens: 2000, system, messages,
            output_config: { effort: 'low', format: { type: 'json_schema', schema: c.schema } },
          }, { timeout: 15_000 });
          ({ stop_reason: stop, content, model, usage } = r);
        } else {
          const r = await get().beta.messages.create({
            model: MODELS.opus, max_tokens: 8000, system, messages,
            output_config: { effort: 'medium', format: { type: 'json_schema', schema: c.schema } },
            betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
          });
          ({ stop_reason: stop, content, model, usage } = r);
        }
        if (stop !== 'end_turn') throw new ReviewerUnavailable(`${c.tier}: stopped with ${stop}`);
        const text = content.flatMap(b => (b.type === 'text' && b.text ? [b.text] : [])).join('');
        // Input as billed: cache writes cost 1.25x, cache reads 0.1x (the rules file is the cached part).
        const inTok = Math.round(usage.input_tokens + 1.25 * (usage.cache_creation_input_tokens ?? 0) + 0.1 * (usage.cache_read_input_tokens ?? 0));
        return { json: JSON.parse(text), model, input_tokens: inTok, output_tokens: usage.output_tokens };
      } catch (e) {
        if (e instanceof ReviewerUnavailable) throw e;
        // Only the error's class and status: never the request, which holds the person's words.
        if (e instanceof Anthropic.RateLimitError) throw new ReviewerUnavailable(`${c.tier}: rate limited`);
        if (e instanceof Anthropic.APIConnectionError) throw new ReviewerUnavailable(`${c.tier}: could not reach the API`);
        if (e instanceof Anthropic.APIError) throw new ReviewerUnavailable(`${c.tier}: API error ${e.status}`);
        throw new ReviewerUnavailable(`${c.tier}: ${(e as Error).name}`);
      }
    },
  };
}
