/**
 * The v4 tool surface, step 1 (proposals/backend-redesign.md, "Tools" and "Build order").
 * New names, no aliases for the old ones. Every tool answers with the envelope
 * (src/v4/envelope.ts); every write passes the gate first.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import * as problems from '../problems.js';
import { REVIEWED } from './envelope.js';
import { V4_TOOLS } from './access.js';
import type { V4Service } from './service.js';
import { AREAS, DAY_LEVELS, TRACKINGS, WEEKDAYS } from './types.js';

export const V4_INSTRUCTIONS = `AimYear keeps one person's big aim for the year and an honest record of what moved toward it. Every tool acts as the signed-in person.

Start every chat with get_brief and say its speak line: what runs, today's entries, and the days toward the aim this week against the weekly target (the number AimYear leads with, not a streak).

The record: an entry is one fact of work that already happened. A move (add_entry without minutes) and a session (start_work → stop_work, or add_entry with minutes) count the same; minutes never add weight. Say what changed: who, how many, what came back ("emailed 3 founders about a pilot; 1 replied"), not "worked on marketing". AimYear's reviewer judges each entry: toward the aim or not, the hard part or not. If the person disagrees, correct it with edit_entry (toward_aim, hard); the correction is kept. Start or stop the timer only when the person asks; recording past work with add_entry is always fine. A session under 2 minutes is an accidental start and is not recorded.

The week's shape: describe_week once, from the person's words (busy time, free blocks, meetings toward the aim); describe_day only when a day differs (lighter, fuller, none, or free blocks from your own calendar). AimYear stores busy time without titles.

Every reply has result: done, done_with_changes (saved, but AimYear changed something: tell the person what changed), needs_changes (not saved: fix what requests lists and call again) or refused (say the reason; for off-topic content, belongs says where it goes instead). A well-formed request can still be refused by AimYear's reviewer. Every reply has speak: say it in your own words. When a result has quiet_numbers: true, speak in words, moves and days only, never minutes or percentages.

${problems.INSTRUCTIONS}`;

const area = z.enum(AREAS);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('YYYY-MM-DD in the person\'s timezone');
const hhmm = z.string().describe('HH:MM, 24-hour, local time');
const blockKind = z.enum(['busy', 'free', 'aim_meeting']).describe('busy: time taken by anything (stored without its title); free: a free block; aim_meeting: a meeting toward the aim (keeps its title)');
const title = z.string().max(200).optional().describe('only for aim_meeting: who it is with and what about. Titles of other blocks are not stored');

type Kind = 'read' | 'write' | 'idempotent' | 'destructive';
const KINDS: Record<string, Kind> = {
  get_brief: 'read', list_entries: 'read', get_settings: 'read',
  add_entry: 'write', start_work: 'write', stop_work: 'write',
  edit_entry: 'idempotent', set_settings: 'idempotent', describe_week: 'destructive', describe_day: 'idempotent',
  delete_entry: 'destructive',
};
const titleOf = (name: string) => name.split('_').map((w, i) => i === 0 ? w[0].toUpperCase() + w.slice(1) : w).join(' ');
const annotations = (name: string) => {
  const k = KINDS[name];
  return { title: titleOf(name), readOnlyHint: k === 'read', destructiveHint: k === 'destructive', idempotentHint: k === 'read' || k === 'idempotent' || name === 'describe_week', openWorldHint: false };
};

const text = (x: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(x) }] });

/** svc is null for an anonymous caller: the tools are listed, and every call is refused. */
export function registerV4Tools(server: McpServer, svc: V4Service | null, who = '') {
  const t = (name: string, description: string, shape: Record<string, z.ZodTypeAny>, fn: (a: any) => Promise<unknown>) => {
    if (!V4_TOOLS[name]) throw new Error(`v4: ${name} has no entry in src/v4/access.ts`);
    server.registerTool(name, { title: titleOf(name), description, inputSchema: shape, annotations: annotations(name) }, async (args: any) => {
      if (!svc) { const msg = 'Sign in to AimYear first: this tool acts on your own aim and record.'; return { ...text({ result: 'refused', reason: msg, speak: msg }), isError: true }; }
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

  t('get_brief', 'Call at the start of every chat. The facts for now: the aim, what runs, today\'s entries, days toward the aim this week against the weekly target (a move and a session count the same), and the week\'s shape for today. Say its speak line.', {}, () => s.getBrief());

  t('add_entry', 'Record one fact of work that already happened: a move (no minutes) or past work with its minutes. Say what changed: who, how many, what came back. AimYear judges whether it is toward the aim and the hard part; correct that with edit_entry if the person disagrees. Not for plans or ideas.' + REVIEWED, {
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

  t('start_work', 'Start the timer on a piece of work, only when the person asks. Several sessions can run at once. With tracking set to moves there is no timer.' + REVIEWED, {
    what: z.string().max(300).describe('what the work is, e.g. "send the pilot offer to 3 companies"'),
    project: z.string().max(80).optional().describe('a plain name for work that is not toward the aim'), area: area.optional(),
  }, a => s.startWork(a));

  t('stop_work', 'Stop a running session, only when the person asks, and record what changed. The session becomes an entry and is reviewed like add_entry; if the review asks for changes, the session keeps running. Under 2 minutes is taken as an accidental start and not recorded.' + REVIEWED, {
    what: z.string().max(1000).describe('what changed: who, how many, what came back'),
    session_id: z.string().optional().describe('which session, from get_brief; needed only when several run'),
    end_at: z.string().optional().describe('when it ended, ISO 8601 with offset, if not now'),
  }, a => s.stopWork(a));

  t('describe_week', 'Save the person\'s usual week from their own words, once: busy time (stored without titles), free blocks, and meetings toward the aim (with their titles). Replaces the earlier description.' + REVIEWED, {
    blocks: z.array(z.object({ days: z.array(z.enum(WEEKDAYS)).describe('mon … sun'), kind: blockKind, from: hhmm, to: hhmm, title })).max(60),
  }, a => s.describeWeek(a));

  t('describe_day', 'An optional change for one day (today by default, up to 14 days ahead): lighter, usual, fuller or none, and/or the day\'s free and busy blocks from your own calendar. Never a daily questionnaire: only when the day differs from the usual week.' + REVIEWED, {
    date: date.optional(), level: z.enum(DAY_LEVELS).nullable().optional(),
    blocks: z.array(z.object({ kind: blockKind, from: hhmm, to: hhmm, title })).max(60).nullable().optional(),
  }, a => s.describeDay(a));

  t('get_settings', 'The person\'s settings: timezone, tracking (time, moves or quiet) and weekly target.', {}, () => s.getSettings());

  t('set_settings', 'Change settings. tracking: time (sessions with minutes, plus moves), moves (no timer, no minutes stored) or quiet (the record is kept, but nothing is said in minutes or percentages). weekly_target: days a week toward the aim, 1 to 7.' + REVIEWED, {
    timezone: z.string().max(64).optional().describe('IANA name, e.g. Europe/Madrid'),
    tracking: z.enum(TRACKINGS).optional(),
    weekly_target: z.number().int().optional(),
  }, a => s.setSettings(a));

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
