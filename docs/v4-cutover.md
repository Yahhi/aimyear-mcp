# v4 cutover plan (plan only: nothing here has been done)

What changes at `mcp.aimyear.com` when the v4 service (`aimyear-mcp-v4`, `dist/v4/index.js`)
replaces the current one (`aimyear-mcp`), and what the clients need first. Written 2026-12-07
on branch `v4`. The spec is `proposals/backend-redesign.md` in the AimYear project ("Delivery":
same URL after cutover, the app keeps the old service until it is redesigned, migration after).

## Who calls `mcp.aimyear.com` today

| Client | What it calls | Breaks if `/mcp` becomes v4 |
|---|---|---|
| AI agents (Claude, ChatGPT, Codex, Cursor...) via OAuth | `/mcp` old tools, OAuth routes | No: same OAuth tokens and clients (same Firestore collections); they get the v4 tools on their next `tools/list`. Agents with the old `/aim` skill installed locally keep calling old names until it is updated. |
| v2 app (iOS, Android, desktop), Firebase ID token | `/mcp` old tools (`start_session`, `stop_session`, `set_plan`...), `/account/*`, `/social/post`, `/social/auto-posts/*`, `/desktop/reminders*`, `/devices/live-activity`, `/gift/redeem`; reads Firestore `users/{uid}/...` directly (docs/app-data.md) | Yes: old tool names, routes v4 does not serve, and it reads the old layout. |
| v1 app in the stores | writes Firestore directly, some routes | Yes, the same way. |
| Chrome extension, VS Code extension | `/mcp` old tools (`get_goal`, `start_session`, `stop_session`, `edit_session`, `split_attention`) | Yes. |
| mac-timer | `/now/:token`, `/pull/:token` (the us-central1 copy) | Only if pointed at the new service. |
| RevenueCat, Paddle, Cloud Scheduler, SES unsubscribe links, gift pages | `/revenuecat/webhook`, `/paddle/webhook`, `/tick/:token`, `/email/unsubscribe`, `/gift*`, `/pro/checkout` | Partly (below). |

## What v4 serves and what it does not

Served by v4: `/mcp` (v4 tools only), the OAuth routes and `/.well-known/*` metadata, `/health`,
`/tick/:token`, `/revenuecat/webhook`, `/paddle/webhook` (Pro purchases only), `/pro/checkout`,
`/email/unsubscribe`, `/ideas/transcribe`, `/ideas/clean`, `/account/delete` (since 2026-12-07).

Not served: `/c/:token/mcp`, `/now`, `/pull`, `/account/*` except delete (open-day, agents, export),
`/social/post`, `/social/auto-posts/*`, `/desktop/reminders*`, `/devices/live-activity`,
`/gift`, `/gift/redeem`, `/gift/card*` and gift events in `/paddle/webhook`,
`/.well-known/openai-apps-challenge`, `/` (redirect to aimyear.com).

## The data problem to decide first

v4 writes only `v4/main/users/{uid}/...`; the app reads only `users/{uid}/...`. From the moment
a person's agent talks to v4, the app shows a record the agent no longer writes, and the agent
does not see what the app records. So cutover is per person, not per URL, unless the app moves
at the same time. Options for Valentina:

1. **Agents and app together (recommended).** Wait for the app's v4 version (below); cut
   over the URL, run `scripts/v4-migrate.ts` per person, ship the app.
2. **Agents first, app later.** Cut over now; people who use the app see a frozen record until
   the app moves. Acceptable only while the app's users are few and told.
3. **Proxy the old surface through v4.** v4 forwards what it does not serve (the app's routes,
   and `/mcp` calls made with a Firebase ID token) to the old service's run.app URL
   (`AIMYEAR_LEGACY_URL`, not built). Keeps the app working, but the two records still
   diverge for anyone who uses both, so it only buys time.

## Steps at cutover (whichever option)

1. Secrets and env on `aimyear-mcp-v4`, as on the current service: `AIMYEAR_BASE_URL=https://mcp.aimyear.com`
   (the OAuth issuer must be the public URL, or every existing token's metadata points
   elsewhere), `AIMYEAR_TOKENS` from the secret `aimyear-v4-tokens` (or a production one),
   `AIMYEAR_SOCIAL_KEY` (the same secret; v4 keeps its own `social` docs, so WIP and Bluesky
   are connected again once, with `connect_social`), `REVENUECAT_SECRET_KEY`, `REVENUECAT_WEBHOOK_AUTH`, the Paddle and checkout
   set (`PADDLE_ENV`, `PADDLE_CLIENT_TOKEN`, `PADDLE_PRICE_YEARLY`, `PADDLE_PRICE_MONTHLY`,
   `CHECKOUT_LINK_SECRET`, `PADDLE_WEBHOOK_SECRET`, `REVENUECAT_PADDLE_PUBLIC_KEY`), the SES role
   (`AWS_ROLE_ARN`, `AWS_REGION`), `TYPESAFE_API_KEY`, `PROBLEMS_PUBLIC_KEY`, the Claude federation.
   Not `AIMYEAR_PRO_UIDS` unless still wanted.
2. Move the Cloud Run domain mapping `mcp.aimyear.com` from `aimyear-mcp` to `aimyear-mcp-v4`
   (same region, europe-west1; the CNAME to `ghs.googlehosted.com` stays). The certificate is
   reissued for the new mapping: expect minutes of TLS errors; do it at a quiet hour.
