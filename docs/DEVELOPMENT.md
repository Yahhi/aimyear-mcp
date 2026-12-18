# Working on the AimYear MCP server

You don't need this to use AimYear: see the [README](../README.md).

## Protocol details

Stateless Streamable HTTP, POST only. Sign-in is OAuth 2.1 with PKCE and dynamic client
registration. The sign-in page uses the same Firebase project as the AimYear app, so the app
and every connected AI share one account and one history. Guest (anonymous) accounts cannot
be connected. Every tool acts as one signed-in person; see [ACCESS.md](ACCESS.md).

Without a token, the server describes itself (`initialize`, `tools/list`, `prompts/list`,
`ping`, the /aim skill, and on 2026-07-28 `server/discover`, `skills/list`, `skills/get`);
everything else answers `401` with a `WWW-Authenticate` header pointing at
`/.well-known/oauth-protected-resource/mcp`.

### Two protocol eras on one endpoint (0.16)

`POST /mcp` serves both. A request that carries the 2026-07-28 envelope
(`params._meta["io.modelcontextprotocol/protocolVersion"]` and the `MCP-Protocol-Version`
header) goes to `@modelcontextprotocol/server` 2.x (`src/modern.ts`: `createMcpHandler` with
`legacy: 'reject'`, JSON answers only). Everything else, starting with `initialize`, goes to the
`@modelcontextprotocol/sdk` 1.x wiring exactly as before. The branch is v2's own
`isLegacyRequest`, after the Origin check and the sign-in gate, which are the same for both.
`buildServer` registers the same tools, prompts and resource on either SDK's `McpServer`.

On 2026-07-28 the server also publishes the /aim skill through the Skills extension (SEP-2640):
`skill://aim/SKILL.md`, built from the same `SKILL` string as the `aim` prompt and the
`aimyear://skill/aim` resource; the SDK computes the digest and size from those bytes. 2025
clients do not see it (the extension needs 2026-07-28). The decision is `docs/skills.md` in the
AimYear project. `listChanged` is false on 2026-07-28 so clients don't hold a
`subscriptions/listen` stream open. The call log adds `app` (from the envelope) and `proto` to
2026-07-28 rows.

Check it locally (no credentials needed for these):

```bash
curl -s localhost:8787/mcp -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2026-07-28' -H 'Mcp-Method: skills/list' \
  -d '{"jsonrpc":"2.0","id":1,"method":"skills/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1"},"io.modelcontextprotocol/clientCapabilities":{}}}}'
```

The MCP Inspector CLI (2.16) connects with `initialize` only, so its `--method skills/list
--verify` reports `skills_unsupported` here; a v2 `Client` with `versionNegotiation: { mode:
'auto' }` and `SkillsClient` from `@modelcontextprotocol/client/ext/skills` verifies the skill.

### Retry-safe writes for apps (0.7)

The server is the source of truth, and a phone may deliver a request long after the tap, or
twice. So `stop_session`, `start_session`, `add_session`, `add_note`, `add_steps` and
`delete_session` take an optional `op_id`: an id the app mints before its first attempt and
reuses on every retry. The write is applied once; a retry gets the first answer back and
writes nothing. Applied ops live in `users/{uid}/ops/{op_id}` (`tool`, `sessionId`, `result`,
`at`, `expiresAt`) and are written in the same Firestore transaction as the change they
record. Give the `ops` collection a TTL policy on `expiresAt` (30 days) in the Firestore console.

`stop_session` takes `end_at` and `start_session` takes `start_at` (ISO 8601) so a stop queued
offline at 14:05 and delivered at 16:40 records 14:05. `start_session` also takes the app's
own `session_id` (create-if-absent). A request with `op_id`, `end_at` or `start_at` must name
its `session_id`: the server never guesses which session a replay means. Without them, an
agent's `stop_session` / `delete_session` acts only on its own connection's single running
session, and otherwise lists the running sessions with ids.

