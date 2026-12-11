/**
 * The gate: AimYear's rules on every write (proposals/backend-redesign.md, "The gate").
 * Four levels, cheapest first; each settles what it can and passes only the rest up.
 *
 *  1. Code: fields, ranges, duplicates. A fail is answered at once, with no model call.
 *  2. JEV: the yes/no and pick-one questions, with confidences. A confident "fits" is stored.
 *  3. Haiku, only after JEV says "doesn't fit" or isn't confident (or there is no JEV):
 *     accept, needs_changes, refuse, or unsure (pass up).
 *  4. The strongest model, when Haiku can't settle: accept, rewrite (the corrected version,
 *     shown to the person before saving), redirect (not about the aim: where it belongs) or
 *     refuse.
 *
 * Every level reads the rules file (src/v4/rules.ts). The entry classifier (toward the aim,
 * hard, which step, a one-line rationale) is not a separate call: it is the answers to the
 * same questions, from whichever level settled the write. No keyword lists anywhere.
 *
 * When a level is not configured (no JEV key, no Claude federation) it is skipped; when it
 * fails it is passed. If no model could judge, the write is still saved when the kind allows
 * it, marked judged_by "none", and the log says degraded: the record is never lost because a
 * model was down.
 */
import { z } from 'zod';
import type { RuleBook } from '../rules.js';
import type { ResolvedStyle } from '../styles.js';
import type { JudgedBy, V4Aim, V4Step } from '../types.js';
import { needsChanges, refused, type Change, type Reply, type Request, type ReviewedBy } from '../envelope.js';
import { JEV_USD_PER_JUDGMENT, type Answer, type Decider, type Questions } from './jev.js';
import { costOf, MODELS, type Reviewer, type Tier } from './claude.js';
import { emitGateLine, type GateLog, type GateLogRecord, type Level, type LevelStep } from './log.js';
import { cacheKey, type CachedDecision, type GateCache } from './cache.js';

/** What every level knows about the person when it judges a write. */
export interface GateContext {
  uid: string;
  aim: V4Aim | null;
  /** The path's open steps (step 2 fills the path; empty until then). */
  steps: V4Step[];
  /** The last few entries, for the models' context (words and judgement only). */
  recent: { what: string; date: string; toward_aim: boolean | null; hard: boolean | null }[];
  today: string;
  timezone: string;
  style: ResolvedStyle | null;
}

/** An answer after review: true/false for yes/no questions, an option id for pick-one, null when nobody could tell. */
export type Answers = Record<string, boolean | string | null>;

export type CodeOutcome<F> =
  | { ok: false; reply: Reply; rules: string[] }
  | { ok: true; fields: F; changes: Change[]; rules?: string[] };

/** One kind of write: how the gate checks it. */
export interface Spec<F> {
  kind: string;
  tool: string;
  /** Level 1. */
  code(fields: F, ctx: GateContext): CodeOutcome<F>;
  /** The questions for levels 2–4. Empty: code settles the write. */
  questions(fields: F, ctx: GateContext): Questions;
  /** Whether confident JEV answers settle the write ("fits"). */
  jevSettles(answers: Record<string, Answer>, threshold: number, ctx: GateContext): boolean;
  /** The final fields and what was changed, from the answers. */
  apply(fields: F, answers: Answers, ctx: GateContext): { fields: F; changes: Change[] };
  /** What the model levels are asked to do with this kind of write. */
  task: string;
  /** The write as the models see it. */
  describe(fields: F): unknown;
  /** The write as the decision cache keys it (src/v4/gate/cache.ts); default describe(). */
  cacheWrite?(fields: F): unknown;
  /** Whether the write is saved when no model could judge it. */
  saveUnjudged: boolean;
  /**
   * Whether a model's request (by its field) is about this write's own change. Requests outside
   * it are dropped; when none is left, the write passes. Default: every request counts.
   */
  inScope?(fields: F, field: string): boolean;
}

export interface Passed<F> { ok: true; fields: F; changes: Change[]; judged_by: JudgedBy; rationale: string | null; reviewed_by: ReviewedBy }
export interface Stopped { ok: false; reply: Reply }
export type GateResult<F> = Passed<F> | Stopped;

