/**
 * One table decides what answers without a token.
 *
 * The rule: anything that only DESCRIBES the server (who it is, which tools and prompts
 * it has, the OAuth discovery documents) is public, because the same text is already
 * public in the README and on aimyear.com. Anything that reads or writes a person's
 * aim, plan, timer or history needs a sign-in, because all of it is private.
 * Anything missing from this table counts as `auth`.
 *
 * Every gate reads from here: the MCP handler (which JSON-RPC methods answer without
 * a token), the tool wrapper (a second check before any tool runs) and the HTTP
 * routes. test/access.test.ts fails when a tool or route has no entry, and when
 * docs/ACCESS.md is stale.
 */
export type Level = 'public' | 'auth' | 'admin';
export interface Entry { level: Level; why: string }

const pub = (why: string): Entry => ({ level: 'public', why });
const auth = (why: string): Entry => ({ level: 'auth', why });
const admin = (why: string): Entry => ({ level: 'admin', why });

/** JSON-RPC methods on /mcp. */
export const METHODS: Record<string, Entry> = {
  'initialize': pub('server name, version, capabilities and instructions; public in the README'),
  'notifications/initialized': pub('handshake acknowledgement, carries no data'),
  'ping': pub('liveness only'),
  'tools/list': pub('tool names, descriptions and schemas; public in the README'),
  'prompts/list': pub('prompt names and descriptions; public in the README'),
  'prompts/get': pub('fixed prompt text, the same for everyone'),
  'resources/list': pub('resource names; only the public /aim skill is listed'),
  'resources/templates/list': pub('resource templates; none are private'),
  'resources/read': pub('the /aim skill text (aimyear://skill/aim and skill://aim/SKILL.md), the same for everyone and public in the repo; no resource holds a person\'s data'),
  'tools/call': auth('every tool reads or writes one person\'s private aim, plan, timer or history'),
  // Protocol revision 2026-07-28 (src/modern.ts) and its Skills extension (SEP-2640).
  'server/discover': pub('2026-07-28: supported versions, capabilities, server name and instructions, the same as initialize'),
  'skills/list': pub('2026-07-28 Skills extension: the /aim skill\'s name, description, file URI, size and SHA-256; the skill is public in the repo'),
  'skills/get': pub('2026-07-28 Skills extension: the same entry as skills/list for one skill URI; unknown URIs get -32602'),
  'resources/directory/read': pub('2026-07-28 Skills extension (directoryRead): the file names in a skill folder (skill://aim holds only SKILL.md); no resource holds a person\'s data'),
  'subscriptions/listen': auth('2026-07-28: a long-lived stream of list-change notifications; the server never changes its lists at run time, and an open stream costs an instance, so only signed-in clients'),
};

const read = auth('reads the signed-in person\'s private data');
const write = auth('changes the signed-in person\'s data');

/** Tools. Every tool acts as one person, so none is public; the entries say what each touches. */
export const TOOLS: Record<string, Entry> = {
  get_goal: read, check_goal_draft: auth('checks a draft against the rubric using the person\'s timezone'),
  set_goal: write, record_progress: write, set_levers: write, set_projects: write,
  get_path: read, set_milestones: write, set_tracks: write, edit_milestone: write, add_steps: write, edit_step: write, delete_step: write, next_steps: read,
  get_commitments: read, set_commitments: write, get_capacity: read,
  get_planning_context: read, get_plan: read, set_plan: write, get_routines: read, set_routines: write, edit_plan_item: write, delete_plan_item: write, set_day_mode: write,
  get_now: read, start_session: write, add_note: write, split_attention: write, stop_session: write, stop_timer: write,
  add_session: write, edit_session: write, delete_session: write, list_sessions: read, find_gaps: read,
  add_move: write, list_moves: read, delete_move: write,
  summarize_day: read, summarize_week: read, find_leaks: read,
  get_insights: read,
  get_settings: read, set_settings: write, add_device: write, list_devices: read, delete_device: write,
  list_agents: auth('reads which agents are connected to the person\'s account (never their tokens)'),
  delete_agent: auth('disconnects one of the person\'s own agents'),
  add_social_account: auth('stores the person\'s own WIP or Bluesky login, encrypted'),
  list_social_accounts: auth('reads which networks the person connected (never the logins)'),
  delete_social_account: auth('deletes the person\'s saved network login'),
  get_post_draft: auth('drafts a post from the person\'s private record and reads their own feed'),
  add_post: auth('posts on the person\'s own WIP or Bluesky account, at their explicit request'),
  list_wip_projects: auth('reads the person\'s own WIP projects with their saved WIP login'),
  list_auto_posts: auth('reads the person\'s automatic WIP todos (queued, posted, cancelled)'),
  edit_auto_post: auth('changes the person\'s automatic WIP todo and posts it on their own WIP account, at their request'),
  delete_auto_post: auth('cancels the person\'s automatic WIP todo before it posts'),
  get_pro_link: auth('makes a short-lived checkout link for the signed-in person\'s own account; changes nothing'),
  send_feedback: auth('sends the agent\'s note about the tools to the AimYear maintainers through problems.dev, masked for secrets and emails and not tied to the person; reads and changes none of their data'),
};

