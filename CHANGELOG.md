# Changelog

What changed for agents and apps that use the server. Newest first.

0.27.0 (v4): a chat with AimYear in the app (her request, 2026-12-18).
- **`POST /chat`** `{ messages: [{role: person|aimyear, text}], about?, language? }` answers
  `{ result, speak, changed, tools }`. AimYear's own model (Claude Opus 5.5 at low effort through
  Workload Identity Federation; `V4_CHAT_MODEL`, `V4_CHAT_EFFORT`) answers with the same tools an
  agent has, run in-process as the person, so every write passes the gate. An allowlist: reads,
  the plan, the path, the record, the vault; no timer, no deleting, no aim, settings or posting.
  `about` is what the person long-pressed in the app ("Why?"). Pro or the free week (402
  `pro_required`), at most `V4_CHAT_DAILY` messages a day (default 40; 429 `daily_limit`).
  Each answer logs its model, rounds, tools and cost, never the words. docs/app-chat.md.

0.26.0 (v4): steps you check off the day you do them; the morning push replaces yesterday's (her notes, 2026-12-15 and 16).
- **A step is checked off the day it is done** (rule step.concrete, rules 2026-12-16.1): one
  action on one day that waits on nobody. "Pitch 6 writers; count replies" or "a reel a day this
  week" are judged not concrete; counting replies is its own later step with its day. The /aim
  skill says so where it writes steps.
- **The morning push and the Sunday verdict replace the one still on the phone** (APNs collapse
  id and Android tag `aimyear-morning`, `aimyear-week`), instead of piling up day after day.
- **The web onboarding at app.aimyear.com** is let in from the browser (CORS); its calls are
  logged as client `AimYear-web`.

0.25.0 (v4): the pace line can start later, when the number only moves after a launch (her decision, 2026-12-14).
- **`set_aim` takes `moves_from`** (YYYY-MM-DD): the day the aim's number is expected to start
  moving. Before it the verdict does not say "behind" for the number; from it the line runs from
  the baseline on that day to the target at the deadline (rule verdict.behind, rules
  2026-12-14.1). It can be sent alone to change only this; null clears it. The /aim skill asks
  for it once when the number depends on a launch.

0.24.0 (v4): the morning push only on a working day, and never for a step already done (her report, 2026-12-12).
- **No morning push on a day off.** `describe_week` takes `days_off` (["sat", "sun"]); a day marked
  `none` with `describe_day` counts too. `get_brief` says "Today is a day off." and `shape.day_off`.
  `describe_week` keeps any part left out (blocks or days_off), so days off can be set alone.
- **No morning push for a finished step.** When today's main step is ticked, there is no morning
  push; a step whose plan item is ticked today is skipped. Before, a Saturday 08:00 push named
  the step she had ticked done at 00:58.

0.23.0 (v4): the vault saves everything; linking to a stage is a separate choice (her request, 2026-12-11).
- **`remember` never refuses an item for being off the aim.** It is saved, kept for later, never
  linked to a stage and never brought up in `get_brief` (rule vault.on_topic, rules 2026-12-11.1).
  Before, "add an idea with an image in the desktop app" was refused as app design.
- **AimYear links an item to a stage only when a stage clearly needs it** (rule vault.placement);
  otherwise it is kept for later, with a line on why. `recall` no longer re-places items AimYear
  already decided on, only items never considered or whose stage closed.
- **`speak` starts with "Saved"**: "Saved an idea: ... Linked to the current stage ..." or "...
  Not linked to a stage: kept for later." `edit_memory` with null stage and track says "Unlinked:
  saved for later." (it said "Placed.") and AimYear does not link that item again.

0.22.0 (v4): a move that says the aim's number moved offers the new total (her report, 2026-12-10).
- **`add_entry` and `stop_work` check whether the work moved the aim's number** ("Joey paid 97 USD"
  for a money aim). One Haiku call, only for a counted aim and words with a number in them. When it
  did, the reply has `progress_suggestion: { target: "aim", value, date, note }` (the new total; a
  per-month metric starts again in a new month) and `speak` says so. Nothing is counted until the
  person agrees: `record_progress` with that value. Before, her move about money received was
  recorded and the aim stayed at 0.

0.21.0 (v4): a path change is judged only where it changes; suggested ideas (her asks, 2026-12-10).
- **`set_path` (and `POST /path/apply`) judges only what the write adds or changes.** The reviewer
  sees the new or changed stages and steps marked `"changed": true` and reads the rest as context.
  A request about an untouched stage or step (an old past due date, an old broad step) is dropped,
  and when nothing else is asked the write is saved. Before, adding one step was refused for old
  parts of the path.
