/**
 * Who may call what on the v4 service. Same rule as src/access.ts: what only describes the
 * server is public (the JSON-RPC methods there, reused as they are); every tool acts as one
 * person and needs a sign-in. test/v4-tools.test.ts fails when a tool has no entry.
 */
import type { Entry } from '../access.js';

const read: Entry = { level: 'auth', why: 'reads the signed-in person\'s private data' };
const write: Entry = { level: 'auth', why: 'changes the signed-in person\'s data, after the gate\'s review' };

export const V4_TOOLS: Record<string, Entry> = {
  get_brief: read, get_review: read,
  add_entry: write, list_entries: read, edit_entry: write, delete_entry: write,
  start_work: write, stop_work: write, pause_work: write,
  describe_week: write, describe_day: write,
  get_settings: read, set_settings: write,
  remember: write, recall: read, edit_memory: write, forget: write,
  get_post_draft: read, add_post: { level: 'auth', why: 'posts the signed-in person\'s progress to their own connected accounts, only when they ask' },
  list_auto_posts: read, edit_auto_post: { level: 'auth', why: 'cancels or posts one of the signed-in person\'s automatic WIP todos' },
  list_agents: read, delete_agent: { level: 'auth', why: 'disconnects one of the signed-in person\'s own agents (their OAuth tokens), only when they ask' }, get_pro_link: read,
  set_plan: write, edit_plan_item: write, get_routines: read, set_routines: write,
  set_aim: write, get_path: read, set_path: write, edit_step: write, edit_stage: write, record_progress: write,
  send_feedback: { level: 'auth', why: 'sends the agent\'s note about the tools to the AimYear maintainers through problems.dev, masked for secrets and emails and not tied to the person; reads and changes none of their data' },
};

/** HTTP routes of the v4 service. */
export const V4_ROUTES: Record<string, Entry> = {
  'GET /health': { level: 'public', why: 'liveness, version and rules version' },
  'POST /mcp': { level: 'auth', why: 'MCP endpoint (Bearer: OAuth access token, static token or the app\'s Firebase ID token); public JSON-RPC methods answer without a token' },
  'GET /mcp': { level: 'public', why: '405: stateless, POST only' },
  'DELETE /mcp': { level: 'public', why: '405: stateless, POST only' },
  'POST /revenuecat/webhook': { level: 'admin', why: 'RevenueCat events (Authorization: REVENUECAT_WEBHOOK_AUTH) keep the Pro status under the v4 root' },
  'POST /paddle/webhook': { level: 'public', why: 'Paddle events, checked by their signature (PADDLE_WEBHOOK_SECRET); a Pro purchase is posted to RevenueCat' },
  'GET /pro/checkout': { level: 'public', why: 'the web checkout page; opens only with a signed, one-hour link from get_pro_link' },
  'POST /tick': { level: 'admin', why: 'scheduler (Bearer: Google identity token of AIMYEAR_TICK_INVOKER): the problems.dev outbox, due automatic WIP todos, pushes, and weekly review emails where turned on' },
  'POST /tick/:token': { level: 'admin', why: 'the same as POST /tick, for scripts with a static token' },
  'POST /devices': { level: 'auth', why: 'registers the signed-in person\'s device for pushes; the app\'s Firebase sign-in, and Pro or the free first week' },
  'POST /devices/unregister': { level: 'auth', why: 'removes one of the signed-in person\'s devices; the app\'s Firebase sign-in only' },
  'POST /devices/live-activity': { level: 'auth', why: 'the signed-in person\'s iPhone reports its Live Activity tokens; the app\'s Firebase sign-in only' },
  'POST /account/delete': { level: 'auth', why: 'deletes the signed-in person\'s account and data; the app\'s Firebase sign-in only, with {"confirm": true}' },
  'GET /ideas/transcribe': { level: 'auth', why: 'whether the server recognizes speech for the signed-in app' },
  'POST /ideas/transcribe': { level: 'auth', why: 'the words of the signed-in person\'s recording; the audio is not kept' },
  'POST /ideas/clean': { level: 'auth', why: 'misheard words and broken sentences fixed from the signed-in person\'s aim, path, routines and ideas; nothing is saved' },
  'POST /path/propose': { level: 'auth', why: 'proposes changes to the signed-in person\'s path from their words (Pro or the free first week); nothing is saved' },
  'POST /path/apply': { level: 'auth', why: 'writes the changes the signed-in person accepted to their path, through set_path, edit_step and edit_stage and the gate\'s review' },
  'GET /social': { level: 'public', why: 'the page that connects WIP and Bluesky; opens only with a signed, one-hour link (POST /social/link or a posting answer\'s connect_url) and shows only that uid\'s connections' },
  'POST /social/connect': { level: 'public', why: 'connects WIP (API key) or Bluesky (app password) for the uid inside the signed link only; the login is checked, sealed and never shown again' },
  'POST /social/disconnect': { level: 'public', why: 'disconnects WIP or Bluesky for the uid inside the signed link only' },
  'GET /social/wip/start': { level: 'public', why: 'redirects to WIP\'s OAuth with a signed 15-minute state for the uid inside the signed link' },
  'GET /social/wip/callback': { level: 'public', why: 'WIP\'s OAuth redirect: the code is exchanged and the token sealed for the uid inside the signed state only' },
  'POST /social/link': { level: 'auth', why: 'a one-hour link to the signed-in person\'s own connect page' },
  'GET /.well-known/openai-apps-challenge': { level: 'public', why: 'the domain token OpenAI\'s plugin dashboard checks (OPENAI_APPS_CHALLENGE)' },
  'GET /email/unsubscribe': { level: 'public', why: 'the confirm page; the signed link is the proof and GET changes nothing' },
  'POST /email/unsubscribe': { level: 'public', why: 'turns the weekly review email off for the uid inside the signed link only' },
  'OAuth (/register, /authorize, /authorize/approve, /token, /revoke, /.well-known/*)': { level: 'public', why: 'the same OAuth 2.1 flow as the current service (src/oauth.ts)' },
};
