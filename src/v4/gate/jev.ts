/**
 * JEV, TypeSafe AI's decision model: a classifier, not an LLM. It answers typed questions
 * about a state with a probability per option, at roughly $0.10 per 1,000 judgments.
 * POST https://api.typesafe.ai/v1/systemone with {model, state, questions: {id: {type,
 * instructions, criteria}}}; their "noul" is a yes/no question.
 *
 * Ported from HearBack (hearback/supabase/functions/_shared/draft/decide/typesafe.ts and
 * decider.ts), with the shapes kept so the two stay comparable. Differences: Node instead of
 * Deno, one retry and a short timeout (a tool call waits on it), and no `score` questions
 * (the gate asks only yes/no and pick-one).
 *
 * The key comes from TYPESAFE_API_KEY (Secret Manager on Cloud Run), never logged. Without
 * it there is no JEV, and the gate passes its questions up to Haiku.
 */

export type Question =
  | { type: 'choice'; instructions: string; /** option → when it applies */ criteria: Record<string, string> }
  | { type: 'boolean'; instructions: string; criteria: { true: string; false: string } };
export type Questions = Record<string, Question>;

export interface Answer {
  /** choice: the option id; boolean: true/false. */
  answer: string | boolean;
  /** choice: option → p; boolean: {true: p, false: 1-p}. */
  probabilities: Record<string, number>;
  /** 0–1: how sure JEV is of `answer`. */
  confidence: number;
}

export interface Decision {
  answers: Record<string, Answer>;
  model: string;
  latency_ms: number;
}

/** The interface the gate is written against: tests use a fake, production the TypeSafe adapter. */
export interface Decider {
  readonly model: string;
  decide(state: string | Record<string, unknown>, questions: Questions): Promise<Decision>;
}

export class JevError extends Error {
  constructor(message: string, readonly status = 0, readonly retryable = false) { super(message); }
}

const URL_ = 'https://api.typesafe.ai/v1/systemone';

export interface TypeSafeOptions {
  apiKey: string;
  model?: string;       // jev-latest
  maxRetries?: number;  // 1
  timeoutMs?: number;   // 6 s
  fetch?: typeof fetch;
}

export class TypeSafeDecider implements Decider {
  readonly model: string;
  #key: string;
  #retries: number;
  #timeout: number;
  #fetch: typeof fetch;

  constructor(opts: TypeSafeOptions) {
    if (!opts.apiKey) throw new JevError('TYPESAFE_API_KEY is not set');
    this.#key = opts.apiKey;
    this.model = opts.model ?? 'jev-latest';
    this.#retries = opts.maxRetries ?? 1;
    this.#timeout = opts.timeoutMs ?? 6_000;
    this.#fetch = opts.fetch ?? fetch;
  }

  async decide(state: string | Record<string, unknown>, questions: Questions): Promise<Decision> {
    // Our "boolean" is their "noul"; choice is the same shape.
    const qs = Object.fromEntries(Object.entries(questions).map(([id, q]) =>
      [id, q.type === 'boolean' ? { type: 'noul', instructions: q.instructions, criteria: q.criteria } : q]));
    const body = JSON.stringify({ model: this.model, state, questions: qs });
    let last: JevError | null = null;
    for (let attempt = 0; attempt <= this.#retries; attempt++) {
      const t0 = Date.now();
      let res: Response;
      try {
        res = await this.#fetch(URL_, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${this.#key}` },
          body, signal: AbortSignal.timeout(this.#timeout),
        });
      } catch (e) {
        last = new JevError(`typesafe: ${(e as Error).name}`, 0, true);
        if (attempt < this.#retries) await new Promise(r => setTimeout(r, 300 * 2 ** attempt));
        continue;
      }
      const latency = Date.now() - t0;
      if (res.ok) {
        const data = await res.json() as { model?: string; answers?: Record<string, { choice?: string; probabilities?: Record<string, number>; confidence?: number; noul?: number }> };
        const answers: Record<string, Answer> = {};
        for (const [id, q] of Object.entries(questions)) {
          const a = data.answers?.[id];
          if (!a) throw new JevError(`typesafe: no answer for '${id}'`);
          if (q.type === 'choice') {
            answers[id] = { answer: String(a.choice), probabilities: a.probabilities ?? {}, confidence: Number(a.confidence ?? 0) };
          } else {
            const p = Number(a.noul);
            answers[id] = { answer: p >= 0.5, probabilities: { true: p, false: Math.round((1 - p) * 1000) / 1000 }, confidence: Math.max(p, 1 - p) };
          }
        }
        return { answers, model: data.model ?? this.model, latency_ms: latency };
      }
      // Only the status goes into the error: the body could echo the person's text.
      const retryable = res.status === 429 || res.status >= 500;
      last = new JevError(`typesafe ${res.status}`, res.status, retryable);
      if (!retryable) break;
      const ra = Number(res.headers.get('retry-after') ?? 0);
      if (attempt < this.#retries) await new Promise(r => setTimeout(r, Math.min(2000, Math.max(ra * 1000, 300 * 2 ** attempt))));
    }
    throw last!;
  }
}

/** JEV for the server, or null without TYPESAFE_API_KEY: then the gate skips this level. */
export function jevFromEnv(env: NodeJS.ProcessEnv = process.env): Decider | null {
  const key = (env.TYPESAFE_API_KEY ?? '').trim();
  if (!key) return null;
  return new TypeSafeDecider({ apiKey: key, model: env.TYPESAFE_MODEL || undefined });
}

/** About $0.10 per 1,000 judgments; one question is one judgment. */
export const JEV_USD_PER_JUDGMENT = 0.0001;