// ---------- what the model levels answer (structured output) ----------

const ModelOut = z.object({
  decision: z.string(),
  answers: z.array(z.object({ id: z.string(), answer: z.string() })),
  rationale: z.string(),
  requests: z.array(z.object({ field: z.string(), problem: z.string(), example: z.string() })),
  reason: z.string(),
  belongs: z.string(),
  rewrite: z.array(z.object({ field: z.string(), value: z.string() })),
  broken_rules: z.array(z.string()),
});
type ModelOut = z.infer<typeof ModelOut>;

export const DECISIONS: Record<Tier, string[]> = {
  haiku: ['accept', 'needs_changes', 'refuse', 'unsure'],
  opus: ['accept', 'rewrite', 'redirect', 'refuse'],
};

export function modelSchema(tier: Tier) {
  const str = { type: 'string' };
  return {
    type: 'object', additionalProperties: false,
    required: ['decision', 'answers', 'rationale', 'requests', 'reason', 'belongs', 'rewrite', 'broken_rules'],
    properties: {
      decision: { type: 'string', enum: DECISIONS[tier] },
      answers: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'answer'], properties: { id: str, answer: str } } },
      rationale: str,
      requests: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['field', 'problem', 'example'], properties: { field: str, problem: str, example: str } } },
      reason: str,
      belongs: str,
      rewrite: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['field', 'value'], properties: { field: str, value: str } } },
      broken_rules: { type: 'array', items: str },
    },
  };
}

const ROLE = `You are AimYear's reviewer. AimYear keeps one person's big aim for the year and an honest record of the work toward it. The person's own AI (a guest with good intentions and none of AimYear's method) proposes a write; you check it against AimYear's rules and answer in the JSON schema. You judge meaning, never keywords.

Answer every question in "questions" by its id: "yes" or "no" for a yes/no question ("unsure" only when the write and the context really don't tell), or one of the listed options for a pick-one question. "rationale" is one short line on why, in plain words, without quoting private details beyond the write itself. "broken_rules" lists the ids of the rules below that the write breaks (empty when none). Leave fields you don't use as "" or [].`;

const HAIKU = `Your decision:
- "accept": the write follows the rules and you answered every question.
- "needs_changes": the person's AI must fix something before it is saved. Each request names the field, what is wrong, and an example built only from the person's own words (rule answer.no_invented_facts).
- "refuse": the write breaks the method or is not for AimYear. "reason" says why in one sentence; "belongs" says where it goes instead, when it is off-topic.
- "unsure": you can't settle it. A stronger reviewer looks again; don't guess.`;

const OPUS = `Earlier, cheaper levels could not settle this write; their notes are in "earlier". You are the last word. Your decision:
- "accept": the write is fine (the earlier levels were too strict). Answer every question.
- "rewrite": the write is close but breaks a rule. "rewrite" gives the corrected value per field, and "requests" says what the person must confirm or add (for example a number only they know). The person's AI shows the rewrite to the person before saving. Never invent a number, a name or a result (rule answer.no_invented_facts).
- "redirect": it is not about the aim, so AimYear does not store it. "belongs" says where it goes instead ("your project's docs", "the day's plan"), "reason" why.
- "refuse": it breaks the method (a wish instead of an aim, a shrunk aim, a step with no action, a plan recorded as done work). "reason" says why in one sentence.`;

export interface GateDeps {
  rules: RuleBook;
  jev: Decider | null;
  reviewer: Reviewer | null;
  log: GateLog;
  /** Same text, same answer: model decisions remembered per account (src/v4/gate/cache.ts). Off without it. */
  cache?: GateCache | null;
  now?: () => Date;
  /** Also write each decision as a JSON line on stdout (Cloud Logging); default on. */
  stdout?: boolean;
}

export class Gate {
  constructor(private deps: GateDeps) {}

  get rules() { return this.deps.rules; }
  /** Whether Claude is configured (federation), so reason() can answer at all. */
  get hasReviewer() { return !!this.deps.reviewer; }

