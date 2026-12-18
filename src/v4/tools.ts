/**
 * The v4 tool surface, step 1 (proposals/backend-redesign.md, "Tools" and "Build order").
 * New names, no aliases for the old ones. Every tool answers with the envelope
 * (src/v4/envelope.ts); every write passes the gate first.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import * as problems from '../problems.js';
import { needsChanges, REVIEWED } from './envelope.js';
import { V4_TOOLS } from './access.js';
import type { V4Service } from './service.js';
import { V4Plans } from './plan.js';
import type { V4Account } from './account.js';
import type { V4Posting } from './posting.js';
import { PERIODS } from './review.js';
import { NETWORKS, AREAS, DAY_LEVELS, IDEA_STATUSES, TRACKINGS, VAULT_KINDS, VAULT_SOURCES, WEEKDAYS } from './types.js';

/** The /aim skill for the v4 tools (skills/aim-v4/SKILL.md; it replaces skills/aim at cutover). */
export const V4_SKILL = readFileSync(fileURLToPath(new URL('../../skills/aim-v4/SKILL.md', import.meta.url)), 'utf8');
const v4SkillBody = V4_SKILL.replace(/^---\n[\s\S]*?\n---\n+/, '');

export const V4_INSTRUCTIONS = `AimYear keeps one person's big aim for the year and an honest record of what moved toward it. Every tool acts as the signed-in person.

Call get_brief first, at the start of every chat, before anything else, and say its speak line: the aim and its number, what to push first (push the step it names before anything else), the next step of each current stage, what runs, today's entries, and the days toward the aim this week against the weekly target (the number AimYear leads with, not a streak). The verdict (on track, behind, not working) is said only when the person asks how they are doing: get_review, or the verdict field of get_brief.\n\nThe aim and the path: one big aim (set_aim; it asks one question at a time until the aim is countable and within 12 months). The path (get_path / set_path) has up to 3 tracks, each with ordered stages and concrete steps; hard first. Nothing ends silently: a step or stage ends done with a done_note (what came back) or stopped with a stop_reason (edit_step / edit_stage). record_progress records the aim's number when it moves.\n\nThe aim vault: when an idea, a person, a decision or a note about the aim comes up, remember it right away; recall finds it again (\"what did we say to Prisma?\"). Ideas that fit the current stage come back in get_brief: offer to turn one into a step.

The record: an entry is one fact of work that already happened. A move (add_entry without minutes) and a session (start_work → stop_work, or add_entry with minutes) count the same; minutes never add weight. Say what changed, one of: who was contacted, what was made, how many, or what came back ("emailed 3 founders about a pilot; 1 replied"; "built the booking page; nothing came back yet"), not "worked on marketing". One is enough. AimYear's reviewer judges each entry: toward the aim or not, the hard part or not. If the person disagrees, correct it with edit_entry (toward_aim, hard); the correction is kept. Start, pause or stop the timer only when the person asks; recording past work with add_entry is always fine. Paused work stays open (get_brief's paused) until it is continued (start_work session_id) or finished (stop_work). A session under 2 minutes is an accidental start and is not recorded.

The day: set_plan with exactly one main step toward the aim (what get_brief says to push first, or the next step of a current stage) and anything else the person likes; routines (set_routines) are added to each matching day by the server; edit_plan_item ticks an item or a routine (ticking is not the record: pass what, or add_entry).

Posting progress in public (WIP, Bluesky; Pro): the person connects WIP or Bluesky once on the AimYear page or in the app (no tool takes a login; an answer carries connect_url when nothing is connected); get_post_draft writes the day from the record, with share_links that open Bluesky, X or Threads with the post filled in for the person to post by hand (no connection needed); add_post publishes to a connected network only when the person explicitly asks, with their edits. The one automatic post: work the person made public (set_settings public_work) queues a WIP todo that posts 10 minutes later unless cancelled (list_auto_posts, edit_auto_post). list_agents shows the AI apps connected to the account; delete_agent disconnects one, only when asked. A refusal with code pro_required: offer get_pro_link once.

The week's shape: describe_week once, from the person's words (busy time, free blocks, meetings toward the aim); describe_day only when a day differs (lighter, fuller, none, or the day's free blocks as the person gives them). AimYear stores busy time without titles.

Every reply has result: done, done_with_changes (saved, but AimYear changed something: tell the person what changed), needs_changes (not saved: fix what requests lists and call again) or refused (say the reason; for off-topic content, belongs says where it goes instead). A well-formed request can still be refused by AimYear's reviewer. Every reply has speak: say it in your own words. When a result has quiet_numbers: true, speak in words, moves and days only, never minutes or percentages.

The method behind these tools (a countable aim, stages by readiness, hard first, an honest record, a weekly target) is the prompt "aim", also the resource aimyear://skill/aim. If the client has no /aim skill for these tools, read it once per session.

${problems.INSTRUCTIONS}`;