/** HTTP routes, "VERB /path". */
export const ROUTES: Record<string, Entry> = {
  'GET /health': pub('liveness and version'),
  'GET /': pub('redirects to https://aimyear.com/'),
  'POST /mcp': auth('MCP endpoint (Bearer: OAuth access token, static token or the app\'s Firebase ID token); methods marked public in METHODS answer without a token'),
  'POST /c/:token/mcp': auth('legacy connector URL with the token in the path'),
  'GET /mcp': pub('405: the server is stateless, POST only'),
  'DELETE /mcp': pub('405: the server is stateless, POST only'),
  'GET /c/:token/mcp': pub('405: the server is stateless, POST only'),
  'DELETE /c/:token/mcp': pub('405: the server is stateless, POST only'),
  'GET /now/:token': auth('the person\'s running timer, for the menu bar app'),
  'POST /pull/:token': auth('claims the person\'s desktop reminders'),
  'POST /social/post': auth('the Post action of the evening offer: posts the person\'s day at their explicit request (Bearer token)'),
  'GET /social/auto-posts': auth('the person\'s automatic WIP todos of a day, for the app (Bearer token)'),
  'POST /social/auto-posts/:id/cancel': auth('Cancel on the person\'s automatic WIP todo: it does not post (Bearer token)'),
  'POST /social/auto-posts/:id/edit': auth('Edit on the person\'s automatic WIP todo: their text, posted at once on their WIP (Bearer token, Pro)'),
  'POST /tick/:token': admin('scheduler: delivers due reminders, automatic WIP todos and gift emails for everyone'),
  'POST /desktop/reminders': auth('a desktop app takes the person\'s due reminders (Bearer token)'),
  'POST /desktop/reminders/action': auth('Break or Snooze on the person\'s stand-up reminder (Bearer token)'),
  'POST /devices/live-activity': auth('the person\'s iPhone reports its Live Activity tokens for the running timer (Bearer token, Pro)'),
  'POST /account/open-day': auth('completes the person\'s today before the app reads it: routines in the plan, Pro status mirrored (Bearer token)'),
  'GET /account/agents': auth('the agents connected to the person\'s account (Bearer token)'),
  'DELETE /account/agents/:clientId': auth('disconnects one of the person\'s agents (Bearer token)'),
  'GET /account/export': auth('everything the server keeps about the person, as JSON (Bearer token)'),
  'POST /account/delete': auth('deletes the person\'s account and data; the app\'s Firebase sign-in only, with {"confirm": true}'),
  'GET /email/unsubscribe': pub('the weekly review email\'s unsubscribe link: a confirm page; the signed token (HMAC of the uid) is the proof, no sign-in'),
  'POST /email/unsubscribe': pub('one-click unsubscribe (RFC 8058): turns off the weekly review email of the uid in the signed token, nothing else'),
  'GET /pro/checkout': pub('the web checkout for Pro: the signed link (HMAC of the uid and an expiry an hour ahead) is the proof, no sign-in; it only buys for that uid and shows that account\'s email'),
  'POST /paddle/webhook': pub('Paddle notifications (transaction.completed): Paddle\'s HMAC signature with PADDLE_WEBHOOK_SECRET is the proof; a paid AimYear Pro transaction is posted to RevenueCat, a paid gift becomes a gift record with a code, an approved full refund of a gift voids its code or revokes its promotional Pro; anything else is ignored'),
  'GET /gift': pub('the gift page: the order form and Paddle\'s checkout for the one-time gift price; reads nothing, writes nothing (the order travels in Paddle\'s custom data)'),
  'GET /gift/redeem': pub('the redeem page: shows the code from the link and signs in with Firebase in the browser; reads nothing, writes nothing'),
  'GET /gift/card': pub('the gift postcard: the code in the link is the key (as on the redeem page); reads that one gift (names, message, code) and shows it on a picture the browser draws; writes nothing. Unknown code 404, refunded 410'),
  'GET /gift/cards/*': pub('the postcard pictures (static JPEGs from assets/gift-cards); no data'),
  'POST /gift/redeem': auth('redeems a gift code for the signed-in person: three months of promotional Pro in RevenueCat for that uid only, once per code (Bearer token)'),
  'POST /revenuecat/webhook': admin('RevenueCat subscription events; the Authorization header must equal REVENUECAT_WEBHOOK_AUTH'),
  'GET /.well-known/oauth-authorization-server': pub('OAuth discovery (RFC 8414)'),
  'GET /.well-known/oauth-protected-resource': pub('OAuth discovery (RFC 9728)'),
  'GET /.well-known/oauth-protected-resource/mcp': pub('OAuth discovery for the /mcp resource'),
  'GET /.well-known/openai-apps-challenge': pub('OpenAI plugin domain check: the token from the OpenAI dashboard (env OPENAI_APPS_CHALLENGE), 404 when unset'),
  'POST /register': pub('dynamic client registration: a client registers itself before anyone signs in'),
  'GET /authorize': pub('starts sign-in; the page signs the person in with Firebase'),
  'POST /authorize': pub('same as GET /authorize, form-encoded'),
  'POST /authorize/approve': pub('the person\'s Allow/Deny; requires a fresh Firebase ID token in the body'),
  'POST /token': pub('code and refresh-token exchange; requires the code or refresh token itself'),
  'POST /revoke': pub('token revocation; requires the token itself'),
};