  /**
   * A reasoned answer (Pro, src/v4/pro-line.ts): one model call outside the gate's levels, for
   * the verdict, a replacement for a stopped step, or an idea's placement. Logged like a gate
   * decision (kind "reasoned:<what>"). null when Claude is not configured or the call failed:
   * the caller then answers with facts only or asks the person.
   */
  async reason<T>(o: { uid: string; tool: string; what: string; tier: Tier; task: string; input: unknown; schema: Record<string, unknown>; parse: (json: unknown) => T | null; style?: ResolvedStyle | null }): Promise<T | null> {
    const rb = this.deps.rules;
    const t0 = Date.now();
    const steps: LevelStep[] = [];
    let value: T | null = null;
    if (!this.deps.reviewer) steps.push({ level: o.tier, did: 'skipped', latency_ms: 0, cost_usd: 0, note: 'no Claude federation' });
    else {
      try {
        const r = await this.deps.reviewer.call({
          tier: o.tier,
          system: `You are AimYear's judge. AimYear keeps one person's big aim for the year and an honest record of the work toward it. Answer in the JSON schema, in plain words, from the facts given only: never invent a number, a name or a result.\n\n${o.task}\n\nThe rules (rules/aimyear-rules.md, version ${rb.version}):\n\n${rb.text}`,
          extra: o.style?.voice ? `Voice for this person (working style "${o.style.ref.id}" v${o.style.ref.version}): ${o.style.voice}` : undefined,
          input: o.input, schema: o.schema,
        });
        value = o.parse(r.json);
        steps.push({ level: o.tier, did: value === null ? 'failed' : 'settled', model: r.model, latency_ms: Date.now() - t0, cost_usd: round6(costOf(r.model, r.input_tokens, r.output_tokens)), ...(value === null ? { note: 'answer did not match the schema' } : {}) });
      } catch (e) {
        steps.push({ level: o.tier, did: 'failed', model: MODELS[o.tier], latency_ms: Date.now() - t0, cost_usd: 0, note: (e as Error).message.slice(0, 80) });
      }
    }
    const rec: GateLogRecord = {
      at: (this.deps.now?.() ?? new Date()).toISOString(), uid: o.uid, tool: o.tool, kind: `reasoned:${o.what}`,
      level_reached: o.tier, outcome: value === null ? 'unavailable' : 'done', degraded: value === null, rules_broken: [],
      steps, latency_ms: Date.now() - t0, cost_usd: round6(steps.reduce((a, s) => a + s.cost_usd, 0)), rules_version: rb.version, style: o.style?.ref ?? null,
    };
    if (this.deps.stdout !== false) emitGateLine(rec);
    await this.deps.log.record(rec);
    return value;
  }