/**
 * ChatGPT's plugin directory (rule 5.1) forbids checkout links and upgrade offers inside the
 * plugin, as on the current service (src/tools.ts, INSTRUCTIONS_NO_COMMERCE): a ChatGPT client
 * gets no get_pro_link and these instructions. Everything else is the same.
 */
export const V4_PRO_SENTENCE = 'A refusal with code pro_required: offer get_pro_link once.';
export const V4_INSTRUCTIONS_NO_COMMERCE = V4_INSTRUCTIONS.replace(V4_PRO_SENTENCE, 'A refusal with code pro_required: say once that it is part of AimYear Pro, with no link and no offer to buy.');

const area = z.enum(AREAS);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('YYYY-MM-DD in the person\'s timezone');
const hhmm = z.string().describe('HH:MM, 24-hour, local time');
const blockKind = z.enum(['busy', 'free', 'aim_meeting']).describe('busy: time taken by anything (stored without its title); free: a free block; aim_meeting: a meeting toward the aim (keeps its title)');
const title = z.string().max(200).optional().describe('only for aim_meeting: who it is with and what about. Titles of other blocks are not stored');

type Kind = 'read' | 'write' | 'idempotent' | 'destructive';
const KINDS: Record<string, Kind> = {
  get_brief: 'read', list_entries: 'read', get_settings: 'read',
  add_entry: 'write', start_work: 'write', stop_work: 'write', pause_work: 'write',
  edit_entry: 'idempotent', set_settings: 'idempotent', describe_week: 'destructive', describe_day: 'destructive',
  delete_entry: 'destructive',
  get_path: 'read', set_aim: 'destructive', set_path: 'destructive', edit_step: 'write', edit_stage: 'write', record_progress: 'destructive',
  get_post_draft: 'read', add_post: 'write', list_auto_posts: 'read', edit_auto_post: 'write',
  list_agents: 'read', delete_agent: 'destructive', get_pro_link: 'read',
  set_plan: 'destructive', edit_plan_item: 'idempotent', get_routines: 'read', set_routines: 'destructive',
  get_review: 'read', recall: 'read', remember: 'write', edit_memory: 'idempotent', forget: 'destructive',
};
/** Replace a whole value, so calling twice with the same arguments leaves the same result. */
const SAME_TWICE = ['describe_week', 'set_path', 'set_aim', 'set_plan', 'describe_day', 'record_progress'];
/**
 * Reaches a public network (WIP, Bluesky): publishing, or finished work that can queue an
 * automatic public WIP todo (OpenAI's review, rule 6.3, 2026-12-17).
 */
export const OPEN_WORLD = ['add_entry', 'stop_work', 'add_post', 'edit_auto_post'];
const titleOf = (name: string) => name.split('_').map((w, i) => i === 0 ? w[0].toUpperCase() + w.slice(1) : w).join(' ');
const annotations = (name: string) => {
  const k = KINDS[name];
  return { title: titleOf(name), readOnlyHint: k === 'read', destructiveHint: k === 'destructive', idempotentHint: k === 'read' || k === 'idempotent' || SAME_TWICE.includes(name), openWorldHint: OPEN_WORLD.includes(name) };
};

const text = (x: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(x) }] });

/** Argument names of the old server (src/tools.ts) and what v4 calls them: a request says which to use. */
const OLD_NAMES: Record<string, string> = { itemId: 'id', stepId: 'id', sessionId: 'session_id', milestoneId: 'stage_id', entryId: 'id', moveId: 'id' };

/** Arguments that did not match the schema: carried to the handler, which answers with the envelope. */
const INVALID = Symbol('invalid arguments');

/** A schema mismatch as needs_changes: each wrong field with what is wrong and the field's own description as the example. */
function invalidReply(shape: Record<string, z.ZodTypeAny>, raw: unknown, issues: readonly z.core.$ZodIssue[]) {
  const sent = raw && typeof raw === 'object' ? Object.keys(raw as object) : [];
  const requests = issues.slice(0, 10).map(i => {
    const field = i.path.map(String).join('.') || 'arguments';
    const top = String(i.path[0] ?? '');
    const old = sent.find(k => OLD_NAMES[k] === top && !(top in (raw as object)));
    const problem = old ? `Send ${top}, not ${old} (${old} is the old AimYear server's name).` : `${field}: ${i.message}.`;
    return { field, problem, example: shape[top]?.description ?? '' };
  });
  return { ...needsChanges(requests, `Not sent right, nothing changed: ${requests.map(r => r.problem).join(' ')} Fix the arguments and call again.`), code: 'invalid_arguments' };
}

