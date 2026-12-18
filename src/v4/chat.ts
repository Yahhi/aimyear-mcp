/**
 * The app's chat with AimYear (decided 2026-12-18, Valentina: "in the app there should be chat
 * window to discuss the plan with AI like I do here"; then "implement the chat itself and why on
 * long press"). docs/app-chat.md.
 *
 * POST /chat { messages, about?, language? }: AimYear's own model on our keys, with the same tools
 * an agent has (an allowlist of them), run in-process as the signed-in person: every write passes
 * the gate exactly as an agent's would. The conversation lives on the device; the app sends its
 * text each time. Pro or the free week, and at most V4_CHAT_DAILY messages a day (default 40).
 */
import Anthropic from '@anthropic-ai/sdk';
import { oidcFederationProvider } from '@anthropic-ai/sdk/lib/credentials/oidc-federation';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { localDate } from '../dates.js';
import { googleIdentityToken } from '../gcp-identity.js';
import { CaptureError } from './capture.js';
import { refused, type Reply } from './envelope.js';
import type { V4Service } from './service.js';
import { registerV4Tools, V4_SKILL } from './tools.js';

export class ChatError extends CaptureError {}

export const MAX_MESSAGES = 30;
export const MAX_MESSAGE_CHARS = 4000;
/** Model calls in one reply: tool rounds plus the answer. */
export const MAX_ROUNDS = 10;
const MAX_RESULT_CHARS = 30_000;

/**
 * What the chat may do. An allowlist, so a tool added to the server later is not in the chat until
 * someone decides it belongs here. Left out: the timer (the app has its buttons, and the timer
 * moves only when the person starts it), deleting (entries, vault items, agents), the aim itself
 * and the week's shape and routines (whole-replacement writes), settings, social posting, Pro links.
 */
export const CHAT_TOOLS = [
  'get_brief', 'get_path', 'list_entries', 'get_settings', 'get_review', 'recall', 'get_routines',
  'set_plan', 'edit_plan_item', 'edit_step', 'edit_stage', 'set_path',
  'add_entry', 'edit_entry', 'record_progress', 'remember', 'edit_memory', 'describe_day',
] as const;
const READS = new Set(['get_brief', 'get_path', 'list_entries', 'get_settings', 'get_review', 'recall', 'get_routines']);

export interface ChatMessage { role: 'person' | 'aimyear'; text: string }
/** What the person long-pressed in the app ("Why?"), so the first question has its subject. */
export interface ChatAbout { kind: 'push_first' | 'plan_item' | 'routine' | 'next_step' | 'step' | 'stage'; id: string | null; title: string }
export interface ChatBody { messages: ChatMessage[]; about: ChatAbout | null; language: string | null }

const ABOUT_KINDS: ChatAbout['kind'][] = ['push_first', 'plan_item', 'routine', 'next_step', 'step', 'stage'];

export function readChatBody(raw: unknown): ChatBody {
  const b = (raw ?? {}) as Record<string, unknown>;
  if (!Array.isArray(b.messages) || !b.messages.length) throw new ChatError('Send { "messages": [{ "role": "person", "text": "..." }] }.');
  const messages = b.messages.slice(-MAX_MESSAGES).map((m, i): ChatMessage => {
    const o = (m ?? {}) as Record<string, unknown>;
    if ((o.role !== 'person' && o.role !== 'aimyear') || typeof o.text !== 'string') throw new ChatError(`Message ${i + 1}: role is "person" or "aimyear", text a string.`);
    return { role: o.role, text: o.text.slice(0, MAX_MESSAGE_CHARS) };
  }).filter(m => m.text.trim());
  if (!messages.length || messages[messages.length - 1].role !== 'person') throw new ChatError('The last message is the person\'s.');
  let about: ChatAbout | null = null;
  const a = b.about as Record<string, unknown> | undefined | null;
  if (a && typeof a === 'object' && ABOUT_KINDS.includes(a.kind as ChatAbout['kind']) && typeof a.title === 'string') {
    about = { kind: a.kind as ChatAbout['kind'], id: typeof a.id === 'string' ? a.id.slice(0, 80) : null, title: a.title.slice(0, 300) };
  }
  const language = typeof b.language === 'string' && /^[a-z]{2}(-[A-Za-z]{2})?$/.test(b.language) ? b.language : null;
  return { messages, about, language };
}