  async review<F>(spec: Spec<F>, fields: F, ctx: GateContext): Promise<GateResult<F>> {
    const t0 = Date.now();
    const steps: LevelStep[] = [];
    const rb = this.deps.rules;
    const finish = async <R extends GateResult<F>>(r: R, level: Level, rulesBroken: string[], degraded = false): Promise<R> => {
      const outcome = r.ok ? (r.changes.length ? 'done_with_changes' : 'done') : r.reply.result;
      const rec: GateLogRecord = {
        at: (this.deps.now?.() ?? new Date()).toISOString(), uid: ctx.uid, tool: spec.tool, kind: spec.kind,
        level_reached: level, outcome, degraded, rules_broken: [...new Set(rulesBroken)].filter(id => rb.rules.has(id)),
        steps, latency_ms: Date.now() - t0, cost_usd: round6(steps.reduce((a, s) => a + s.cost_usd, 0)),
        rules_version: rb.version, style: ctx.style?.ref ?? null,
      };
      if (this.deps.stdout !== false) emitGateLine(rec);
      await this.deps.log.record(rec);
      return r;
    };
    const by = (level: Level): ReviewedBy => ({ level, rules_version: rb.version });

    // ---- 1. code ----
    const c0 = Date.now();
    const code = spec.code(fields, ctx);
    if (!code.ok) {
      steps.push({ level: 'code', did: 'settled', latency_ms: Date.now() - c0, cost_usd: 0 });
      return finish({ ok: false, reply: { ...code.reply, reviewed_by: by('code') } }, 'code', code.rules);
    }
    const qs = spec.questions(code.fields, ctx);
    if (!Object.keys(qs).length) {
      steps.push({ level: 'code', did: 'settled', latency_ms: Date.now() - c0, cost_usd: 0 });
      const a = spec.apply(code.fields, {}, ctx);
      return finish({ ok: true, fields: a.fields, changes: [...code.changes, ...a.changes], judged_by: 'code', rationale: null, reviewed_by: by('code') }, 'code', code.rules ?? []);
    }
    steps.push({ level: 'code', did: 'passed_up', latency_ms: Date.now() - c0, cost_usd: 0 });
    const settledWith = (level: Level, answers: Answers, rationale: string | null, judged: JudgedBy, broken: string[] = [], degraded = false) => {
      const a = spec.apply(code.fields, answers, ctx);
      return finish({ ok: true, fields: a.fields, changes: [...code.changes, ...a.changes], judged_by: judged, rationale, reviewed_by: by(level) } as Passed<F>, level, [...(code.rules ?? []), ...broken], degraded);
    };

    // ---- same text, same answer: a model decision on this write and aim, remembered ----
    const now = this.deps.now?.() ?? new Date();
    const cache = this.deps.cache && ctx.uid ? this.deps.cache : null;
    const key = cache ? cacheKey(rb.version, spec.kind, spec.cacheWrite ? spec.cacheWrite(code.fields) : spec.describe(code.fields), ctx.aim) : '';
    if (cache) {
      const hit = await cache.get(ctx.uid, key, now).catch(e => { console.error('[gate cache] read failed', (e as Error).message); return null; });
      if (hit) {
        steps.push({ level: hit.level, did: 'settled', latency_ms: 0, cost_usd: 0, note: 'the same write was decided before (cache)' });
        if (hit.kind === 'passed') return settledWith(hit.level, hit.answers, hit.rationale, hit.judged_by, hit.broken);
        return finish({ ok: false, reply: { ...hit.reply, reviewed_by: by(hit.level) } as Reply }, hit.level, hit.broken);
      }
    }
    const remember = async (d: CachedDecision) => { if (cache) await cache.put(ctx.uid, key, d, now).catch(e => console.error('[gate cache] write failed', (e as Error).message)); };

    // ---- 2. JEV ----
    const threshold = ctx.style?.jev_min_confidence ?? rb.settings.jev_min_confidence;
    let jevAnswers: Record<string, Answer> | null = null;
    if (!this.deps.jev) steps.push({ level: 'jev', did: 'skipped', latency_ms: 0, cost_usd: 0, note: 'no TYPESAFE_API_KEY' });
    else {
      const j0 = Date.now();
      try {
        const d = await this.deps.jev.decide(jevState(spec, code.fields, ctx), qs);
        jevAnswers = d.answers;
        const cost = round6(Object.keys(qs).length * JEV_USD_PER_JUDGMENT);
        if (spec.jevSettles(d.answers, threshold, ctx)) {
          steps.push({ level: 'jev', did: 'settled', model: d.model, latency_ms: Date.now() - j0, cost_usd: cost });
          const answers = Object.fromEntries(Object.entries(d.answers).map(([k, v]) => [k, v.answer]));
          await remember({ kind: 'passed', level: 'jev', answers, rationale: jevRationale(qs, d.answers), judged_by: 'jev', broken: [] });
          return settledWith('jev', answers, jevRationale(qs, d.answers), 'jev');
        }
        steps.push({ level: 'jev', did: 'passed_up', model: d.model, latency_ms: Date.now() - j0, cost_usd: cost });
      } catch (e) {
        steps.push({ level: 'jev', did: 'failed', model: this.deps.jev.model, latency_ms: Date.now() - j0, cost_usd: 0, note: (e as Error).message.slice(0, 80) });
      }
    }

    // ---- 3. Haiku, 4. the strongest model ----
    const earlier: unknown[] = jevAnswers ? [{ level: 'jev', answers: Object.fromEntries(Object.entries(jevAnswers).map(([k, v]) => [k, { answer: v.answer, confidence: round3(v.confidence) }])) }] : [];
    for (const tier of ['haiku', 'opus'] as const) {
      if (!this.deps.reviewer) { steps.push({ level: tier, did: 'skipped', latency_ms: 0, cost_usd: 0, note: 'no Claude federation' }); continue; }
      const m0 = Date.now();
      let out: ModelOut, model: string, cost: number;
      try {
        const r = await this.deps.reviewer.call({
          tier,
          system: `${ROLE}\n\n${tier === 'haiku' ? HAIKU : OPUS}\n\nThe rules (rules/aimyear-rules.md, version ${rb.version}):\n\n${rb.text}`,
          extra: ctx.style?.model_addition ? `Working style "${ctx.style.ref.id}" v${ctx.style.ref.version} for this person (it may change emphasis and tone, never a rule marked adjustable: no):\n${ctx.style.model_addition}` : undefined,
          input: modelInput(spec, code.fields, ctx, qs, tier === 'opus' ? earlier : []),
          schema: modelSchema(tier),
        });
        model = r.model;
        cost = costOf(r.model, r.input_tokens, r.output_tokens);
        const parsed = ModelOut.safeParse(r.json);
        if (!parsed.success || !DECISIONS[tier].includes(parsed.data.decision)) throw new Error('answer did not match the schema');
        out = parsed.data;
      } catch (e) {
        steps.push({ level: tier, did: 'failed', model: MODELS[tier], latency_ms: Date.now() - m0, cost_usd: 0, note: (e as Error).message.slice(0, 80) });
        continue;
      }
      const lat = Date.now() - m0;
      const answers = modelAnswers(qs, out.answers);
      const rationale = out.rationale.trim().slice(0, 300) || null;
      if (out.decision === 'unsure') {
        steps.push({ level: tier, did: 'passed_up', model, latency_ms: lat, cost_usd: cost });
        earlier.push({ level: tier, answers, rationale, broken_rules: out.broken_rules });
        continue;
      }
      steps.push({ level: tier, did: 'settled', model, latency_ms: lat, cost_usd: cost });
      const broken = out.broken_rules;
      if (out.decision === 'accept') {
        await remember({ kind: 'passed', level: tier, answers, rationale, judged_by: tier, broken });
        return settledWith(tier, answers, rationale, tier, broken);
      }
      if (out.decision === 'needs_changes' || out.decision === 'rewrite') {
        if (spec.inScope) {
          const asked = out.requests.length + out.rewrite.length;
          out.requests = out.requests.filter(r => spec.inScope!(code.fields, r.field));
          out.rewrite = out.rewrite.filter(w => spec.inScope!(code.fields, w.field));
          if (asked && !out.requests.length && !out.rewrite.length) {
            await remember({ kind: 'passed', level: tier, answers, rationale, judged_by: tier, broken: [] });
            return settledWith(tier, answers, rationale, tier, []);
          }
        }
        const requests: Request[] = out.requests.length ? out.requests.map(clipRequest)
          : out.rewrite.map(w => ({ field: w.field, problem: out.reason || 'AimYear suggests a corrected version.', example: w.value.slice(0, 300) }));
        const suggested = Object.fromEntries(out.rewrite.map(w => [w.field, w.value.slice(0, 600)]));
        const speak = out.decision === 'rewrite'
          ? `Not saved yet. AimYear suggests: ${out.rewrite.map(w => `${w.field}: "${w.value.slice(0, 200)}"`).join('; ')}. Show it to the person, then send it again.${out.reason ? ` ${out.reason}` : ''}`
          : undefined;
        if (!requests.length) requests.push({ field: '', problem: out.reason || 'The reviewer asks for a change.', example: '' });
        const reply = needsChanges(requests, speak, suggested, by(tier));
        await remember({ kind: 'stopped', level: tier, reply, broken });
        return finish({ ok: false, reply }, tier, broken);
      }
      // refuse / redirect
      const reason = out.reason.trim() || 'This does not fit AimYear\'s rules.';
      const reply = refused(reason, { belongs: out.belongs.trim() || undefined, reviewed_by: by(tier) });
      await remember({ kind: 'stopped', level: tier, reply, broken });
      return finish({ ok: false, reply }, tier, broken);
    }

    // ---- nobody could judge ----
    const reached = [...steps].reverse().find(s => s.did !== 'skipped')?.level ?? 'code';
    if (spec.saveUnjudged) return settledWith(reached, Object.fromEntries(Object.keys(qs).map(k => [k, null])), null, 'none', [], true);
    return finish({ ok: false, reply: refused('AimYear could not review this right now. Try again in a minute.', { code: 'review_unavailable', reviewed_by: by(reached) }) }, reached, [], true);
  }
}