3. Point the `aimyear-tick` scheduler job at the v4 service's `/tick/<token>`, and keep a
   second job for the old service while it still sends gifts, desktop reminders and its own
   auto posts (or retire those first).
4. RevenueCat webhook stays `https://mcp.aimyear.com/revenuecat/webhook` (now v4: it keeps
   `v4/main/users/{uid}/pro/main`). Paddle's notification destination stays
   `https://mcp.aimyear.com/paddle/webhook`; **gift events then reach v4, which ignores them**:
   move gifts first (port `src/gift.ts` routes) or give Paddle a second destination for the old
   service's run.app URL, filtered to gift prices.
5. Old weekly review emails: the old service queues them in `pending`; turn its email off
   the same day, or people get two Sunday emails. **Done 2026-12-12:** v4 deployed with
   `V4_EMAIL=1`, and the old service (0.16.1, main 030107d) with `AIMYEAR_WEEKLY_EMAIL=off`.
   Not by unsetting `AWS_ROLE_ARN`: the old service sends gift emails through the same SES role.
6. Old auto WIP todos and desktop reminders run from the old tick: they stop when its
   scheduler job stops.
7. Migration: `npx tsx scripts/v4-migrate.ts --uid <uid>` (dry run, counts), then `--apply`
   per person. Valentina's v4 account already has an aim and path: hers needs `--force` (it
   replaces the v4 path and settings with the old ones) or no migration at all.
   A migrated aim keeps its first date (`set_at` = the old goal's `createdAt`), and the free
   first week counts from it (0.18.1, `src/v4/free-week.ts`): for most migrated people it is
   already over. People who already pay keep Pro as before. A migrated person without Pro
   still gets the first-week verdict once (`get_review {period: "first_week"}`).
8. Update the `/aim` skill everywhere it is installed (`skills/aim` in this repo becomes
   `skills/aim-v4`; the AimYear plugin for Claude Code, the ChatGPT plugin, Codex) and the
   landing page's tool list.
9. Republish the MCP Registry entry (`io.github.Yahhi/aimyear-mcp`) right after the domain
   moves: `server.json` already says 0.18.0 and `https://mcp.aimyear.com/mcp`. Add the
   `mcp-surface/1` block under `_meta` → `io.modelcontextprotocol.registry/publisher-provided`
   with the hash from `surface-v4.lock.json` (`npm run surface-lock-v4` writes it; the test
   `test/surface-v4.test.ts` fails when the surface changes without a new V4_VERSION). Until
   then the Registry says 0.12.1, which is behind even the old server (0.16.0): the worklore
   checkup of 2026-12-07 reported that as C6 FAIL. Not published before cutover, because the
   entry describes what `mcp.aimyear.com` serves.
10. Rollback: move the domain mapping back to `aimyear-mcp`. Writes made in v4 meanwhile stay
   in `v4/main` and are not seen by the old service.

## What the app needs (v2 app, all platforms)

- **Reads** from `v4/main/users/{uid}/...` instead of `users/{uid}/...`: `aim/main`,
  `path/main` (tracks, stages, steps in one doc), `entries` (moves and sessions in one
  collection; `minutes: null` is a move), `timer/main` (what runs), `plans/{date}`,
  `routines/main`, `settings/main`, `progress`, `vault`, `reviews/{id}`, `pro/main`,
  `social/{network}` (no secret is readable: the login is sealed), `posts`, `auto_posts`.
  Firestore security rules for `v4/main/users/{uid}/**`: read for that uid, no writes.
- **Writes** through v4 tools on `/mcp` with the Firebase ID token (already accepted by v4):
  `start_work` / `stop_work` / `add_entry` / `edit_entry` / `delete_entry` instead of the
  session and move tools; `set_plan` / `edit_plan_item` (no `/account/open-day`: v4 adds
  routines when the day is read, it writes no day document); `set_aim`, `set_path`,
  `edit_step`, `edit_stage`, `record_progress`; `remember` / `recall` for ideas (voice through
  `/ideas/transcribe` and `/ideas/clean`); `connect_social`, `get_post_draft`, `add_post`,
  `list_auto_posts`, `edit_auto_post`; `list_agents` / `delete_agent`; `get_settings` /
  `set_settings`; `get_review`.
- **Every answer is the envelope**: `result` (done, done_with_changes, needs_changes,
  refused) and `speak`. The app must show `needs_changes` requests (the gate can refuse a
  vague stop summary: the session keeps running until a stop passes) and `refused` reasons.
- **Gone, with no v4 replacement yet**: attention split and weights, levers and project
  keyword lists, commitments and capacity (replaced by `describe_week` / `describe_day`),
  desktop stand-up reminders, live activities (`/devices/live-activity`), push devices,
  account export (still on the old service), gifts. Account delete: v4 has its own
  `POST /account/delete` (2026-12-07), which removes both trees (`v4/main/users/{uid}` and the
  old `users/{uid}`), the person's rows in v4's `pending` and `gate_log`, the old top-level
  rows, the OAuth sign-ins and the Firebase Auth user. The old service's delete still removes
  only `users/{uid}`: until cutover, a delete from the v2 app leaves the v4 tree (fix it there
  or retire the v2 app's delete at cutover).
- **Numbers on the device**: v4's days toward the aim and verdict labels come from the
  server (`get_brief`, `get_review`); the app's own formulas for streak, attention and pace
  no longer match v4 and should read v4's answers instead.
- The Chrome and VS Code extensions need the same tool changes (`start_work`, `stop_work`,
  `get_brief`).