// ---------- the model ----------

export interface ChatTurnRequest {
  system: Anthropic.Beta.BetaTextBlockParam[];
  tools: Anthropic.Beta.BetaTool[];
  messages: Anthropic.Beta.BetaMessageParam[];
}
export interface ChatTurnAnswer {
  content: Anthropic.Beta.BetaContentBlock[];
  stop_reason: string | null;
  model: string;
  /** Billed input (cache writes 1.25x, reads 0.1x) and output tokens, for the cost line. */
  input_tokens: number;
  output_tokens: number;
}
/** The interface the chat is written against: tests use a fake, production Claude through WIF. */
export interface ChatModel { readonly model: string; turn(r: ChatTurnRequest): Promise<ChatTurnAnswer> }

export class ChatUnavailable extends Error {}

/** USD per million tokens, first-party rates (2026-11). */
const PRICES: Record<string, { in: number; out: number }> = {
  'claude-opus-5-5': { in: 4, out: 20 }, 'claude-sonnet-5-5': { in: 2, out: 10 }, 'claude-haiku-5-5': { in: 0.1, out: 0.5 },
};
export const chatCost = (model: string, inTok: number, outTok: number) => {
  const p = PRICES[model] ?? PRICES['claude-opus-5-5'];
  return (inTok * p.in + outTok * p.out) / 1_000_000;
};

/**
 * Claude through Workload Identity Federation, as the gate (src/v4/gate/claude.ts): no API key.
 * V4_CHAT_MODEL picks the model (default claude-opus-5-5), V4_CHAT_EFFORT its effort (default low:
 * a chat answer, not a review). The server-side refusal fallback is on. Null without WIF.
 */
export function chatModelFromEnv(env: NodeJS.ProcessEnv = process.env): ChatModel | null {
  const rule = env.ANTHROPIC_FEDERATION_RULE_ID, org = env.ANTHROPIC_ORGANIZATION_ID;
  if (!rule || !org) return null;
  const model = env.V4_CHAT_MODEL?.trim() || 'claude-opus-5-5';
  const effortEnv = env.V4_CHAT_EFFORT?.trim();
  const effort = effortEnv === 'medium' || effortEnv === 'high' ? effortEnv : 'low';
  let client: Anthropic | null = null;
  const get = () => client ??= new Anthropic({
    credentials: oidcFederationProvider({
      identityTokenProvider: () => googleIdentityToken('https://api.anthropic.com'),
      federationRuleId: rule, organizationId: org,
      serviceAccountId: env.ANTHROPIC_SERVICE_ACCOUNT_ID, workspaceId: env.ANTHROPIC_WORKSPACE_ID,
      baseURL: 'https://api.anthropic.com', fetch,
    }),
    // The person waits for the answer: one retry.
    timeout: 60_000, maxRetries: 1,
  });
  return {
    model,
    async turn(r) {
      try {
        const m = await get().beta.messages.create({
          model, max_tokens: 16000, system: r.system, tools: r.tools, messages: r.messages,
          output_config: { effort },
          betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
        });
        const u = m.usage;
        const inTok = Math.round(u.input_tokens + 1.25 * (u.cache_creation_input_tokens ?? 0) + 0.1 * (u.cache_read_input_tokens ?? 0));
        return { content: m.content, stop_reason: m.stop_reason, model: m.model, input_tokens: inTok, output_tokens: u.output_tokens };
      } catch (e) {
        // Only the error's class and status: never the request, which holds the person's words.
        if (e instanceof Anthropic.RateLimitError) throw new ChatUnavailable('rate limited');
        if (e instanceof Anthropic.APIConnectionError) throw new ChatUnavailable('could not reach the API');
        if (e instanceof Anthropic.APIError) throw new ChatUnavailable(`API error ${e.status}`);
        throw new ChatUnavailable((e as Error).name);
      }
    },
  };
}

// ---------- the prompt ----------