/** What JEV sees: the write, the aim and the open steps, as readable JSON. */
function jevState<F>(spec: Spec<F>, fields: F, ctx: GateContext) {
  return { kind: spec.kind, write: spec.describe(fields), aim: ctx.aim, open_steps: ctx.steps.map(s => ({ id: s.id, title: s.title, stage: s.stage_title ?? null, later_stage: !!s.later })), today: ctx.today };
}

function modelInput<F>(spec: Spec<F>, fields: F, ctx: GateContext, qs: Questions, earlier: unknown[]) {
  return {
    kind: spec.kind, tool: spec.tool, task: spec.task,
    write: spec.describe(fields),
    aim: ctx.aim ?? 'no aim set yet',
    open_steps: ctx.steps.map(s => ({ id: s.id, title: s.title, stage: s.stage_title ?? null, later_stage: !!s.later })),
    recent_entries: ctx.recent.slice(0, 10),
    today: ctx.today,
    questions: Object.entries(qs).map(([id, q]) => q.type === 'boolean'
      ? { id, type: 'yes/no', question: q.instructions, yes: q.criteria.true, no: q.criteria.false }
      : { id, type: 'pick one', question: q.instructions, options: q.criteria }),
    ...(earlier.length ? { earlier } : {}),
  };
}

/** The model's answers, checked against the questions: anything else is "nobody could tell". */
function modelAnswers(qs: Questions, raw: { id: string; answer: string }[]): Answers {
  const out: Answers = {};
  for (const [id, q] of Object.entries(qs)) {
    const a = raw.find(x => x.id === id)?.answer.trim().toLowerCase();
    if (q.type === 'boolean') out[id] = a === 'yes' ? true : a === 'no' ? false : null;
    else out[id] = a && Object.keys(q.criteria).map(k => k.toLowerCase()).includes(a) ? Object.keys(q.criteria).find(k => k.toLowerCase() === a)! : null;
  }
  return out;
}