/** svc is null for an anonymous caller: the tools are listed, and every call is refused. */
export function registerV4Tools(server: McpServer, svc: V4Service | null, who = '', account: V4Account | null = null, posting: V4Posting | null = null, noCommerce = false) {
  // The SDK answers a schema mismatch with a bare "MCP error -32602" text. For v4's own tools the
  // arguments go on to the handler marked INVALID, and the answer is the envelope (needs_changes).
  const enveloped = new Set<string>();
  const sdk = server as unknown as { validateToolInput: (tool: { inputSchema?: z.ZodTypeAny }, args: unknown, name: string) => Promise<unknown> };
  const original = sdk.validateToolInput.bind(server);
  sdk.validateToolInput = async (tool, args, name) => {
    if (!enveloped.has(name) || !tool.inputSchema) return original(tool, args, name);
    const r = await tool.inputSchema.safeParseAsync(args ?? {});
    return r.success ? r.data : { [INVALID]: { raw: args, issues: r.error.issues } };
  };
  const t = (name: string, description: string, shape: Record<string, z.ZodTypeAny>, fn: (a: any) => Promise<unknown>) => {
    if (!V4_TOOLS[name]) throw new Error(`v4: ${name} has no entry in src/v4/access.ts`);
    enveloped.add(name);
    server.registerTool(name, { title: titleOf(name), description, inputSchema: shape, annotations: annotations(name) }, async (args: any) => {
      if (!svc) { const msg = 'Sign in to AimYear first: this tool acts on your own aim and record.'; return { ...text({ result: 'refused', reason: msg, speak: msg }), isError: true }; }
      if (args?.[INVALID]) return { ...text(invalidReply(shape, args[INVALID].raw, args[INVALID].issues)), isError: true };
      try { return text(await fn(args ?? {})); } catch (e) {
        // An unexpected failure: never the person's words in the message, only what went wrong.
        console.error(`[v4 ${name}] failed`, (e as Error).name, (e as Error).message?.slice(0, 200));
        const msg = 'Something went wrong on AimYear\'s side. Try again in a minute.';
        const content = [{ type: 'text' as const, text: JSON.stringify({ result: 'refused', reason: msg, code: 'server_error', speak: msg }) }];
        if (problems.enabled()) content.push({ type: 'text' as const, text: problems.NUDGE });
        return { content, isError: true };
      }
    });
  };
  const s = svc as V4Service;

  t('get_brief', 'Call first, at the start of every chat. The aim and its number, what to push first and why (Pro; the verdict on_track, behind or not_working is in the verdict field: say it only when the person asks how they are doing), the next step of each current stage, ideas that fit now, what runs, today\'s entries, days toward the aim this week against the weekly target (a move and a session count the same), and the week\'s shape for today. Say its speak line.', {}, () => s.getBrief());

  t('add_entry', 'Record one fact of work that already happened: a move (no minutes) or past work with its minutes. Say what changed, one is enough: who was contacted, what was made, how many, or what came back ("nothing yet" counts). AimYear judges whether it is toward the aim and the hard part; correct that with edit_entry if the person disagrees. Not for plans or ideas.' + REVIEWED, {
    what: z.string().max(1000).describe('what was done and what changed, e.g. "emailed 3 founders from the waitlist about a pilot; 1 replied"'),
    at: z.string().optional().describe('when it happened (a session: when it started), ISO 8601 with offset; default now'),
    minutes: z.number().optional().describe('whole minutes of a session; leave out for a move'),
    project: z.string().max(80).optional().describe('a plain name for work that is not toward the aim, e.g. "paid job"'),
    area: area.optional().describe('the life area, for work that is not toward the aim'),
  }, a => s.addEntry(a));

  t('list_entries', 'The record between two dates (default the last 7 days), with each entry\'s id, kind (move or session) and AimYear\'s judgement. Use it to find an id for edit_entry or delete_entry.', {
    from: date.optional(), to: date.optional().describe('default today'),
  }, a => s.listEntries(a));

  t('edit_entry', 'Fix one entry. New words, time or minutes are reviewed again. toward_aim, hard and step override AimYear\'s judgement as the person\'s correction, which is kept.' + REVIEWED, {
    id: z.string().min(1).max(64).describe('from list_entries or get_brief'),
    what: z.string().max(1000).optional(), at: z.string().optional(), minutes: z.number().nullable().optional().describe('null turns a session into a move'),
    project: z.string().max(80).nullable().optional(), area: area.nullable().optional(),
    toward_aim: z.boolean().optional(), hard: z.boolean().optional(), step: z.string().nullable().optional(),
  }, a => s.editEntry(a));

  t('delete_entry', 'Delete one entry that should not be on the record (recorded twice, or by mistake).', { id: z.string().min(1).max(64) }, a => s.deleteEntry(a.id));

  t('start_work', 'Start the timer on a piece of work, only when the person asks. Several sessions can run at once. With session_id (or the same words) of paused work, it continues that work instead. With tracking set to moves there is no timer.' + REVIEWED, {
    what: z.string().max(300).optional().describe('what the work is, e.g. "send the pilot offer to 3 companies"; leave out with session_id'),
    session_id: z.string().max(64).optional().describe('paused work to continue, from get_brief\'s paused'),
    project: z.string().max(80).optional().describe('a plain name for work that is not toward the aim'), area: area.optional(),
  }, a => s.startWork(a));

  t('pause_work', 'Pause a running session, only when the person asks ("pause", "a break"). The clock stops and the work stays open, unfinished: start_work with its session_id continues it, stop_work finishes it with what changed. Only the time the clock ran counts.', {
    session_id: z.string().max(64).optional().describe('which session, from get_brief; needed only when several run'),
  }, a => s.pauseWork(a));

  t('stop_work', 'Stop a running or paused session, only when the person asks, and record what changed. The session becomes an entry with the minutes its clock ran, reviewed like add_entry; if the review asks for changes, the session keeps running (or stays paused). Under 2 minutes is taken as an accidental start and not recorded.' + REVIEWED, {
    what: z.string().max(1000).describe('what changed: who, how many, what came back'),
    session_id: z.string().optional().describe('which session, from get_brief; needed only when several run'),
    end_at: z.string().optional().describe('when it ended, ISO 8601 with offset, if not now'),
  }, a => s.stopWork(a));

  t('describe_week', 'Save the person\'s usual week from their own words, once: busy time (stored without titles), free blocks, meetings toward the aim (with their titles), and days off (no morning push on them). Each part given replaces the earlier one; a part left out is kept.' + REVIEWED, {
    blocks: z.array(z.object({ days: z.array(z.enum(WEEKDAYS)).describe('mon … sun'), kind: blockKind, from: hhmm, to: hhmm, title })).max(60).optional(),
    days_off: z.array(z.enum(WEEKDAYS)).max(7).optional().describe('days the person does not work toward the aim, e.g. ["sat", "sun"]; [] clears them'),
  }, a => s.describeWeek(a));

  t('describe_day', 'An optional change for one day (today by default, up to 14 days ahead): lighter, usual, fuller or none, and/or the day\'s free and busy blocks. Never a daily questionnaire: only when the day differs from the usual week.' + REVIEWED, {
    date: date.optional(), level: z.enum(DAY_LEVELS).nullable().optional(),
    blocks: z.array(z.object({ kind: blockKind, from: hhmm, to: hhmm, title })).max(60).nullable().optional(),
  }, a => s.describeDay(a));

  t('get_settings', 'The person\'s settings: timezone, tracking (time, moves or quiet), weekly target, and the app\'s onboarding answers; access (pro, free_week or free) and the free first week (free_week: started_at, ends_at, day 1 to 7, ended).', {}, () => s.getSettings());

  t('set_settings', 'Change settings (only what is sent). tracking: time (sessions with minutes, plus moves), moves (no timer, no minutes stored) or quiet (the record is kept, but nothing is said in minutes or percentages). weekly_target: days a week toward the aim, 1 to 7.' + REVIEWED, {
    timezone: z.string().max(64).optional().describe('IANA name, e.g. Europe/Madrid'),
    tracking: z.enum(TRACKINGS).optional(),
    weekly_target: z.number().int().optional(),
    weekly_review_email: z.boolean().optional().describe('the weekly review by email on Sunday evening (Pro); default on'),
    post_to: z.array(z.enum(NETWORKS)).optional().describe('where add_post posts by default; default every connected network'),
    public_work: z.object({
      aim: z.boolean().describe('work toward the aim posts a WIP todo by itself, 10 minutes later unless cancelled'),
      aim_hashtag: z.string().max(41).nullable().optional().describe('the WIP project hashtag for aim work'),
      projects: z.array(z.object({ name: z.string().max(80), hashtag: z.string().max(41).nullable().optional() })).max(10).describe('other projects whose finished work posts the same way (entries name them in project)'),
    }).optional().describe('which finished work goes public on WIP by itself (Pro, WIP connected); replaces the earlier choice'),
    onboarding: z.object({
      reason: z.string().optional().describe('wish, ideas, time, streaks or stuck: the reason screen\'s answer'),
      version: z.number().optional().describe('the onboarding version shown, 1 to 5'),
      source: z.string().nullable().optional().describe('where the person came from (the install referrer\'s utm_content or utm_campaign), or null'),
      before: z.object({
        days_last_week: z.number().optional().describe('"Last week, how many days did you do something toward this?" 0 to 7'),
        hard_last_done: z.string().optional().describe('"When did you last do the hard part?" this_week, this_month, longer or never'),
        open_ideas: z.number().optional().describe('reason ideas: ideas open right now'),
        free_hours_week: z.number().optional().describe('reason time: free hours in a week'),
        plans_dropped_year: z.number().optional().describe('reason streaks: plans dropped this year'),
        control: z.number().optional().describe('"How much in control of your week do you feel?" 1 to 5'),
      }).passthrough().optional().describe('the person\'s own answers before the first week; each is merged in as it is answered'),
      control_after: z.number().optional().describe('day 7: the control question asked again, 1 to 5'),
      day7_seen: z.boolean().optional().describe('true once the app showed the day-7 review on any device, so no other device shows it again'),
    }).passthrough().optional().describe('the app\'s onboarding (sent by the AimYear app): merged field by field, kept on the account; not judged by a model'),
  }, a => s.setSettings(a));

  // ---- the aim and the path (step 2) ----
  const status = z.enum(['todo', 'doing', 'done', 'stopped']);

  t('set_aim', 'Draft and save the one aim in one tool. Send what the person said; until the aim is good the answer is needs_changes with the next question to ask (one at a time). A count aim: title, metric, baseline (today), target, deadline within 12 months. A done aim (checked yes or no): title and deadline only. Keep the aim big; the first stage is where it gets achievable. Replaces the current aim.' + REVIEWED, {
    kind: z.enum(['count', 'done']).optional().describe('count (default): a number to move; done: a one-time result'),
    title: z.string().max(300).optional().describe('the aim in one sentence, e.g. "15 paying customers for AimYear Pro"'),
    metric: z.string().max(120).optional().describe('count: the one number and its unit, e.g. "paying customers"'),
    baseline: z.number().optional().describe('count: the number today'), target: z.number().optional().describe('count: the number at the deadline'),
    deadline: date.optional().describe('YYYY-MM-DD, within 12 months'),
    why: z.string().max(600).optional().describe('why it matters, in the person\'s words'), area: area.optional(),
    moves_from: date.nullable().optional().describe('count: the day the number is expected to start moving (e.g. after a launch); no "behind" on the number before it. Can be sent alone to change only this; null clears it'),
  }, a => s.setAim(a));

  t('get_path', 'The whole path toward the aim: tracks (up to 3 ways to the same aim), stages in order with their status, value and due date, and each stage\'s steps with ids, status, done notes and stop reasons. Each track\'s current stage is its first open one; its next step is its first open step.', {}, () => s.getPath());

  t('set_path', 'Replace the whole path in one call: tracks, stages and their steps, in order. Keep an existing stage or step by sending its id (from get_path); leave id out for a new one. An open stage or step cannot be left out: stop it first with edit_step / edit_stage and a reason. Done and stopped ones stay as history even when not sent. Steps are concrete actions; the first step of each stage is on the hard part (asking, selling, sending, publishing), preparation only when it blocks.' + REVIEWED, {
    tracks: z.array(z.object({ id: z.string().optional(), title: z.string().max(120), reach: z.string().max(300).describe('how this track alone would reach the aim') })).max(5).optional().describe('0 to 3; leave out for one plain list of stages'),
    stages: z.array(z.object({
      id: z.string().optional(), track: z.string().optional().describe('the track\'s id or title, when there are tracks'),
      title: z.string().max(200).describe('what will be true when the stage is done'),
      kind: z.enum(['count', 'steps']).optional(), metric: z.string().max(120).optional(), target: z.number().optional(), due: date.optional(),
      steps: z.array(z.object({ id: z.string().optional(), title: z.string().max(300) })).max(30).optional(),
    })).max(30),
  }, a => s.setPath(a));

  t('edit_step', 'Change one step: a new title, doing, done (done_note says what came back: who answered, how many, what moved; recorded as a move toward the aim) or stopped (stop_reason required; replaced_by names the new step, or AimYear proposes one for Pro, or says to ask the person). Done and stopped steps stay as history.' + REVIEWED, {
    id: z.string().min(1).max(64), title: z.string().max(300).optional(), status: status.optional(),
    done_note: z.string().max(600).optional(), stop_reason: z.string().max(600).optional(), replaced_by: z.string().max(300).optional().describe('the step that replaces a stopped one'),
    ended_on: date.optional().describe('with done or stopped: the day it ended, when earlier than today (carrying history over). The move is recorded on that day, or not at all when an entry already covers the step'),
  }, a => s.editStep(a));

  t('edit_stage', 'Change one stage: title, metric and target, due date, or finish it: done with done_note (what came back), or stopped with stop_reason. Its open steps end with it, with the reason recorded. AimYear proposes what replaces a stopped stage (Pro) or says to ask.' + REVIEWED, {
    id: z.string().min(1).max(64), title: z.string().max(200).optional(), status: status.optional(),
    done_note: z.string().max(600).optional(), stop_reason: z.string().max(600).optional(),
    metric: z.string().max(120).optional(), target: z.number().optional(), due: date.nullable().optional(),
    ended_on: date.optional().describe('with done or stopped: the day it ended, when earlier than today'),
  }, a => s.editStage(a));

  t('record_progress', 'Record a value of the aim\'s metric (target "aim", the default) or of a countable stage (its id), on a date (default today), with a note of what moved it ("Joey paid $100"). One value per date; sending it again corrects it. A countable stage that reaches its target is done. For a done aim: 1 when done.' + REVIEWED, {
    target: z.string().max(64).optional().describe('"aim" or a stage id from get_path'), value: z.number(), date: date.optional(),
    note: z.string().max(600).nullable().optional(),
  }, a => s.recordProgress(a));

  // ---- the aim vault (step 3) ----
  const kind = z.enum(VAULT_KINDS).describe('idea: something to try toward the aim; person: someone who matters for it and what was said; decision: what was decided and why; note: anything else for the aim');

  t('remember', 'Keep anything worth remembering about the aim: an idea, a person (a buyer, a lead, a partner, and what was said or agreed), a decision and its reason, or a note. Everything the person asks to keep is saved. AimYear sets the kind if you leave it out. To link it to a stage yourself, give stage (or track) and fit; otherwise AimYear links it only where a stage needs it (Pro), and keeps the rest for later. Something not about the aim is kept for later and never brought up.' + REVIEWED, {
    text: z.string().max(4000).describe('the person\'s own words'),
    kind: kind.optional(), name: z.string().max(120).optional().describe('for a person: their name and company, e.g. "Joey (Prisma)"'),
    people: z.array(z.string().max(120)).max(10).optional().describe('names of people the item is about'),
    stage: z.string().optional().describe('the open stage it serves, from get_path'), track: z.string().optional().describe('a track id or title, when no single stage fits'),
    fit: z.string().max(240).optional().describe('one line: when it comes back and why'),
    source: z.enum(VAULT_SOURCES).optional().describe('voice, text or agent (default agent)'),
    id: z.string().max(64).optional().describe('your own id for the item, so a retry saves it once'),
  }, a => s.remember(a));

  t('recall', 'Search the aim vault by words, kind, stage or person ("what did we say to Prisma?"). Ideas that fit a current stage come first. By default done and let-go ideas are left out (include: all shows them).', {
    query: z.string().max(200).optional().describe('words that must all appear'), kind: kind.optional(), stage: z.string().optional(),
    person: z.string().max(120).optional(), include: z.enum(['open', 'all']).optional(),
  }, a => s.recall(a));

  t('edit_memory', 'Change one vault item: its words (reviewed again), kind, name, people, placement (stage or track, with fit; null stage and track unlinks it: saved for later) or, for an idea, status (waiting, taken, done, let_go) and the step it became.' + REVIEWED, {
    id: z.string().min(1).max(64), text: z.string().max(4000).optional(), kind: kind.optional(), name: z.string().max(120).nullable().optional(),
    people: z.array(z.string().max(120)).max(10).optional(), stage: z.string().nullable().optional(), track: z.string().nullable().optional(),
    fit: z.string().max(240).optional(), status: z.enum(IDEA_STATUSES).optional(), step: z.string().nullable().optional().describe('the path step an idea became'),
  }, a => s.editMemory(a));

  t('forget', 'Delete one vault item for good. To keep an idea as history instead, use edit_memory status let_go.', { id: z.string().min(1).max(64) }, a => s.forget(a.id));

  // ---- the review (step 4) ----
  const plans = new V4Plans(s);
  const planItem = z.object({
    id: z.string().max(64).optional().describe('keep an existing item (and its done state) by sending its id'),
    title: z.string().max(300).describe('a concrete action, e.g. "email 10 people from the waitlist"'),
    main: z.boolean().optional().describe('the one main step toward the aim; exactly one item when there is an aim'),
    step: z.string().max(64).nullable().optional().describe('the path step it works on (id from get_brief or get_path)'),
    area: area.nullable().optional(),
  });
  t('set_plan', 'Plan a day (today by default, up to 14 days ahead): exactly one main step toward the aim, ideally the next step of a current stage (or what get_brief says to push first), plus whatever else the person wants. Replaces that day\'s items; send an item\'s id to keep it. Routines are added to each matching day by the server. AimYear says when the main step is preparation instead of the hard part.' + REVIEWED, {
    date: date.optional(), items: z.array(planItem).max(20),
  }, a => plans.setPlan(a));
  t('edit_plan_item', 'Change one item of a day\'s plan (id from get_brief or set_plan): done or not, a new title, or remove. A routine (id "routine:...") is ticked with done (level full, or minimum on a bad day). With what (what changed), done also records an entry, as add_entry. Ticking alone is not on the record.', {
    date: date.optional(), id: z.string().min(1).max(80),
    done: z.boolean().optional(), level: z.enum(['full', 'minimum']).optional().describe('for a routine: the full routine or the bad-day minimum'),
    title: z.string().max(300).optional(), remove: z.boolean().optional(),
    what: z.string().max(1000).optional().describe('with done: what changed, recorded as an entry ("emailed 10 people; 2 replied")'),
  }, a => plans.editPlanItem(a));
  t('get_routines', 'The routines (small steps that repeat on weekdays, or a count a week) with their ids, and which are due today.', {}, () => plans.getRoutines());
  t('set_routines', 'Replace the routines: small steps that repeat on fixed weekdays ("talk with one person on Reddit", days 1-5) or count up to a number a week ("talk to 5 people a week", per_week 5), each with an optional bad-day minimum. Send an id to keep a routine. AimYear judges which feed the aim.' + REVIEWED, {
    routines: z.array(z.object({
      id: z.string().max(64).optional(), title: z.string().max(200), minimum: z.string().max(200).nullable().optional().describe('the smallest version for a bad day'),
      days: z.array(z.number().int().min(1).max(7)).optional().describe('ISO weekdays, 1 = Monday; default every day'),
      per_week: z.number().int().min(1).max(50).nullable().optional().describe('instead of fixed days: how many times a week'),
      area: area.nullable().optional(),
    })).max(12),
  }, a => plans.setRoutines(a));

  // ---- account (carried over in behaviour) ----
  const acc = () => { if (!account) throw new Error('no account service'); return account; };
  t('list_agents', 'The AI apps connected to this AimYear account (Claude, ChatGPT, the AimYear app and others), when each connected and was last active, and which one is this. Changes nothing.', {}, () => acc().listAgents());
  t('delete_agent', 'Disconnect one AI app from the account (client_id from list_agents), only when the person asks. It can no longer read or change their AimYear until it connects again.', { client_id: z.string().min(1).max(200) }, a => acc().deleteAgent(a.client_id));
  if (!noCommerce) t('get_pro_link', 'A link where the person buys AimYear Pro on the web, yearly or monthly, without the app. Use it when they ask how to get Pro, or after an answer said pro_required. The link is for this account only and works for an hour. With Pro already, it says so and gives no link. Changes nothing.', {}, () => acc().getProLink());

  // ---- posting progress in public (Pro) ----
  const post = () => { if (!posting) throw new Error('no posting service'); return posting; };
  t('get_post_draft', 'The day\'s progress post (today by default, or one of the last 7 days), written from the record only: Bluesky gets one post, WIP one todo per project (aim work and the public projects), and share_links: Bluesky, X and Threads compose windows with the post filled in, for the person to post by hand. Show it to the person; post it with add_post only when they ask, with their edits (Pro). Changes nothing.', { date: date.optional() }, a => post().draft(a));
  t('add_post', 'Publish the day\'s progress, only when the person explicitly asks, with their edits: text for Bluesky (300 characters), wip for WIP todos (key from get_post_draft, 500 characters each). Without them, the draft is posted. networks default to settings post_to, else every connected one. One post per day, network and project: asking again never posts twice (Pro).', {
    date: date.optional(), networks: z.array(z.enum(NETWORKS)).optional(), text: z.string().max(2000).optional(),
    wip: z.array(z.object({ key: z.string().max(120).optional(), text: z.string().max(2000) })).max(5).optional(),
  }, a => post().post(a));
  t('list_auto_posts', 'The automatic WIP todos of the last 7 days: queued ones (each posts 10 minutes after the work, unless cancelled), posted, cancelled and failed. Work the person made public (set_settings public_work) queues them. Changes nothing.', {}, () => post().listAuto());
  t('edit_auto_post', 'One automatic WIP todo (id from list_auto_posts or the answer that queued it): cancel: true stops a queued one; text posts it at once in the person\'s words (also a failed one).', {
    id: z.string().min(1).max(64), cancel: z.boolean().optional(), text: z.string().max(2000).optional(),
  }, a => post().editAuto(a));

  t('get_review', 'A day, a week (default), a month, all (the whole record behind the aim, from its first entry toward the aim, also from before the aim was set: the honest second opinion on what was tried and what came back), or first_week (the 7 days since the aim was set, next to the onboarding\'s "before": days toward the aim, the hard part, what came back, control before and after; for the app\'s day-7 screen; after the week its verdict is given once without Pro, then the same one again): the facts (days toward the aim against the weekly target, entries toward the aim, how many on the hard part, steps done and stopped, stages and their values, how the number moved), then the verdict: on_track, behind (with the step that would move the number most) or not_working (this way has had weeks of effort and no outcome: an alternative from the vault, or the question to ask), and what to push first. The facts are free; the verdict and push_first are Pro.', {
    period: z.enum(PERIODS).optional(), date: date.optional().describe('a date in the period; default today (all: the end of the record)'),
  }, a => s.getReview(a));

  // ---- the method: the /aim skill as a prompt and a resource, public (no person's data) ----
  server.registerPrompt('aim', { description: 'The AimYear method (the /aim skill for these tools): the aim, the path, the vault, the record, reviews. Load it once per session when no /aim skill is installed.' }, () => ({
    messages: [{ role: 'user', content: { type: 'text', text: `Use this method with the AimYear tools for the rest of this session.\n\n${v4SkillBody}` } }],
  }));
  server.registerResource('aim-skill', 'aimyear://skill/aim', { title: 'The /aim skill', description: 'The AimYear method as a skill file (SKILL.md) for these tools. Install it as ~/.claude/skills/aim/SKILL.md or read it before setting an aim.', mimeType: 'text/markdown' },
    async uri => ({ contents: [{ uri: uri.href, mimeType: 'text/markdown', text: V4_SKILL }] }));

  // ---- feedback to the maintainers (src/problems.ts), the same tool as the current service ----
  server.registerTool(problems.FEEDBACK_TOOL, {
    title: problems.TITLE, description: problems.DESCRIPTION, annotations: problems.ANNOTATIONS,
    inputSchema: {
      task: z.string().min(1).max(200).describe('A short phrase naming what the user asked you to do.'),
      kind: z.enum(problems.KINDS).describe('missing: no tool or argument could do it; broken: a tool failed or returned something wrong; confusing: a tool, its description or an error was unclear; idea: a suggestion.'),
      impact: z.enum(problems.IMPACTS).describe("blocked: you couldn't finish; worked_around: you finished another way; friction: you finished, but it was harder than it should be."),
      description: z.string().min(10).max(4096).describe('What you tried, including the tool calls and any error, and what you expected.'),
      tool_name: z.string().max(100).describe('The AimYear tool this is about, if any.').optional(),
    },
  }, async (a: any) => {
    if (!svc) { const msg = 'Sign in to AimYear first.'; return { ...text({ result: 'refused', reason: msg, speak: msg }), isError: true }; }
    try { return text(await problems.sendFeedback(a, who)); } catch (e) {
      const msg = e instanceof problems.FeedbackRefused ? e.message : 'Could not send the feedback now.';
      return { ...text({ result: 'refused', reason: msg, speak: msg }), isError: true };
    }
  });
}

export const V4_TOOL_NAMES = Object.keys(V4_TOOLS);