const SYSTEM = `You are AimYear, talking with the signed-in person inside the AimYear app. AimYear keeps one big aim for the year, a path of stages and steps toward it, today's plan, and an honest record of what moved. You have AimYear's own tools; each acts as this person, and every write is reviewed by AimYear's gate exactly as when their own AI agent calls it.

How to answer:
- Read before you answer: get_brief for today (the aim, push first and its why, today's plan, the next steps, the week), get_path for the whole path with step ids. Never guess an id or a fact you can read.
- "Why is X in my plan?" or "why push this first?": answer from what the tools return (push_first.why, the stage the step belongs to, hard or not, what the week shows). If the reason no longer holds (the person says it does not fit), say so plainly and offer the change that fixes it: replace the step, move it later, stop it with a reason, or plan another main step for today.
- Change things only when the person asks for it or says yes to your offer. Then call the tool, and say in one short sentence what changed. If a write comes back needs_changes, fix what it asks and try once more; if refused, say why.
- Nothing ends silently: a stopped step has a stop_reason in the person's words; a done step has a done_note saying what came back.
- Today's plan has exactly one main step toward the aim. To swap it, call set_plan with the new main step and keep the other items by their ids.
- Do not start, pause or stop the timer, and do not delete anything: the app has its own buttons for those. If asked, say where: the Start and Stop buttons on Today, or swipe on an entry.
- Short and plain: two to five sentences, no headings, no tables, no bold. Lists only when the person asks for options. Answer in the person's language.
- When a tool result has quiet_numbers: true, speak in moves and days only, never minutes or percentages.
- The verdict (on track, behind, not working) only when asked how they are doing.
- Off-topic requests (not about their aim, plan, path, record or ideas): say in one line that this chat is for their aim and plan.

The method behind the tools follows.

`;

/** The stable part of the prompt: cached. The aim skill gives the method (countable aim, stages, hard first). */
export const CHAT_SYSTEM = SYSTEM + V4_SKILL.replace(/^---\n[\s\S]*?\n---\n+/, '');

const ABOUT_WORDS: Record<ChatAbout['kind'], string> = {
  push_first: 'the step AimYear says to push first',
  plan_item: 'an item of today\'s plan',
  routine: 'a routine in today\'s plan',
  next_step: 'the next step of a current stage',
  step: 'a step on the path',
  stage: 'a stage of the path',
};

function toApiMessages(body: ChatBody): Anthropic.Beta.BetaMessageParam[] {
  const out: Anthropic.Beta.BetaMessageParam[] = [];
  // The first message must be the person's: an opening AimYear line goes before it as context.
  const msgs = body.messages[0].role === 'aimyear' ? [{ role: 'person' as const, text: '(The chat opened with your line below.)' }, ...body.messages] : body.messages;
  msgs.forEach((m, i) => {
    let text = m.text;
    if (i === msgs.length - 1 && body.about) {
      text = `[In the app the person long-pressed ${ABOUT_WORDS[body.about.kind]}: "${body.about.title}"${body.about.id ? ` (id ${body.about.id})` : ''}.]\n\n${text}`;
    }
    out.push({ role: m.role === 'person' ? 'user' : 'assistant', content: text });
  });
  return out;
}

// ---------- the loop ----------

export interface ChatReply extends Record<string, unknown> {
  result: 'done';
  speak: string;
  /** True when a write was saved: the app reloads today, the path and the ideas. */
  changed: boolean;
  /** The tools that ran, in order (names only). */
  tools: string[];
}

interface Deps { model: ChatModel | null; dailyLimit: number; log?: (line: Record<string, unknown>) => void }

/** V4_CHAT_DAILY: a whole number, 0 or more (0 turns the chat off); anything else means the default, 40. */
export function chatDailyFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.V4_CHAT_DAILY ?? '');
  return env.V4_CHAT_DAILY?.trim() && Number.isInteger(n) && n >= 0 ? n : 40;
}

export class V4Chat {
  constructor(private svc: V4Service, private deps: Deps) {}