export const levelOfMethod = (m: string): Level => METHODS[m]?.level ?? 'auth';
export const levelOfTool = (name: string): Level => TOOLS[name]?.level ?? 'auth';

/**
 * A JSON-RPC body is public only if EVERY message in it is a public method.
 * An unparseable, empty or non-object body is not public.
 */
export function isPublicBody(body: unknown): boolean {
  const msgs = Array.isArray(body) ? body : [body];
  if (msgs.length === 0) return false;
  return msgs.every(m => !!m && typeof m === 'object' && typeof (m as any).method === 'string' && levelOfMethod((m as any).method) === 'public');
}

/** docs/ACCESS.md, generated from the tables. */
export function renderAccessDoc(): string {
  const rows = (t: Record<string, Entry>) => Object.entries(t).map(([k, e]) => `| \`${k}\` | ${e.level} | ${e.why} |`).join('\n');
  return `# Who can call what

Generated from \`src/access.ts\` by \`npm run access-doc\`. Do not edit by hand.

Rule: what only describes the server is public; everything that reads or writes a person's
aim, plan, timer or history needs a sign-in. Anything not listed needs a sign-in.

## MCP methods

| Method | Access | Why |
|---|---|---|
${rows(METHODS)}

## Tools

| Tool | Access | Why |
|---|---|---|
${rows(TOOLS)}

## HTTP routes

| Route | Access | Why |
|---|---|---|
${rows(ROUTES)}
`;
}
