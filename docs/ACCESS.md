# Who can call what

Generated from `src/access.ts` by `npm run access-doc`. Do not edit by hand.

Rule: what only describes the server is public; everything that reads or writes a person's
aim, plan, timer or history needs a sign-in. Anything not listed needs a sign-in.

## MCP methods

| Method | Access | Why |
|---|---|---|
| `initialize` | public | server name, version, capabilities and instructions; public in the README |
| `notifications/initialized` | public | handshake acknowledgement, carries no data |
| `ping` | public | liveness only |
| `tools/list` | public | tool names, descriptions and schemas; public in the README |
| `prompts/list` | public | prompt names and descriptions; public in the README |
| `prompts/get` | public | fixed prompt text, the same for everyone |
| `resources/list` | public | resource names; only the public /aim skill is listed |
| `resources/templates/list` | public | resource templates; none are private |
| `resources/read` | public | the /aim skill text (aimyear://skill/aim and skill://aim/SKILL.md), the same for everyone and public in the repo; no resource holds a person's data |
| `tools/call` | auth | every tool reads or writes one person's private aim, plan, timer or history |
| `server/discover` | public | 2026-07-28: supported versions, capabilities, server name and instructions, the same as initialize |
| `skills/list` | public | 2026-07-28 Skills extension: the /aim skill's name, description, file URI, size and SHA-256; the skill is public in the repo |
| `skills/get` | public | 2026-07-28 Skills extension: the same entry as skills/list for one skill URI; unknown URIs get -32602 |
| `resources/directory/read` | public | 2026-07-28 Skills extension (directoryRead): the file names in a skill folder (skill://aim holds only SKILL.md); no resource holds a person's data |
| `subscriptions/listen` | auth | 2026-07-28: a long-lived stream of list-change notifications; the server never changes its lists at run time, and an open stream costs an instance, so only signed-in clients |

## Tools

| Tool | Access | Why |
|---|---|---|
| `get_goal` | auth | reads the signed-in person's private data |
| `check_goal_draft` | auth | checks a draft against the rubric using the person's timezone |
| `set_goal` | auth | changes the signed-in person's data |
| `record_progress` | auth | changes the signed-in person's data |
| `set_levers` | auth | changes the signed-in person's data |
| `set_projects` | auth | changes the signed-in person's data |
| `get_path` | auth | reads the signed-in person's private data |
| `set_milestones` | auth | changes the signed-in person's data |
| `set_tracks` | auth | changes the signed-in person's data |
| `edit_milestone` | auth | changes the signed-in person's data |
| `add_steps` | auth | changes the signed-in person's data |
| `edit_step` | auth | changes the signed-in person's data |
| `delete_step` | auth | changes the signed-in person's data |
| `next_steps` | auth | reads the signed-in person's private data |
| `get_commitments` | auth | reads the signed-in person's private data |
| `set_commitments` | auth | changes the signed-in person's data |
| `get_capacity` | auth | reads the signed-in person's private data |
| `get_planning_context` | auth | reads the signed-in person's private data |
| `get_plan` | auth | reads the signed-in person's private data |
| `set_plan` | auth | changes the signed-in person's data |
| `get_routines` | auth | reads the signed-in person's private data |
| `set_routines` | auth | changes the signed-in person's data |
| `edit_plan_item` | auth | changes the signed-in person's data |
| `delete_plan_item` | auth | changes the signed-in person's data |
| `set_day_mode` | auth | changes the signed-in person's data |
| `get_now` | auth | reads the signed-in person's private data |
| `start_session` | auth | changes the signed-in person's data |
| `add_note` | auth | changes the signed-in person's data |
| `split_attention` | auth | changes the signed-in person's data |
| `stop_session` | auth | changes the signed-in person's data |
| `stop_timer` | auth | changes the signed-in person's data |
| `add_session` | auth | changes the signed-in person's data |
| `edit_session` | auth | changes the signed-in person's data |
| `delete_session` | auth | changes the signed-in person's data |
| `list_sessions` | auth | reads the signed-in person's private data |
| `find_gaps` | auth | reads the signed-in person's private data |
| `add_move` | auth | changes the signed-in person's data |
| `list_moves` | auth | reads the signed-in person's private data |
| `delete_move` | auth | changes the signed-in person's data |
| `summarize_day` | auth | reads the signed-in person's private data |
| `summarize_week` | auth | reads the signed-in person's private data |
| `find_leaks` | auth | reads the signed-in person's private data |
| `get_insights` | auth | reads the signed-in person's private data |
| `get_settings` | auth | reads the signed-in person's private data |
| `set_settings` | auth | changes the signed-in person's data |
| `add_device` | auth | changes the signed-in person's data |
| `list_devices` | auth | reads the signed-in person's private data |
| `delete_device` | auth | changes the signed-in person's data |
| `list_agents` | auth | reads which agents are connected to the person's account (never their tokens) |
| `delete_agent` | auth | disconnects one of the person's own agents |
| `add_social_account` | auth | stores the person's own WIP or Bluesky login, encrypted |
| `list_social_accounts` | auth | reads which networks the person connected (never the logins) |
| `delete_social_account` | auth | deletes the person's saved network login |
| `get_post_draft` | auth | drafts a post from the person's private record and reads their own feed |
| `add_post` | auth | posts on the person's own WIP or Bluesky account, at their explicit request |
| `list_wip_projects` | auth | reads the person's own WIP projects with their saved WIP login |
| `list_auto_posts` | auth | reads the person's automatic WIP todos (queued, posted, cancelled) |
| `edit_auto_post` | auth | changes the person's automatic WIP todo and posts it on their own WIP account, at their request |
| `delete_auto_post` | auth | cancels the person's automatic WIP todo before it posts |
| `get_pro_link` | auth | makes a short-lived checkout link for the signed-in person's own account; changes nothing |
| `send_feedback` | auth | sends the agent's note about the tools to the AimYear maintainers through problems.dev, masked for secrets and emails and not tied to the person; reads and changes none of their data |

## HTTP routes

| Route | Access | Why |
|---|---|---|
| `GET /health` | public | liveness and version |
| `GET /` | public | redirects to https://aimyear.com/ |
| `POST /mcp` | auth | MCP endpoint (Bearer: OAuth access token, static token or the app's Firebase ID token); methods marked public in METHODS answer without a token |
| `POST /c/:token/mcp` | auth | legacy connector URL with the token in the path |
| `GET /mcp` | public | 405: the server is stateless, POST only |
| `DELETE /mcp` | public | 405: the server is stateless, POST only |
| `GET /c/:token/mcp` | public | 405: the server is stateless, POST only |
| `DELETE /c/:token/mcp` | public | 405: the server is stateless, POST only |
| `GET /now/:token` | auth | the person's running timer, for the menu bar app |
| `POST /pull/:token` | auth | claims the person's desktop reminders |
| `POST /social/post` | auth | the Post action of the evening offer: posts the person's day at their explicit request (Bearer token) |
| `GET /social/auto-posts` | auth | the person's automatic WIP todos of a day, for the app (Bearer token) |
| `POST /social/auto-posts/:id/cancel` | auth | Cancel on the person's automatic WIP todo: it does not post (Bearer token) |
| `POST /social/auto-posts/:id/edit` | auth | Edit on the person's automatic WIP todo: their text, posted at once on their WIP (Bearer token, Pro) |
| `POST /tick/:token` | admin | scheduler: delivers due reminders, automatic WIP todos and gift emails for everyone |
| `POST /desktop/reminders` | auth | a desktop app takes the person's due reminders (Bearer token) |
| `POST /desktop/reminders/action` | auth | Break or Snooze on the person's stand-up reminder (Bearer token) |
| `POST /devices/live-activity` | auth | the person's iPhone reports its Live Activity tokens for the running timer (Bearer token, Pro) |
| `POST /account/open-day` | auth | completes the person's today before the app reads it: routines in the plan, Pro status mirrored (Bearer token) |
| `GET /account/agents` | auth | the agents connected to the person's account (Bearer token) |
| `DELETE /account/agents/:clientId` | auth | disconnects one of the person's agents (Bearer token) |
| `GET /account/export` | auth | everything the server keeps about the person, as JSON (Bearer token) |
| `POST /account/delete` | auth | deletes the person's account and data; the app's Firebase sign-in only, with {"confirm": true} |
| `GET /email/unsubscribe` | public | the weekly review email's unsubscribe link: a confirm page; the signed token (HMAC of the uid) is the proof, no sign-in |
| `POST /email/unsubscribe` | public | one-click unsubscribe (RFC 8058): turns off the weekly review email of the uid in the signed token, nothing else |
| `GET /pro/checkout` | public | the web checkout for Pro: the signed link (HMAC of the uid and an expiry an hour ahead) is the proof, no sign-in; it only buys for that uid and shows that account's email |
| `POST /paddle/webhook` | public | Paddle notifications (transaction.completed): Paddle's HMAC signature with PADDLE_WEBHOOK_SECRET is the proof; a paid AimYear Pro transaction is posted to RevenueCat, a paid gift becomes a gift record with a code, an approved full refund of a gift voids its code or revokes its promotional Pro; anything else is ignored |
| `GET /gift` | public | the gift page: the order form and Paddle's checkout for the one-time gift price; reads nothing, writes nothing (the order travels in Paddle's custom data) |
| `GET /gift/redeem` | public | the redeem page: shows the code from the link and signs in with Firebase in the browser; reads nothing, writes nothing |
| `GET /gift/card` | public | the gift postcard: the code in the link is the key (as on the redeem page); reads that one gift (names, message, code) and shows it on a picture the browser draws; writes nothing. Unknown code 404, refunded 410 |
| `GET /gift/cards/*` | public | the postcard pictures (static JPEGs from assets/gift-cards); no data |
| `POST /gift/redeem` | auth | redeems a gift code for the signed-in person: three months of promotional Pro in RevenueCat for that uid only, once per code (Bearer token) |
| `POST /revenuecat/webhook` | admin | RevenueCat subscription events; the Authorization header must equal REVENUECAT_WEBHOOK_AUTH |
| `GET /.well-known/oauth-authorization-server` | public | OAuth discovery (RFC 8414) |
| `GET /.well-known/oauth-protected-resource` | public | OAuth discovery (RFC 9728) |
| `GET /.well-known/oauth-protected-resource/mcp` | public | OAuth discovery for the /mcp resource |
| `GET /.well-known/openai-apps-challenge` | public | OpenAI plugin domain check: the token from the OpenAI dashboard (env OPENAI_APPS_CHALLENGE), 404 when unset |
| `POST /register` | public | dynamic client registration: a client registers itself before anyone signs in |
| `GET /authorize` | public | starts sign-in; the page signs the person in with Firebase |
| `POST /authorize` | public | same as GET /authorize, form-encoded |
| `POST /authorize/approve` | public | the person's Allow/Deny; requires a fresh Firebase ID token in the body |
| `POST /token` | public | code and refresh-token exchange; requires the code or refresh token itself |
| `POST /revoke` | public | token revocation; requires the token itself |
