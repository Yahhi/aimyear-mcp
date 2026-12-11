/**
 * POST /ideas/suggest: three ideas for the person's aim, each written out as a whole action
 * (her ask, 2026-12-10: the onboarding's idea step gives "real suggestions, not only
 * openings"). Nothing is saved: the person keeps one with remember, which places it. Pro or the
 * free week (the free week starts with the aim, so the onboarding has it); without a model the
 * answer has no ideas and the app shows only its own field.
 */
import { refused, type Reply } from './envelope.js';
import { normWhat } from './gate/specs.js';
import { currentStages, stagesOf, stepsOf, trackKeys } from './path.js';
import type { V4Service } from './service.js';
import { isOpen } from './types.js';

export const SUGGEST_MAX = 3;
const IDEA_MAX = 160;

const TASK = `The person is keeping ideas for their aim in AimYear's idea vault. Suggest ${SUGGEST_MAX} ideas they could keep: things worth trying toward the aim, each one whole and ready to act on.

"aim" is the aim; "path" has each track's open stages in order (the first open stage of a track is its current one) with their open steps; "ideas" are the ideas already kept; "recent" is the last work recorded; "reason" is what the person said is hard for them, when known.

Rules:
- Each idea is one complete action in one sentence of at most ${IDEA_MAX} characters: what to do, with whom or where, and what it should bring. Not a question, not a topic, not the start of a sentence to finish ("Ask someone who…" is not an idea; "Ask 3 people who tried the beta what would make them pay" is).
- Build only from the aim, the path and the record (rule answer.no_invented_facts): no names of people or companies, numbers of results, dates or facts the person did not give. Small counts of attempts are fine ("3 people", "one post").
- Ideas are new: not a step already on the path, not an idea already kept, and different from each other.
- At least one fits a current stage now; the others may serve the next stage or another track. Prefer the hard part (asking, selling, publishing, showing to people) over preparation.
- "why": one short line on when it is useful, naming the stage when it fits one, for example: Fits now: "First 5 paying users".
- Write in the person's language ("language" when given). No markdown.`;

const SCHEMA = {
  type: 'object', additionalProperties: false, required: ['ideas'],
  properties: {
    ideas: {
      type: 'array',
      items: { type: 'object', additionalProperties: false, required: ['text', 'why'], properties: { text: { type: 'string' }, why: { type: 'string' } } },
    },
  },
};

export interface Suggestion { text: string; why: string }

const plain = (s: string, max: number) => normWhat(s.replace(/[*`#]+/g, '')).slice(0, max);

export function parseSuggestions(j: unknown, known: string[] = []): Suggestion[] | null {
  const list = (j as { ideas?: unknown } | null)?.ideas;
  if (!Array.isArray(list)) return null;
  const seen = new Set(known.map(k => k.toLowerCase()));
  const out: Suggestion[] = [];
  for (const x of list) {
    const o = (x ?? {}) as { text?: unknown; why?: unknown };
    if (typeof o.text !== 'string') continue;
    const text = plain(o.text, IDEA_MAX);
    // A sentence start or a question is not an idea (her words: "not only openings").
    if (text.length < 12 || text.endsWith('?') || /(\.\.\.|…)$/.test(text) || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    out.push({ text, why: typeof o.why === 'string' ? plain(o.why, 160) : '' });
    if (out.length === SUGGEST_MAX) break;
  }
  return out;
}

export class V4IdeaSuggest {
  constructor(private svc: V4Service) {}

  async suggest(body: { language?: unknown; reason?: unknown }): Promise<Reply | { result: 'done'; speak: string; ideas: Suggestion[] }> {
    const k = this.svc.kit();
    const ctx = await k.context();
    if (!ctx.aim) return { result: 'done', speak: 'Set the aim first: ideas are kept for an aim.', ideas: [] };
    if (!(await k.isPro(k.store.uid).catch(() => false))) {
      return refused('Suggested ideas are part of AimYear Pro.', { code: 'pro_required', speak: 'Suggested ideas are part of AimYear Pro. You can still keep your own.' });
    }
    if (!k.gate.hasReviewer) return { result: 'done', speak: 'No suggestions right now.', ideas: [] };
    const [path, vault] = await Promise.all([k.store.getPath(), k.store.listVault()]);
    const cur = new Set(currentStages(path).map(s => s.id));
    const kept = vault.filter(v => v.kind === 'idea' && v.status !== 'let_go').map(v => v.text);
    const steps = path.steps.filter(x => isOpen(x.status)).map(x => x.title);
    const input = {
      today: ctx.today,
      language: typeof body.language === 'string' ? body.language.slice(0, 20) : null,
      reason: typeof body.reason === 'string' ? body.reason.slice(0, 40) : null,
      aim: { title: ctx.aim.title, metric: ctx.aim.metric ?? null, target: ctx.aim.target ?? null, deadline: ctx.aim.deadline, why: ctx.aim.why ?? null },
      path: trackKeys(path).flatMap(key => stagesOf(path, key).filter(s => isOpen(s.status)).map(s => ({
        title: s.title, track: path.tracks.find(t => t.id === s.track)?.title ?? null, current: cur.has(s.id),
        open_steps: stepsOf(path, s.id).filter(x => isOpen(x.status)).map(x => x.title),
      }))),
      ideas: kept.slice(0, 40),
      recent: ctx.recent.slice(0, 8).map(r => r.what),
    };
    const ideas = await k.gate.reason({ uid: k.store.uid, tool: 'ideas/suggest', what: 'idea_suggestions', tier: 'haiku', task: TASK, input, schema: SCHEMA, parse: j => parseSuggestions(j, [...kept, ...steps]), style: ctx.style });
    if (!ideas?.length) return { result: 'done', speak: 'No suggestions right now.', ideas: [] };
    return { result: 'done', speak: `${ideas.length} ideas for your aim. Keep the ones worth trying.`, ideas };
  }
}