- **`POST /ideas/suggest { language?, reason? }`** answers `{ result, speak, ideas: [{ text, why }] }`:
  up to 3 whole ideas for the aim (an action, with whom or where, and what it should bring; never a
  question or the start of a sentence), new against the path and the ideas already kept. Nothing is
  saved; keep one with `remember`. Pro or the free week (402 `pro_required`); no model: no ideas.

0.20.1 (v4): finished work ticks its routines; spoken words are cleaned up properly (her asks, 2026-12-10).
- **`add_entry` and `stop_work` tick the day's open routines the work did** (rule routine.from_entry,
  one Haiku call only when the day has an open routine). The reply's `speak` says which were
  ticked, and `routines_ticked` lists their ids. `edit_plan_item` with `what` does not match again.
- **`POST /ideas/clean` fixes broken sentences too**, not only misheard names: grammar, word
  order and punctuation, keeping every fact and the person's language. It takes `about` (the work
  or step the words are about) and sees the routines' titles.
- Rules 2026-12-10.1.

0.20.0 (v4): change the path in plain words (the app's Path screen, decided 2026-12-09).
- **New app route `POST /path/propose`** `{ messages, stage?, step?, language? }`: AimYear
  turns the person's words into concrete changes (`op`: add_step, move_step, rename_step,
  stop_step, done_step, add_stage, edit_stage, move_stage, stop_stage, each with `words`) or
  asks a `question`. One reasoned call (Haiku; Opus once when Haiku's answer is unusable);
  changes that don't fit the current path are dropped. Nothing is saved. Pro or the free week
  (402 `pro_required`).
- **New app route `POST /path/apply`** `{ changes }`: checks them again (400 when the path
  changed), then writes them through `set_path` (one call for the structure), `edit_step` and
  `edit_stage`, so the gate reviews every write. Answers the envelope with `applied` and
  `path` (the `get_path` answer). Free. The MCP tools are unchanged.

0.19.0 (v4): pause work (rule timer.pause, her ask 2026-12-09).
- **New tool `pause_work`** stops a session's clock and keeps the work open, unfinished.
  `get_brief` lists it under `paused` (with `minutes_so_far`) and says so in `speak`.
- **`start_work` continues paused work** with its `session_id`, or with the same words; `what`
  is optional when `session_id` is given.
- **`stop_work` finishes running or paused work.** The entry starts when the work first
  started and has only the minutes the clock ran. With nothing running and one paused
  piece of work, `stop_work` without `session_id` finishes it.
- A paused session is not running: no Live Activity, no Android timer, no stand-up.
- Rules 2026-12-09.1 (adds timer.pause).

0.18.3 (v4): the verdict only when asked (docs/app-data.md, decided 2026-12-09).
- **`get_brief`'s `speak` no longer says the verdict** (on track, behind, not working) or its
  words: it says what to push first and why ("Push first: "X". It is the hard part."). The
  `verdict` and `push_first` fields are unchanged. The server instructions, the get_brief
  description and the aim skill say: the verdict only when the person asks how they are doing.
- The rules file says which situations each rule is for (`when:`), and rules/by-situation.md
  shows what each situation would receive (`npm run rules-doc`). The gate still sends the
  whole file. Rules 2026-12-08.3.

0.18.2 (v4): an entry can serve a later stage's step (docs/path-tracks.md, decided 2026-12-08).
- **The reviewer sees every open step of the path**, not only the current stages' ones. Steps of
  later stages carry `later_stage: true` (and "a later stage: <title>" in the step choice), and an
  entry is linked to the step it serves, a later one included. Work prepared for a later stage
  is toward the aim (rule entry.toward_aim). `edit_entry` accepts such a step id too.
- Push first and the day's main step still come from the current stages only. Rules 2026-12-08.2.

0.18.1 (v4): the free week runs from the aim, whoever set it, and the day-7 verdict is not
lost (docs/app-first-run.md, decided 2026-12-08).
- **Any `set_aim` starts the free week**, the person's own agent's (OAuth or token) as well as
  the app's. It is still stored once and never restarted by a changed or replaced aim.
- **An aim saved before 0.18.0 counts from its own first date** (`set_at`). If that was more
  than 7 days ago, `access` is `"free"` and `free_week.ended` is true straight away; within 7
  days, the rest of the week has Pro. Reading it writes nothing; the next `set_aim` stores that
  same date.
- **The day-7 verdict is given late**: after the week, without Pro, `get_review {period:
  "first_week"}` still answers with `verdict` and `late_verdict: true`. The verdict already
  made (on day 7) is given again; if none was made, one is made now, once per account
  (`late_verdict_at` on the account), and the same one is given again afterwards, never a
  new one. Other verdicts stay Pro.

Gift refunds during a redeem (no MCP change, the version stays 0.18.0): a refund that lands
while the same code is being redeemed now wins. The code stays refunded and the Pro just
granted is taken back; `POST /gift/redeem` answers `refunded` (or `busy`, when a newer claim
took the code after the 2-minute lease).

0.18.0 (v4): the free first week, the onboarding's "before", the day-7 review, and the same
answer for the same entry (rules 2026-12-08.1).
- **The free first week** (docs/pricing.md, 2026-12-08): the first aim saved with the app's
  Firebase sign-in starts 7 days with everything Pro has (reasoned answers, `POST /devices`,
  pushes and timer reminders, posting), for the app and the person's agents alike; then the
  answers are exactly as without Pro. Stored once on the account; a changed aim never restarts
  it. `get_brief` and `get_settings` carry `access` (`pro`, `free_week` or `free`) and
  `free_week` (`started_at`, `ends_at`, `day` 1 to 7, `ended`, or null); `set_aim` that starts
  it carries `free_week`. Real Pro wins.
- **`set_settings` `onboarding`**: `reason`, `version`, `source`, `before`
  (`days_last_week`, `hard_last_done`, `open_ideas`, `free_hours_week`, `plans_dropped_year`,
  `control`) and later `control_after`, merged field by field, checked in code only (rule
  settings.onboarding), returned by `get_settings` under `settings.onboarding`.
- **`get_review` `period: "first_week"`**: the 7 days from day 1 next to the "before"
  (`first_week`: days toward the aim, hard entries, what came back, control before and after,
  the per-reason question), then the verdict (rule verdict.first_week: the difference or its
  absence, said plainly; a first week under the weekly target is `behind`).
- **The gate**: rule entry.concrete now says any one of who, what was made, how many or what
  came back is enough, and "nothing came back yet" is a valid outcome. Model decisions are
  remembered per account for a day (rules version, kind, normalized write, aim), so a retry of
  the same text gets the same answer. `scripts/gate-repeat.py` is the opt-in repeat test.

0.17.1 (v4): `get_review` takes `period: "all"`: the whole record behind the aim, from its
first entry toward the aim (also from before the aim was set) to the date. The facts list
those entries (`facts.record`, `before_aim` marked); the verdict (Pro) weighs what was tried
and what came back and may offer an idea to try instead in `push_first.idea` with any label.
A new aim with entries behind it gets the reason `past_record`, never "too early" (rule
verdict.record, rules 2026-12-07.2).

Gift postcard (no MCP change, the version stays 0.16.0): `GET /gift/card?code=…`, linked
from the buyer's email, shows the gift on one of 10 pictures (`/gift/cards/*.jpg`) with the
name, the message, the code and a QR code of the redeem link, to share in a chat, download or
print. For buyers who have no email for the person. Unknown code 404, refunded 410.

Gifts (no MCP change, the version stays 0.16.0): 3 months of AimYear Pro for someone else,
$19.99 paid once on the web. `GET /gift` sells it through Paddle; the buyer gets the code by
email, the recipient gets it on the chosen day; `GET /gift/redeem` and `POST /gift/redeem`
(Bearer, the app's Firebase sign-in works) turn on three months of promotional Pro in
RevenueCat for the signed-in account. Errors carry `code` (`invalid_code`,
`already_redeemed`, `refunded`, `busy`, `already_pro`). An app sees the gift as ordinary Pro.

0.16.0: MCP protocol revision 2026-07-28 next to 2025-06-18 and 2025-11-25, and the /aim
skill through Skills over MCP. A client that speaks 2026-07-28 (Claude Code 2.1.331+) gets
`server/discover` and the `io.modelcontextprotocol/skills` extension: `skills/list` and
`skills/get` give `skill://aim/SKILL.md` with its digest, so Claude Code shows `/aimyear:aim`.
`server/discover` and the skill methods answer without sign-in (they were refused with 401);
tools still need it. Clients that start with `initialize` get exactly what they got before.

0.15.0: `send_feedback`, and error reports to problems.dev. An agent can tell the AimYear
maintainers when a tool was missing, broken or confusing (`task`, `kind`, `impact`,
`description`, optional `tool_name`), at most once per task; the tool is ported from
`@problemsdev/sdk` 0.0.5 and its description says where the text goes. Each tool call is
reported as its name and success or a fixed error kind (never the text, arguments, results
or who called), through a Firestore outbox sent by the minute tick, so no call waits on
problems.dev. An unexpected error now carries one more line pointing to `send_feedback`.
Off without the key.

0.14.0: Pro on the web, for people who use AimYear only through their agent.
`get_pro_link` gives a checkout link (Paddle) for the signed-in account, valid for an hour;
a Pro refusal (`code: pro_required`) over MCP carries it as `pro_link`. The server passes the
paid transaction to RevenueCat for that account (`POST /paddle/webhook`), so it is the same
Pro as the app's; sales of other products on the same Paddle account are ignored. Without
the Paddle settings there is no link and the refusals are as before. The server's root
address now redirects to aimyear.com.

0.13.4: tool descriptions use the words users say (aim, gym, forgot the timer, what should
I work on), and every ID parameter names the tool that returns it.

0.13.3: only finished work posts to WIP; work stopped in the app waits for the agent's words.

0.13.2: one rule for every number: attention minutes everywhere, hard decided by the lever,
rounded once from exact sums.

0.13.1: a switch splits attention 70/30 from now; live tokens no longer overwrite each other;
SES through a role, no stored AWS key.

0.13.0 adds the weekly review email, posts about what was done, the running timer on the
iPhone and calendar events read by your own agent (docs/weekly-review.md, docs/public-posting.md,
docs/notifications.md and docs/calendar-sync.md in the AimYear project, 2026-11-07):
- **The weekly review email (Pro).** Every Sunday at 19:00 in the person's timezone, AimYear
  emails a review it writes from the record (no AI model): days toward the aim against the
  weekly target, weeks in a row, what moved (session summaries and moves), main steps done, the
  hard share, the path stage and its pace, and last week. With `tracking` `moves` or `quiet` it
  has no minutes or percentages. `set_settings` `weekly_review_email` (default on) turns it off
  and on; every email has a one-click unsubscribe link (`/email/unsubscribe`, RFC 8058).
- **The progress post is about what was done (Pro).** `get_post_draft` leads with the day's
  session summaries and moves toward the aim, in the user's words; the numbers follow if there
  is room. A day with nothing recorded toward the aim has no draft (`nothing_to_post: true`):
  the agent asks the user to record what they did first.
- **WIP todos per project (Pro).** `set_projects` and `set_levers` take `wip_hashtag`; the WIP
  draft (`wip_todos`, posted with `add_post`) is one todo per project worked on that day, with
  that project's #hashtag. `list_wip_projects` reads the user's WIP projects. When WIP is
  connected from the app, AimYear matches the hashtags once by name, then with one Claude call
  for what is left (Workload Identity Federation, no API key).
- **Work posts to WIP, automatic with undo (Pro, WIP connected).** `set_projects` takes
  `public` (default false, kept when a call leaves it out). A session on a public project that
  ends done with a real summary (60 characters or more, and more than the task title again),
  from `stop_session` or `stop_timer`, or a move on one (`add_move`), is queued as a WIP
  todo: the summary trimmed, with the project's #hashtag, no AI model; `wip_text` on
  `stop_session` and `add_move` gives the agent's own text. It posts 10 minutes after the work
  ended (never sooner than 10 minutes after it was queued), sent by `/tick`; a push to every
  device (`kind: auto_post`) carries Cancel and Edit (`POST /social/auto-posts/:id/cancel`,
  `POST /social/auto-posts/:id/edit` with `{ text }`, which posts at once; `GET
  /social/auto-posts` lists a day's). A shorter summary gets the evening offer's push with a
  Post button for that one todo instead. Work on the same project and task within 2 hours of
  a todo joins it: a queued one takes the new text and its post time moves to the new end + 10
  minutes (with a new push), a posted one posts nothing new. One session is in at most one
  todo. The evening WIP draft leaves out projects that already got their automatic todo, and
  the "already posted today" check never takes AimYear's own todos for the user's. Agents use
  `list_auto_posts`, `delete_auto_post` (cancel) and `edit_auto_post`.
  **Finished work only, the agent writes it** (2026-11-13): a session that ends partial,
  abandoned or with no outcome makes no todo; the evening draft shows unfinished work only on
  a day with nothing finished toward the aim, by its summary, never by the task title. Work
  stopped in the app (no agent present) makes a `waiting` todo: no push, nothing goes out.
  The agent's next answers (`get_now`, `start_session`, `stop_session`, `get_post_draft` and
  a few more) carry `post_waiting`, and `edit_auto_post` posts the text the agent wrote with
  the user. Waiting todos of a day are cancelled once the day's WIP post goes out; until then
  their work is in the evening draft.
- **The weekly review email's "what moved" says something.** A session summary too thin to
  mean anything to a reader (under 4 words or under 20 characters: "ready", "posted some
  replies") gives way to the session's task title; when both are thin, the longer one.
- **Reminders on every device (Pro).** Stand-up, stop and break-over reminders reach every
  device whichever device or agent started the timer: a push to the phones, and the desktop
  inbox for the macOS and Windows apps (the Mac is not pushed those too, or it would show each
  twice). The evening post offer is pushed to every device. Before, only the devices of the
  block's workplace got them.
- **The running timer as an iPhone Live Activity (Pro)** (`src/live.ts`). The server starts it
  by push-to-start (iOS 17.2+) and updates and ends it with the activity's push token, through
  FCM HTTP v1 (`apns.live_activity_token`), after `start_session`, `stop_session`, `stop_timer`,
  `delete_session`, `edit_session`, Break and a forgotten timer closing itself. The app reports
  its tokens with `POST /devices/live-activity`.
- **Your calendar, read by your own agent (Free)** (docs/calendar-sync.md). AimYear does not
  connect to Google. `add_session` and `set_commitments` entries take `calendar_event_id`, the
  event's id from the agent's own calendar connector: an event that was work toward the aim is
  logged with it, a recurring life event becomes one commitment with it, and the server refuses
  to log the same event twice (or two commitments for one event). The /aim skill says how.

0.12 adds moves and the weekly target:
- `add_move` records one action toward the aim with no duration ("fixed the signup button
  text"), classified like a session; past days are fine, and a move can tick a plan item.
- `set_settings` `tracking`: `time` (default), `moves` (no timer, no minutes stored) or
  `quiet` (the record is kept, but nothing AimYear says mentions minutes or percentages).
- `weekly_target` (1 to 7 days a week, default 4) replaces the daily streak as the number
  AimYear leads with: `get_now`, `summarize_day`, `summarize_week` and the progress post
  report the days toward the aim this week and how many weeks in a row met the target.

0.9.0 is what the AimYear v2 app needs:
- The app's own Firebase sign-in works as the Bearer on `/mcp` and every app route (verified
  with revocation checked; same uid as the OAuth flow). OAuth and static tokens work as before.
- Pro comes from RevenueCat (entitlement `AimYear Pro`, app user id = Firebase uid): the REST
  API with a one-minute cache, and a webhook that keeps `users/{uid}/aim/pro` current.
- Every session records who started or logged it (`agent`: `app`, `Claude Code`, `ChatGPT`, …),
  returned by `get_now`, `list_sessions`, `start_session` and `stop_session`.
- `list_agents` / `delete_agent` show and disconnect the agents connected to the account.
- `get_insights`: the week or month at a glance (minutes per day on the aim, other work and
  life; hard share; an hour × weekday heatmap; comebacks), the numbers the app used to compute.
- Desktop apps pull their reminders; stand-ups come with Break and Snooze (routes below).
- `add_device` takes `windows`. Stopping the last running session also stops the timer.

0.8.0 adds posting the day's progress in public, to WIP (wip.co) and Bluesky.
The draft is written
from the day's record: the aim and its progress, the main step done or not, minutes on the aim
and on hard work, routines, a comeback after missed days, and it ends with aimyear.com. AimYear
posts only when the user says Post. Before posting on a network it reads the user's own feed,
and skips a network where they already posted that day themselves. Each day goes to each
network once, however often a post is retried. The draft also comes as an evening push with a
Post action, at the end of the day's last focus window. Pro only.

0.4.2 adds the hard-first check: `set_plan` warns when nothing in the day is on a hard lever,
and `add_steps` / `set_levers` warn when a stage starts with preparation before the first
hard-lever step. The server instructions tell every agent the same rule.

0.4.0 adds routines: small steps that repeat on fixed weekdays ("talk with one person on
Reddit"). The server adds them to each matching day's plan, so every device and agent sees
the same checks; `get_now` lists the open ones and `summarize_week` counts them.

0.3.0 renamed most tools (0.2.x names stop working) and added the editing tools:
`edit_session`, `delete_session` for finished sessions, `edit_milestone`, `delete_step`,
`edit_plan_item`, `delete_plan_item`, `set_projects`, and `get_settings` / `set_settings`
with the timezone.