Two devices can stop one session; the result is the same whatever order the stops arrive in:
the earliest end wins (once anyone stopped it, it was not running), `done` wins over any
other outcome, the first summary stays and a different later one goes to the notes. Every
stop is kept in the session's `stops[]`, and the answer says `applied: ended | shortened |
recorded`.

### HTTP routes for the apps (0.9)

All take the same Bearer as `/mcp` (the app sends its Firebase ID token); JSON in and out.

| Route | What it does |
|---|---|
| `POST /desktop/reminders` | A desktop app (macOS, Windows) polls this about once a minute. Answer: `{ reminders: [{ id, kind, title, body, block_id, due_at, actions }], poll_after_seconds }`. Each reminder comes once. `kind` is `standup`, `block_end` or `break_end`; a stand-up has `actions: ["break", "snooze"]`. The server keeps the stand-up cadence whether or not a desktop app polls, and a forgotten timer still closes itself. |
| `POST /desktop/reminders/action` | `{ action: "break", minutes? }` stops the timer and every running session (there is no paused state) and queues the "break over" reminder after `minutes` (default the break length); the answer lists the stopped sessions as `paused` so the app can offer to resume. `{ action: "snooze", minutes? }` asks again in `minutes` (default 10); the timer keeps running. |
| `POST /devices/live-activity` | Pro. The iPhone's Live Activity tokens: `{ token, start_token?, activity_token?, ended? }`. `token` is the device's FCM token (registered with `add_device`, else 404); `start_token` is ActivityKit's push-to-start token, `activity_token` the push token of the activity it shows now (hex; `null` clears either). A new `activity_token` gets the current state at once. `ended: true` with an `activity_token` says that activity is gone; swiped away while the timer runs, it is not started again until the timer stops. |
| `GET /account/agents` | `{ agents: [{ client_id, name, connected_at, last_active_at, current }], speak }`. |
| `DELETE /account/agents/:clientId` | Disconnects one agent (deletes its sign-in for this account). 404 when no such agent is connected. |
| `GET /account/export` | Everything the server keeps about the person, as one JSON download: `{ format: "aimyear-export", version, exported_at, uid, account, data: { "aim/goal": …, "sessions/<id>": … }, server_rows, agents }`. Saved WIP and Bluesky logins are left out. |
| `POST /account/delete` | `{ confirm: true }`, and only with the app's Firebase sign-in (an agent's or a static token is refused with 403). Deletes `users/{uid}` with everything under it, the person's reminders, OAuth tokens and codes, the OAuth clients only they used, and the Firebase Auth user. It does not cancel a store subscription, and says so. |
| `POST /revenuecat/webhook` | RevenueCat's webhook. The `Authorization` header must equal `REVENUECAT_WEBHOOK_AUTH`. |
| `GET /pro/checkout?t=…` | No sign-in: the token is `<uid>.<expiry>.<HMAC>`, made by `get_pro_link` and valid for an hour. Shows the Pro checkout (Paddle.js, overlay) for that uid only; an expired or changed link, an account that already has Pro, or no web checkout set up get a plain page. See "Pro on the web" below. |
| `GET /email/unsubscribe?t=…` | No sign-in: the token is the uid with an HMAC. Shows a page with one button; opening the link changes nothing. |
| `POST /email/unsubscribe?t=…` | One-click unsubscribe (RFC 8058, body `List-Unsubscribe=One-Click`) and the page's button: turns `weekly_review_email` off. |

## Pro on the web (Paddle, through RevenueCat)

Someone who uses AimYear only through an agent buys Pro on the web (docs/pricing.md in the
AimYear project, "Where Pro is bought"). The purchase is kept by RevenueCat, like the app's:

1. `get_pro_link` (or a Pro refusal over MCP, as `pro_link`) gives the agent
   `https://<base>/pro/checkout?t=<uid>.<expiry>.<HMAC>`, valid for an hour.
2. The page loads Paddle.js and opens the overlay checkout for the yearly (preselected) or
   monthly price, with `customData: { <PADDLE_APP_USER_ID_FIELD>: <uid> }` and the account's
   email prefilled. Prices on the page come from Paddle (`PricePreview`), never from the server.