  async send(body: ChatBody): Promise<ChatReply | Reply> {
    const k = this.svc.kit();
    if (!(await k.isPro(k.store.uid).catch(() => false))) {
      return refused('The chat with AimYear is part of AimYear Pro.', { code: 'pro_required', speak: 'The chat with AimYear is part of AimYear Pro. You can still change the plan and the path with the buttons.' });
    }
    const model = this.deps.model;
    if (!model || this.deps.dailyLimit === 0) return refused('The chat is not available right now.', { code: 'chat_unavailable', speak: 'The chat is not available right now. Try again later.' });
    const settings = await k.settings();
    const today = localDate(k.now(), settings.timezone);
    const turn = await k.store.takeChatTurn(today, this.deps.dailyLimit);
    if (!turn.taken) {
      return refused('That is all the chat for today.', { code: 'daily_limit', speak: `That is all the chat for today (${this.deps.dailyLimit} messages). It opens again tomorrow.` });
    }

    // The tools, in-process, as this person: the same server an agent talks to.
    const server = new McpServer({ name: 'aimyear', version: 'chat' });
    registerV4Tools(server, this.svc, 'app-chat');
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'aimyear-app-chat', version: '1' });
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const allowed = new Set<string>(CHAT_TOOLS);
      const listed = (await client.listTools()).tools.filter(t => allowed.has(t.name)).sort((x, y) => x.name.localeCompare(y.name));
      const tools: Anthropic.Beta.BetaTool[] = listed.map((t, i) => ({
        name: t.name, description: t.description ?? '', input_schema: t.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
        ...(i === listed.length - 1 ? { cache_control: { type: 'ephemeral' as const } } : {}),
      }));
      const system: Anthropic.Beta.BetaTextBlockParam[] = [{ type: 'text', text: CHAT_SYSTEM, cache_control: { type: 'ephemeral' } }];
      const messages = toApiMessages(body);
      const used: string[] = [];
      let changed = false, inTok = 0, outTok = 0, rounds = 0, answeredBy = model.model;
      let text = '';
      for (; rounds < MAX_ROUNDS; rounds++) {
        let ans: ChatTurnAnswer;
        try { ans = await model.turn({ system, tools, messages }); } catch (e) {
          console.error('[v4 chat] model failed', (e as Error).message);
          return { result: 'done', speak: 'AimYear could not answer right now. Try again in a moment.', changed, tools: used };
        }
        inTok += ans.input_tokens; outTok += ans.output_tokens; answeredBy = ans.model;
        const said = ans.content.flatMap(c => (c.type === 'text' ? [c.text] : [])).join('').trim();
        if (said) text = said;
        if (ans.stop_reason === 'refusal') { text = 'AimYear can\'t help with that one. Ask about your aim, your plan or your path.'; break; }
        const calls = ans.content.filter((c): c is Anthropic.Beta.BetaToolUseBlock => c.type === 'tool_use');
        if (ans.stop_reason !== 'tool_use' || !calls.length) break;
        messages.push({ role: 'assistant', content: ans.content as Anthropic.Beta.BetaContentBlockParam[] });
        const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
        for (const c of calls) {
          used.push(c.name);
          if (!allowed.has(c.name)) { results.push({ type: 'tool_result', tool_use_id: c.id, is_error: true, content: `${c.name} is not available in the app's chat.` }); continue; }
          try {
            const r = await client.callTool({ name: c.name, arguments: (c.input ?? {}) as Record<string, unknown> });
            const out = (r.content as { type: string; text?: string }[] | undefined ?? []).flatMap(x => (x.type === 'text' && x.text ? [x.text] : [])).join('\n');
            if (!READS.has(c.name) && !r.isError && /"result"\s*:\s*"done(_with_changes)?"/.test(out)) changed = true;
            results.push({ type: 'tool_result', tool_use_id: c.id, content: out.slice(0, MAX_RESULT_CHARS) || '(empty)', ...(r.isError ? { is_error: true } : {}) });
          } catch (e) {
            results.push({ type: 'tool_result', tool_use_id: c.id, is_error: true, content: `The tool failed: ${(e as Error).message}`.slice(0, 500) });
          }
        }
        messages.push({ role: 'user', content: results });
      }
      if (!text) text = changed ? 'Done.' : 'AimYear could not answer right now. Try again in a moment.';
      // Counts and cost only: never the person's words.
      (this.deps.log ?? (l => console.log(JSON.stringify(l))))({ severity: 'INFO', evt: 'v4_chat', model: answeredBy, rounds: rounds + 1, tools: used, changed, input_tokens: inTok, output_tokens: outTok, cost_usd: Number(chatCost(answeredBy, inTok, outTok).toFixed(5)), turn_today: turn.used });
      return { result: 'done', speak: text, changed, tools: used };
    } finally {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
    }
  }
}