function jevRationale(qs: Questions, answers: Record<string, Answer>): string {
  return `JEV: ${Object.keys(qs).map(id => `${id} ${typeof answers[id].answer === 'boolean' ? (answers[id].answer ? 'yes' : 'no') : answers[id].answer} (${round3(answers[id].confidence)})`).join(', ')}`;
}

const clipRequest = (r: Request): Request => ({ field: r.field.slice(0, 60), problem: r.problem.slice(0, 300), example: r.example.slice(0, 300) });
const round3 = (x: number) => Math.round(x * 1000) / 1000;
const round6 = (x: number) => Math.round(x * 1e6) / 1e6;

/** Questions built from the rules file's `ask` rules: the rule text is JEV's instructions. */
export function askFrom(rules: RuleBook, ruleId: string, about?: string): Questions[string] {
  const r = rules.rule(ruleId);
  if (!r.ask) throw new Error(`rules: ${ruleId} has no ask`);
  return { type: 'boolean', instructions: about ? `${r.text}\n\n${about}` : r.text, criteria: { true: r.ask.yes, false: r.ask.no } };
}

/** Whether every listed JEV answer is at least `threshold` sure. */
export const sure = (answers: Record<string, Answer>, ids: string[], threshold: number) => ids.every(id => answers[id] && answers[id].confidence >= threshold);