3. Paddle sends `transaction.completed` to `POST /paddle/webhook` (src/paddle.ts). The server
   checks Paddle's signature, keeps only a transaction with an AimYear Pro price and a uid in
   the custom data, and posts `{app_user_id: uid, fetch_token: txn_…}` to RevenueCat's
   `POST /v1/receipts` (`X-Platform: paddle`, the Paddle app's public key). Anything else gets
   200 and is ignored. From then on RevenueCat keeps the purchase current from Paddle's own
   notifications (renewals, cancellations, refunds), and `src/pro.ts` sees it through the REST
   check and `POST /revenuecat/webhook` (`store: PADDLE`) like a store purchase.

Why the server posts the purchase: one Paddle account sells AimYear Pro, Ready for Agents and
the worklore kit. With RevenueCat's "Automatic" tracking, every Paddle sale became a RevenueCat
purchase, and RevenueCat answered 500 to other products' `transaction.completed`, so Paddle
retried them and marked them failed (seen 2026-11-21). With "Manual" tracking RevenueCat
answers 200 to those and creates purchases only from `/v1/receipts`.

Only `/pro/checkout` sends a Content-Security-Policy that allows Paddle: `script-src` with
the response's nonce and `https://cdn.paddle.com`, `frame-src` the environment's
`sandbox-buy.paddle.com` or `buy.paddle.com`, `connect-src https://*.paddle.com`.

Never set `PADDLE_ENV=sandbox` on the production service: sandbox purchases are real
RevenueCat purchases in the sandbox environment and give Pro for a test card.

Sandbox setup (sandbox-vendors.paddle.com, and the RevenueCat project the server's
`REVENUECAT_SECRET_KEY` belongs to):

- Paddle → Catalog → Products: one product "AimYear Pro" (tax category: Standard digital
  goods), with two prices: $49.99 USD recurring every 1 year and $7.99 USD recurring
  every 1 month, no trial. Their `pri_…` ids go to `PADDLE_PRICE_YEARLY` and `PADDLE_PRICE_MONTHLY`.
- Paddle → Checkout → Checkout settings: a default payment link (sandbox accepts any URL, e.g.
  the server's base URL). Sandbox approves checkout domains by itself.
- Paddle → Developer tools → Authentication: a client-side token (`test_…`) for
  `PADDLE_CLIENT_TOKEN`, and an API key for RevenueCat with the permissions RevenueCat's
  Paddle guide lists (Customer portal sessions write; Transactions, Client-side tokens and
  Notification settings read and write; Subscriptions, Products, Prices, Customers and
  Notifications read). Paddle advises against keys that never expire: the live key (2026-11-21)
  expires after 90 days, so it is rotated by hand: a new key in Paddle, pasted into the RevenueCat
  config, then the old one revoked. An expired key stops RevenueCat refreshing web subscriptions.
- RevenueCat → Web → Paddle: a new config with that API key (there is no sandbox switch: a
  sandbox key, `pdl_sdbx_apikey_…`, makes a sandbox config; live needs a second config with a
  live key). Purchase tracking: Method **Manual** (see above; "Automatic" with "Use a custom
  field" also works for AimYear alone, but answers 500 to the account's other products). In
  Automatic, never keep the default "Use autogenerated user IDs": it files every web purchase
  under a new anonymous customer, and replaying Paddle's notifications later does not move it
  (seen 2026-11-21). The config's **Public API Key** (`pdl_…`) goes to
  `REVENUECAT_PADDLE_PUBLIC_KEY`. Connecting adds RevenueCat's own destination to Paddle →
  Developer tools → Notifications; leave it, RevenueCat refreshes posted purchases from it.
- Paddle → Developer tools → Notifications → New destination: URL
  `https://<base>/paddle/webhook`, type webhook, event `transaction.completed` only. Its secret
  key goes to `PADDLE_WEBHOOK_SECRET`.
- RevenueCat → Product catalog → Products → Import from Paddle: both prices; attach them to the
  `AimYear Pro` entitlement (and to an offering if the app should list them).
- Test with card 4242 4242 4242 4242 and a real-looking email domain (RevenueCat ignores
  `.test`, `.invalid` and `.localhost`); Paddle's webhook simulator is ignored by RevenueCat.
  Tested 2026-11-21 in sandbox: a monthly purchase was not picked up by RevenueCat alone, got
  "AimYear Pro" once posted, and lost it the moment the subscription was cancelled in Paddle.

## Gifts: 3 months of Pro for someone else (Paddle, RevenueCat promotional)

Decided 2026-11-30 (docs/gifts.md in the AimYear project). `src/gift.ts`.

1. `GET /gift`: the order form (who it is for, their email or empty for "code to me", the day,
   a message, the buyer's name and email) and Paddle's overlay checkout for the one-time gift
   price `PADDLE_PRICE_GIFT`. The order travels in the transaction's custom data as flat
   `gift_*` keys next to `aimyear_gift: "1"`. Nothing is written before payment.
2. `transaction.completed` with the gift price at `POST /paddle/webhook` creates
   `gifts/{txn}` (create-if-absent: a replay changes nothing) with a code `AIM-XXXX-XXXX-XXXX`
   (30 letters and digits without 0/O/1/I/L/U, 12 random characters). The order is checked
   again and repaired rather than refused: someone who paid always gets a code. The gift price
   never reaches RevenueCat as a purchase; do not import it into RevenueCat.
3. `/tick` sends the emails through SES (`AIMYEAR_GIFT_FROM`, default
   `AimYear <gifts@aimyear.com>`, Reply-To support@aimyear.com): the buyer's at once (the code,
   and when the recipient gets it), the recipient's at 09:00 on the chosen day in the buyer's
   timezone. `buyerDueAt` and `deliverAt` are set to null once sent; a failed email stays due.
   A code redeemed or refunded before the day sends no recipient email.
4. `GET /gift/redeem?code=…` signs in with Firebase in the browser (the consent page's sign-in)
   and posts to `POST /gift/redeem` (Bearer). The server refuses an account that already has
   Pro (the code stays unused), claims the code in a transaction (a 2-minute lease, so a crash
   mid-grant frees it), grants RevenueCat's promotional entitlement
   (`GET /v1/subscribers/{uid}` first, which creates a customer RevenueCat has not seen, then
   `POST /v1/subscribers/{uid}/entitlements/{entitlement}/promotional`, `three_month`, with
   `REVENUECAT_SECRET_KEY`), then writes `users/{uid}/aim/pro` (`pro().sync`) so the app sees Pro
   and arms the weekly review. A failed grant frees the code. Errors carry `code`:
   `invalid_code`, `already_redeemed`, `refunded`, `busy` (409), `already_pro`.
5. `adjustment.created` / `adjustment.updated` with an approved full refund or a chargeback of
   a gift's transaction voids an unused code, or revokes the promotional Pro of a used one
   (`revoke_promotionals`).

Redeeming is on the web on purpose: App Review refuses apps that unlock features with their own
codes (guideline 3.1.1). The app only reads the Pro that is already on the account (3.1.3(b)).

Setup (live, 2026-11-30):
- Paddle → Catalog: product "AimYear Pro gift, 3 months" `pro_01m8prv1m9d3qs1t6s87grzf3c`
  (tax category saas, like AimYear Pro), one price $19.99, **one-time**, quantity 1:
  `pri_01m8prv1vktk79jq8hspgbsadw` in `PADDLE_PRICE_GIFT`. Do not import it into RevenueCat.
- Paddle → Notifications: our destination (`/paddle/webhook`) already has `transaction.completed`,
  `adjustment.created` and `adjustment.updated`.
- RevenueCat: the promotional grant was tested 2026-11-30 with the server's secret key on a
  throwaway customer (404 code 7259 without the GET first; 201 and `rc_promo_AimYear Pro_three_month`
  with it; revoke 200), then the customer was deleted.
- SES: `gifts@aimyear.com` sends from the verified aimyear.com domain; nothing new.
- A sandbox run needs a local server with sandbox values (`PADDLE_ENV=sandbox`), never the
  production service.
- Test with card 4242 4242 4242 4242: buy at `/gift`, see the buyer email on the next tick,
  redeem at `/gift/redeem` with a second account, check the app shows Pro, refund in Paddle and
  check Pro is gone.

## How it is built

| File | What it does |
|---|---|
| `src/http.ts` | The Express app: the MCP endpoint, the OAuth routes, the menu bar endpoints. |
| `src/access.ts` | One table: every MCP method, tool and route → public / auth / admin, with the reason. Every gate reads it. |
| `src/oauth.ts` | OAuth storage in Firestore (codes and tokens stored as SHA-256 hashes) and the sign-in/consent page. The protocol itself is the MCP SDK's `mcpAuthRouter`. |
| `src/calllog.ts` | One structured log line per MCP call: method, tool, ok, error code, latency, user, client. Never argument values. |
| `src/modern.ts` | Protocol revision 2026-07-28 next to the 2025 wiring: the SDK 2.x handler, the routing predicate, the skills catalog. |
| `src/tools.ts` | Tool registration, annotations (read-only / destructive / idempotent) and the server instructions. |
| `src/service.ts`, `src/domain/` | The rules: goal rubric, classification, attention, plans, sessions. |
| `src/social/` | Posting progress: the draft (`draft.ts`), the WIP and Bluesky clients (`clients.ts`), credential sealing (`crypto.ts`), connect / check / post / evening offer (`service.ts`). |
| `src/paddle.ts` | Paddle's `transaction.completed` to us: the signature check, picking out an AimYear Pro purchase, posting it to RevenueCat. |
| `src/giftcard.ts` | The gift postcard page: 10 pictures (`assets/gift-cards/`, served at `/gift/cards/`), each with the box its text goes in; the browser draws the card on a canvas (name, message, sender, the code and a QR code from `qrcode-generator`). Preview locally: `npx tsx scripts/card-preview.ts`. |
| `src/gift.ts` | Gifts: the order check, codes, the gift record (Firestore `gifts`), Paddle's gift events, the emails sent on `/tick`, redeeming through RevenueCat's promotional entitlement, the gift and redeem pages. |
| `src/checkout.ts` | Pro on the web: the env switch, the signed checkout link, the checkout page (Paddle.js) and its Content-Security-Policy. |
| `src/pro.ts` | The one Pro check point: `AIMYEAR_PRO_UIDS` (by hand) → RevenueCat REST (cached a minute) → the webhook-fed `users/{uid}/aim/pro`. The webhook handler too. |
| `src/account.ts` | Connected agents (list, disconnect), export and delete of the whole account. |
| `src/review/` | The weekly review email: the builder (`build.ts`: record → facts → subject, text, HTML), when it is due (`schedule.ts`), sending through SES once a week (`deliver.ts`, called by `/tick`), the signed unsubscribe link (`unsubscribe.ts`). `npx tsx scripts/weekly-review-preview.ts` renders two made-up weeks into `tmp/`. |
| `src/domain/insights.ts` | Week and month insights and comebacks, the same rules the app used on the device. |
| `src/surface.ts` | The surface fingerprint behind `surface.lock.json`. |
| `.githooks/pre-commit` | Regenerates `docs/ACCESS.md` from `src/access.ts` and stages it on every commit, so the committed table can't drift (`npm ci` points `core.hooksPath` at it through the `prepare` script; `test/access.test.ts` still fails on a stale file). |

Data lives in Firestore under `users/{uid}/aim/{goal,path,profile}`, `users/{uid}/days`,
`users/{uid}/sessions`, `users/{uid}/blocks`, `users/{uid}/ops` (applied `op_id`s, TTL on
`expiresAt`), `users/{uid}/social/{wip,bluesky}` (handle and the login sealed with AES-256-GCM),
`users/{uid}/posts/{date}_{network}` (the posts AimYear made: their ids tell them apart from the
user's own posts, and the doc is claimed before each post so a retry never posts twice),
`users/{uid}/aim/pro` (the RevenueCat status), `users/{uid}/weekly_reviews/{monday}` (each week's
review email, claimed before it is sent so a retried tick never sends twice); OAuth under `oauth_clients`, `oauth_requests`, `oauth_codes`, `oauth_tokens`;
reminders in `pending_notifications` (claimed by a transactional delete before each push) and,
for desktop apps, `desktop_reminders` (taken once by `POST /desktop/reminders`).

## Run locally

```bash
npm install && npm run build
# stdio, one person:
claude mcp add --scope user aimyear -e AIMYEAR_UID=<firebase uid> -- node $PWD/dist/index.js
# HTTP:
AIMYEAR_TOKENS="sometoken=<uid>" PORT=8787 node dist/index.js --http
```

Credentials: a Firebase admin service account at `~/.aimyear/service-account.json` (or
`AIMYEAR_SERVICE_ACCOUNT=<path>`; falls back to Application Default Credentials).

Env: `AIMYEAR_UID` (stdio), `AIMYEAR_TOKENS` (HTTP: static `token=uid` pairs for Claude Code
scripts, the menu bar app and the scheduler), `AIMYEAR_BASE_URL` (the public URL; the OAuth
issuer), `AIMYEAR_ALLOWED_ORIGINS` (extra browser origins), `AIMYEAR_WORKPLACE`, `AIMYEAR_TZ`,
`AIMYEAR_SOCIAL_KEY` (32 random bytes, base64, from Secret Manager: seals WIP and Bluesky logins;
without it connecting a network refuses), `AIMYEAR_PRO_UIDS` (comma-separated uids that always
have Pro), `REVENUECAT_SECRET_KEY` (a RevenueCat secret API key, for the REST check; a secret),
`REVENUECAT_ENTITLEMENT` (default `AimYear Pro`), `REVENUECAT_WEBHOOK_AUTH` (the Authorization
value set on the RevenueCat webhook; a secret; unset refuses every webhook call). Pro on the web
(all five, or there is no web checkout and nothing changes): `PADDLE_ENV` (`sandbox` or
`production`, no default), `PADDLE_CLIENT_TOKEN` (Paddle's client-side token, `test_…` in sandbox,
`live_…` in production; public by design), `PADDLE_PRICE_YEARLY` and `PADDLE_PRICE_MONTHLY`
(`pri_…`), `CHECKOUT_LINK_SECRET` (32+ characters, the HMAC key for the links; a secret), and
optionally `PADDLE_APP_USER_ID_FIELD` (default `app_user_id`). Gifts (with the web checkout set up, or `/gift` says "not sold yet"): `PADDLE_PRICE_GIFT` (`pri_…` of the one-time gift price) and optionally `AIMYEAR_GIFT_FROM`. Paddle's notifications to us
(both, or `POST /paddle/webhook` answers 404 and no web purchase reaches RevenueCat):
`PADDLE_WEBHOOK_SECRET` (the notification destination's secret key; a secret) and
`REVENUECAT_PADDLE_PUBLIC_KEY` (the RevenueCat Paddle app's public API key, `pdl_…`). The weekly
review email: `AWS_ROLE_ARN` (the role whose short-lived credentials the server gets for its
Google identity token; without it, the standard `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`),
`AWS_REGION` (default `us-east-1`) for Amazon SES; `AIMYEAR_REVIEW_FROM` (default `AimYear <review@aimyear.com>`);
`AIMYEAR_UNSUBSCRIBE_KEY` (optional, 32+ characters, the HMAC key for unsubscribe links; unset,
the key is derived from `AIMYEAR_SOCIAL_KEY`; with neither, no review is sent).

## Tests

```bash
npm test                  # access table guard, anonymous gate and batch smuggling, OAuth discovery,
                          # annotations, Origin, version negotiation, surface lock, domain rules
npm run test:conformance  # a client's path through the real HTTP entry point: initialize and
                          # tools/list without a token, then every tool with a throwaway user
                          # in the real Firestore; cleans up
CONFORMANCE_URL=https://mcp.aimyear.com/mcp npm run test:conformance   # read-only tools, live
npm run test:oauth        # register → consent → real Firebase ID token → code → token (PKCE) →
                          # tool call → refresh rotation, plus every refusal; cleans up
npx tsx test/smoke.ts     # the service end to end against Firestore
```

When you add a tool: give it an entry in `src/access.ts` (`npm test` fails without one), run
`npm run access-doc`, bump `src/version.ts`, run `npm run surface-lock`.

## Hosted (Cloud Run)

```bash
gcloud run deploy aimyear-mcp --source . --project aimyear-app --region europe-west1 \
  --service-account aimyear-mcp@aimyear-app.iam.gserviceaccount.com --quiet
```

Production is the `europe-west1` service (moved 2026-11-20, next to Firestore `eur3`; `mcp.aimyear.com`
and the `aimyear-tick` scheduler job point there). An older copy still runs in `us-central1` for
mac-timer's `/pull` poll on its run.app URL; never deploy releases there.

The service runs as its own Google service account `aimyear-mcp@aimyear-app.iam.gserviceaccount.com`
(2026-11-07; before, the shared Compute default account with Editor): Firestore
(`roles/datastore.user`), Firebase Auth (`roles/firebaseauth.admin`), FCM
(`roles/firebasecloudmessaging.admin`) and read access to its three secrets. A new secret needs
`roles/secretmanager.secretAccessor` for that account. The same account is federated to the
Claude API (Workload Identity Federation: issuer `https://accounts.google.com`, audience
`https://api.anthropic.com`, claims `sub` = `107369159217285539061` and `email`), set by
`ANTHROPIC_FEDERATION_RULE_ID`, `ANTHROPIC_ORGANIZATION_ID`, `ANTHROPIC_SERVICE_ACCOUNT_ID` and
optionally `ANTHROPIC_WORKSPACE_ID`; never an `ANTHROPIC_API_KEY`. Values (not secret): rule
`fdrl_0198djrEA7bomAzumR9kS1JZ` (`aimyear-mcp-prod`), organization `56f90d91-0756-4604-8e94-314f3195fd24`,
service account `svac_01VanbEzt25gH1b31N8oMmWS`, workspace `wrkspc_012JqUtDCHQ6CErwifVXb6RD` (Default).
Tested 2026-11-07 from a Cloud Run job as the account: exchange 200, token lifetime 600 s.

Env vars on the service: `AIMYEAR_TOKENS`, `AIMYEAR_TZ`, `AIMYEAR_PROJECT`,
`AIMYEAR_BASE_URL=https://mcp.aimyear.com`, `AIMYEAR_SOCIAL_KEY` (as a Secret Manager secret,
never a plain env value), `AIMYEAR_PRO_UIDS`, and for Pro `REVENUECAT_SECRET_KEY` and
`REVENUECAT_WEBHOOK_AUTH` (Secret Manager secrets) and optionally `REVENUECAT_ENTITLEMENT`.
For the weekly review email: `AWS_ROLE_ARN=arn:aws:iam::539247463479:role/aimyear-mcp-ses` and
`AWS_REGION=us-east-1`, no AWS key. The role trusts only Google identity tokens of the
`aimyear-mcp` service account (`accounts.google.com` with `aud` and `sub` its unique id and
`oaud` `https://aimyear.com/aws-ses`) and may only send from the `aimyear.com` SES identity
(Easy DKIM on, DMARC `p=none`).
The RevenueCat webhook URL is `https://mcp.aimyear.com/revenuecat/webhook`. `mcp.aimyear.com` is a Cloud Run domain mapping
(CNAME to `ghs.googlehosted.com` in Route 53) and is in Firebase Auth's authorized domains.
Health: `/health`. The legacy URL `https://<service>/c/<token>/mcp` still works.

**problems.dev** (2026-11-24, `src/problems.ts`; the facts are in the AimYear project's
`docs/server-error-reports.md`): each tool call (tool name, success or the call log's error
class, never text) and each `send_feedback` item goes into the Firestore collection
`problems_outbox` before the answer leaves (capped at 500 ms), and `/tick` sends the outbox to
problems.dev every minute. The key is the Secret Manager secret `PROBLEMS_PUBLIC_KEY`
(`--update-secrets PROBLEMS_PUBLIC_KEY=PROBLEMS_PUBLIC_KEY:latest`, accessor granted to the
service account); without it nothing is queued or sent. `PROBLEMS_REPORTING=off` turns it off.
The drain logs `evt: problems_drain` with the HTTP statuses.

Call analytics: `scripts/mcp-calls.sh [1d]` prints calls per tool and the call sequences
per person and client.

## v4 (the redesigned backend, staging)

A separate service from the same image (`proposals/backend-redesign.md` in the AimYear
project): `src/v4/`, entry `dist/v4/index.js` (`npm run dev:v4`, `npm run start:v4`), its own
tool surface and its own Firestore root `v4/main/users/{uid}/...` (`AIMYEAR_V4_ROOT`). It
never reads or writes the old layout. The rules every write is checked against are in
`rules/aimyear-rules.md`; the gate's levels are code, JEV (TypeSafe, `TYPESAFE_API_KEY` from
the secret `typesafe-api-key`, `TYPESAFE_MODEL` default `jev-latest`), Claude Haiku and Claude
Opus through the same federation as WIP matching. Every gate decision and reasoned answer is
logged to `v4/main/gate_log` and as `evt: gate_decision` lines. The /aim skill for these tools
is `skills/aim-v4/SKILL.md`, served as the `aim` prompt and `aimyear://skill/aim`.

Deploy to staging (Cloud Run service `aimyear-mcp-v4`, europe-west1): `scripts/deploy-v4-staging.sh`.
`AIMYEAR_TOKENS` comes from the Secret Manager secret `aimyear-v4-tokens` (value
`token=uid,…`), never a plain env value; the script's header has the one-time commands to
create it. `V4_POSTING=1` adds `AIMYEAR_SOCIAL_KEY` (posting), `V4_EMAIL=1` the SES role (the
weekly email). Its `/tick/<token>` needs its own scheduler job (every minute): it drains the
problems.dev outbox and the v4 queue `v4/main/pending` (automatic WIP todos, weekly emails).
The cutover plan is `docs/v4-cutover.md`; the migration of one person's old data is
`scripts/v4-migrate.ts` (dry run by default).
Tests: `test/v4-*.test.ts` (fakes for the store, JEV, Claude, the networks, SES and speech; no network).

Connecting WIP and Bluesky (0.28.0, after OpenAI's plugin review of 2026-12-17, rule 4.2b): no MCP
tool takes a login. The person connects on a web page of this service, `GET /social?t=<signed
one-hour link>` (src/v4/social-web.ts), opened from the app's Account screen (`POST /social/link`)
or from `connect_url` in a posting answer when nothing is connected. WIP goes through WIP's OAuth
when `WIP_OAUTH_CLIENT_ID` and `WIP_OAUTH_CLIENT_SECRET` are set (redirect URI
`https://api.aimyear.com/social/wip/callback`, scopes `public write`; an expired token is refreshed
when the account is opened), else the page takes the WIP API key; Bluesky takes the handle and an
app password on the page. Links are signed with `SOCIAL_LINK_SECRET` (secret `social-link-secret`).
ChatGPT clients (user agent `openai-mcp`, or an OAuth client registered as ChatGPT) get no
`get_pro_link` and instructions without it (rule 5.1), as on the current service.
`/.well-known/openai-apps-challenge` serves `OPENAI_APPS_CHALLENGE`.

Manual sharing (0.28.1, her call 2026-12-18): `get_post_draft` returns `share_links`, compose windows on
Bluesky, X and Threads with the day's text filled in, so a person posts by hand with no connection.
WIP OAuth stays off (registering a WIP OAuth app needs WIP Pro); the page takes the WIP API key.
