---
version: 2026-12-16.1
jev_min_confidence: 0.85
min_session_minutes: 2
max_entry_minutes: 960
min_entry_chars: 8
max_entry_chars: 600
aim_horizon_days: 366
max_tracks: 3
max_stages_per_track: 6
max_steps_per_stage: 20
weekly_target_default: 4
weekly_target_min: 1
weekly_target_max: 7
not_working_weeks: 3
behind_margin: 0.1
---
# AimYear rules

The one place where AimYear's method and its data rules are written down. The server loads
this file at start. Every level of the gate reads it: the code checks cite rule ids from
here, JEV's questions are built from the `ask` rules below, Claude Haiku receives the rules
of the write's situation (see `when` below) and the strongest model receives the whole file.
When a rule changes, change it here; the skill and the docs follow this file.

A rule is a `###` heading with its id, a few `key: value` lines, a blank line and its text.
- `level`: where it is enforced first: `code`, `jev` (a yes/no or pick-one question), `model`.
- `adjustable`: what a working style may change: `no` (a core rule), `threshold` (how sure the
  gate must be), `emphasis` (tone and what is praised or pushed).
- `ask`, `yes`, `no`: a question JEV answers, and what each answer means.
- `when`: the situations the rule is for: `aim` (setting the aim), `path` (the path, its
  stages and steps), `progress`, `vault` (the aim vault), `plan` (the day plan), `routines`,
  `entry` (recording work and the timer), `shape` (the week's shape), `settings`, `verdict`
  (the review and what to push first), or `always`. Claude Haiku receives the rules of the
  write's situation in full and every other rule by its first line; the strongest model
  receives the whole file. rules/by-situation.md shows what each situation receives.

## The method

### method.one_aim
level: model
adjustable: no
when: aim

One big aim for the year, countable or checkable. Usually a number in a unit, a value today,
a target and a deadline within 12 months. When no honest number exists, a one-time result
that can be checked yes or no ("launch v2 in the stores", "move to Spain") with a deadline.
It can be in any of the five areas: health, relations, work, money, happiness. "Be
healthier", "save money" and "find someone" are wishes, not aims.

### method.big_aim
level: model
adjustable: no
when: aim, path

Keep the aim big; make every step achievable. Never shrink the aim to make it feel safe.
Order the path so each stage is possible now.

### method.preconditions
level: model
adjustable: emphasis
when: aim, path, vault, verdict

If the aim can't happen yet, work on what makes it possible. When the aim is paying
customers and there is no paywall, paying is the next stage, not today's work. Before it
come its preconditions, each with its own number: what people will get (the offer, the
product, the paywall), who they are and where they gather, and the channel that brings them
to the point of conversion. The same shape works outside money.

### method.hard_first
level: model
adjustable: emphasis
when: path, plan, routines, entry, verdict

A small step toward the aim first, then comfortable work. The hard part is the work people
put off: asking, selling, sending, publishing, applying, calling. Preparation (a CV, a
profile, research, polishing) counts as hard only when it blocks the hard step, and only as
much as it blocks. Each day starts with one step toward the aim that fits in one or two
focus blocks and ends with something checkable.

### method.honest_record
level: model
adjustable: no
when: entry, verdict

Honest record, told once. Record what really moved toward the aim, and whether it was the
hard thing. A move (no duration) and a tracked session are the same kind of fact; minutes
are a detail of a session, not its weight. Say the truth once, then move on: no nagging, no
cheerleading.

### method.weekly_target
level: code
adjustable: no
when: settings, verdict

A weekly target, not an unbroken streak. The person picks how many days a week they want to
move toward the aim (1 to 7, default 4). A missed day is ordinary; only the week counts.
Lead with "3 of 4 days this week", never with a broken streak.

### method.thematic
level: model
adjustable: no
when: always

AimYear remembers the aim and only the aim. It keeps what moves the aim: the aim, the path,
ideas for reaching it, the people and companies involved, decisions about the way, what was
tried and why it stopped. It does not keep the work itself: an app design decision, a code
note or a meeting agenda belongs in the person's project, not here.

### method.facts_over_hours
level: code
adjustable: no
when: entry, verdict

"Did she work toward the aim today / this week" counts entries, never minutes. Minutes
appear only where the person wants hours.

## The aim

### aim.fields
level: code
adjustable: no
when: aim

A count aim has a title, a metric (the one number and its unit), a value today (baseline), a
target that differs from it, and a deadline. A done aim (a one-time result checked yes or no)
has a title and a deadline, and no metric, baseline or target. Ask one missing thing at a
time.

### aim.horizon
level: code
adjustable: no
when: aim

The deadline is in the future and at most `aim_horizon_days` days away. A longer dream is
fine; store its 12-month slice.

### aim.countable
level: jev
adjustable: no
when: aim
ask: boolean
yes: The aim names something that can be counted (a number in a unit, read somewhere) or checked yes or no at the deadline: "15 paying customers", "run 10 km under 60 minutes", "launch v2 in the stores", "pass the B2 exam".
no: The aim is a wish or a feeling with nothing to count or check: "be healthier", "save money", "grow the business", "find someone", "be calmer".

A wish is turned into an aim together, by asking what number will be different, or what will
exist, at the deadline (rule method.one_aim).

## The path

### path.shape
level: code
adjustable: no
when: path

A path has up to `max_tracks` tracks, each a different way to the same aim, each saying how it
alone would reach the aim (`reach`). Each track has up to `max_stages_per_track` open stages,
ordered, with due dates in order and not after the aim's deadline. A stage is countable (a
metric and a target) or measured by its steps. A stage has up to `max_steps_per_stage` steps.

### path.nothing_ends_silently
level: code
adjustable: no
when: path

A step or a stage ends as done or as stopped, never by disappearing. Done needs a done note
(what came back); stopped needs a reason. Replacing the path cannot drop an open step or
stage: stop it first. Done and stopped ones stay as history.

### step.concrete
level: jev
adjustable: threshold
when: path, plan
ask: boolean
yes: The step is one concrete action that fits in a few focus blocks on one day and is checked off the day the person does it, because nothing in it waits on other people or on time: "email 10 people from the waitlist", "publish the pricing post on dev.to", "apply to 2 roles with the current CV". Counting replies or results is its own later step with its day: "22 Dec: follow up with the writers who did not reply".
no: The step is a topic, an area or an open-ended activity with no checkable end: "do marketing", "work on the app", "think about pricing", "improve the CV". Also no when the step bundles the action with waiting for what comes back, or spreads over several days, so it stays open after the work is done: "pitch 6 writers; count replies", "post a reel a day this week", "post the reel and count the views after 48 h".

### step.hard
level: jev
adjustable: emphasis
when: path, plan
ask: boolean
yes: Doing the step means the hard part: asking, selling, sending, publishing, applying, calling, showing work to strangers.
no: The step is preparation or building: research, a profile, a CV, polishing, coding, planning.

### stage.hard_first
level: model
adjustable: emphasis
when: path

The first open step of each stage is on the hard part (rule method.hard_first). Preparation
comes first only when it blocks the hard step, and only as much as it blocks: "apply to 2
roles with the current CV" before "rewrite the CV".

### step.done_note
level: code
adjustable: no
when: path, progress

A finished step or stage says what came back: who answered, how many, what number moved
("3 replied, 1 wants a call"), in the words of rule entry.concrete. Finishing a step records it
as a move toward the aim, unless an entry already records it.

### step.stop_reason
level: code
adjustable: no
when: path

A stopped step or stage says why ("nobody on the waitlist answered in 2 weeks"). AimYear then
proposes what replaces it, or asks for it (rule answer.free_line: the proposal is Pro).

### progress.value
level: code
adjustable: no
when: progress, verdict

A value of the aim's metric or of a countable stage, on a date that is not in the future, with
an optional note of what moved it ("Joey paid $100"). One value per date: a second one corrects
it. A countable stage that reaches its target is done. For a done aim, 1 marks it done.

## The aim vault

### vault.on_topic
level: jev
adjustable: no
when: vault
ask: boolean
yes: It is about the aim or the way to it: an idea for reaching the aim, a person who matters for it (a buyer, a partner, a lead, someone who helps), a decision about the aim or the path and why, or a note the person wants back when working toward the aim.
no: It is not about the aim: app design or code details, a project's docs, an unrelated to-do, shopping, private matters that do not touch the aim.

The vault keeps everything the person gives it: nothing they ask to keep is refused for being
off the aim. The answer decides only where it goes: an item about the aim may be placed on the
path (rule vault.placement); an item that is not about the aim is saved for later, never placed,
and never comes up in get_brief.

### vault.kind
level: jev
adjustable: no
when: vault

What a vault item is: an idea (something to try toward the aim), a person (someone who
matters for the aim, with what was said or agreed), a decision (what was decided about the aim
or the path, and why), or a note (anything else worth keeping for the aim). The caller may say
the kind; otherwise JEV picks it.

### vault.placement
level: model
adjustable: emphasis
when: vault, verdict

An item is linked to an open stage only when acting on it would clearly help that stage (not
necessarily the current one), with one line on when it comes back and why ("Comes up in
"First five": a referral offer can bring the first buyers"). When no open stage needs it yet,
it is not linked: it is saved for later. The caller's AI may place it
itself (free); AimYear's own placement is a reasoned answer (rule answer.free_line: Pro).
An item whose stage closed before it was used is placed again. Never call an idea bad.

### vault.idea_status
level: code
adjustable: no
when: vault, verdict

An idea waits (placed or not), is taken (it became a step of the path), is done (made real) or
is let go (kept as history, out of the way). An idea that fits the current stage comes up in
get_brief.

## The day plan and routines

### plan.one_main
level: code
adjustable: no
when: plan

A day's plan has exactly one main step toward the aim (once there is an aim): one action that
fits in one or two focus blocks and ends with something checkable, ideally the next step of a
current stage. The rest of the day is whatever the person likes, without guilt.

### plan.main_hard
level: jev
adjustable: emphasis
when: plan
ask: boolean
yes: The main step is on the hard part: asking, selling, sending, publishing, applying, calling, showing work to strangers.
no: The main step is preparation or building: research, a profile, a CV, polishing, coding, planning.

When the main step is not on the hard part, the answer says so once (rule method.hard_first);
the plan is still saved.

### routine.toward_aim
level: jev
adjustable: no
when: routines
ask: boolean
yes: Doing this routine moves the person toward their aim: it is outreach, practice or another repeated action that feeds the aim.
no: The routine is about other life: health, family, chores, or work that does not feed the aim.

A routine is a small step that repeats on fixed weekdays, or a count a week ("talk to 5 people
a week"), with an optional minimum for a bad day. Ticking it is not an entry; work toward the
aim is recorded as entries.

A routine that does not feed the aim (paid work for a client, a workout, family time) is still
saved, with its area: the answer is no, and the routine stays in the day's plan. Never refuse or
redirect a routine for not moving the aim; refuse only a routine that is not a repeated action.

When work is recorded (add_entry, stop_work), the routines of that day that are still open and
that the work did are ticked with it: "commented on two r/ClaudeCode posts" ticks the
r/ClaudeCode routine, full or its minimum. A routine the entry does not mention stays open;
the person can still tick or untick any routine by hand (edit_plan_item).

## The record

### entry.fact
level: model
adjustable: no
when: entry

An entry is one fact of work that already happened: a move, or a session with its minutes.
A plan or an intention ("will call Prisma tomorrow") is not an entry: it belongs in the
day's plan. A note, an idea or a decision with no work done is not an entry either: it
belongs in the aim vault (when it is about the aim) or in the person's own project.

### entry.not_future
level: code
adjustable: no
when: entry

An entry cannot happen in the future. A clock up to 2 minutes ahead of the server is taken
as now.

### entry.minutes
level: code
adjustable: no
when: entry

A move has no minutes. A session has whole minutes, at least `min_session_minutes` and at
most `max_entry_minutes`. A session under `min_session_minutes` is an accidental start and
is not recorded. With tracking set to `moves`, no minutes are stored at all.

### entry.length
level: code
adjustable: no
when: entry

An entry says something: at least `min_entry_chars` characters and at most
`max_entry_chars`.

### entry.duplicate
level: code
adjustable: no
when: entry

The same entry is recorded once. An entry with the same words (ignoring case and spaces),
the same local day and the same minutes as one already on record is a duplicate.

### entry.concrete
level: jev
adjustable: threshold
when: entry, path
ask: boolean
yes: The entry names at least ONE of these, and one is enough: who was contacted, what was made, how many, or what came back (a reply, a number, a result, or that nothing came back yet). Examples: "emailed 3 founders from the waitlist about a pilot; 1 replied", "published the pricing post on dev.to", "call with Prisma: they want a pilot price", "Built the booking page and a price list; what came back: nothing yet, nobody saw it".
no: The entry names none of the four: only an activity or a topic, with nothing that says who, what was made, how many or what came back. Examples: "worked on marketing", "did some outreach", "coding", "progress on the app".

An entry toward the aim says what changed. Any ONE of the four is enough: who was contacted,
what was made, how many, or what came back. An entry that names one is concrete; never ask it
for the others. "Built the booking page and a price list" names what was made, so it is
concrete. "Nothing came back yet" (or "nobody saw it yet") is a valid outcome, said honestly:
it is never a reason to ask again for what came back. "Worked on marketing" names none of the
four and is refused the way a vague step is. Work that is not toward the aim (paid work,
family, life) needs only a plain label ("paid job", "took the kids to the pool") and is not
asked to be concrete.

### entry.toward_aim
level: jev
adjustable: no
when: entry
ask: boolean
yes: The work moves the person's aim, as written in the aim and its path: it builds, sells, publishes, asks, learns or prepares something that the aim's number or result depends on.
no: The work is not toward the aim: paid work for someone else, another project with no path to the aim, family, health routines, errands, rest.

Toward the aim is judged against the aim and the path, never by words in the text. A project
with its own path to the aim is aim work, even when it is building rather than selling. Work
for any open step counts, also a step of a later stage (later_stage: true): people prepare
the next stage while the current one runs, for example recording launch videos while the app
is still in review. Such work is toward the aim, never "not toward the aim" for being early.
When there is no aim yet, nothing is toward the aim.

### entry.hard
level: jev
adjustable: emphasis
when: entry
ask: boolean
yes: The work is the hard part: something the person tends to put off because it exposes them to an answer. Asking, selling, sending, publishing, applying, calling, showing work to strangers, or preparation that directly blocked such a step.
no: Comfortable work: building, polishing, research, planning, organising, learning, or anything that is not toward the aim.

Hard is judged on what was done (rule method.hard_first). An entry that is not toward the
aim is never hard.

### entry.step
level: jev
adjustable: no
when: entry

Which step of the path an entry belongs to, when the path has steps. JEV picks one of the
open steps (the current stages' and the later stages', which are marked) or "none". Pick the
step the work serves, even when it is in a later stage. With no path yet, there is no step.

### entry.correction
level: code
adjustable: no
when: entry

The person's AI can correct the model's judgement of an entry (toward the aim, hard, which
step). A correction is kept as the person's, and the model never overwrites it.

## The timer

### timer.asked_only
level: code
adjustable: no
when: entry

The timer starts and stops only when the person asks. Recording past work with add_entry is
always fine.

### timer.stop_says_what_changed
level: code
adjustable: no
when: entry

Stopping work says what changed, in the words of rule entry.concrete. The stopped session
becomes an entry and passes the same review.

### timer.pause
level: code
adjustable: no
when: entry

Paused work stops its clock and stays open, unfinished, until it is continued or finished.
Only the minutes the clock ran count; a paused stretch is not work. Finishing paused work
says what changed, like any stop, and records one entry from when it first started. Paused
work never closes by itself.

### timer.moves_only
level: code
adjustable: no
when: entry

With tracking set to `moves`, there is no timer: start_work refuses and points to add_entry
without minutes.

## The week's shape

### shape.busy_has_no_title
level: code
adjustable: no
when: shape

The week's shape and a day's changes store busy time, free blocks and meetings toward the
aim. Busy time is stored without its title: AimYear keeps what is about the aim, nothing
else.

### shape.aim_meeting
level: jev
adjustable: no
when: shape
ask: boolean
yes: The meeting itself moves the aim: a call with a prospect, customer, partner, investor, recruiter or anyone the aim depends on.
no: Any other meeting or event: paid work, school, family, doctor, a routine.

A meeting toward the aim keeps its title. Any other event is stored as busy time.

### shape.times
level: code
adjustable: no
when: shape

A block has days of the week (mon to sun), a start and an end in HH:MM, and the end comes
after the start on the same day.

## Settings

### settings.timezone
level: code
adjustable: no
when: settings

The timezone is an IANA name, such as Europe/Madrid. Days and weeks (Monday to Sunday) are
cut in it.

### settings.weekly_target
level: code
adjustable: no
when: settings

The weekly target is a whole number of days, from `weekly_target_min` to
`weekly_target_max`.

### settings.public_work
level: code
adjustable: no
when: settings

Nothing goes public by itself unless the person chose it: work toward the aim (`aim`) and the
named projects in `public_work` post a WIP todo 10 minutes after the entry, unless cancelled
(Pro, WIP connected). Hashtags are WIP project hashtags: letters, digits or _.

### settings.onboarding
level: code
adjustable: no
when: settings, verdict

The app's onboarding keeps why the person came (`reason`, `version`, `source`) and the
"before": their own answers about where they are (days toward the aim last week, 0 to 7; when
the hard part was last done: this_week, this_month, longer or never; the question of their
reason; how much in control of their week they feel, 1 to 5), and on day 7 `control_after`,
1 to 5. These are the person's words about themselves: only their types and ranges are checked,
in code, and no model judges them.

## Counting days toward the aim

### count.day_toward_aim
level: code
adjustable: no
when: verdict

A day toward the aim is a local day with at least one entry judged toward the aim: a move,
or a session of `min_session_minutes` or more. A move and a session count the same; minutes
never add weight. A session across midnight counts on both days. A running session counts
when it is stopped.

## The verdict

The verdict says whether the way is working, once a day and on demand. Its label comes from
the rules below, in code, from facts only; the model writes the words and picks the step or
the alternative from the candidates it is given. The verdict and what to push first are Pro
(rule answer.free_line); the facts behind them are free.

### verdict.not_working
level: code
adjustable: no
when: verdict

A track (or the whole path, without tracks) is not working when each of the last
`not_working_weeks` full weeks had a day of effort on it and nothing moved in that time: no
value of the aim or of the track's stages went up, and no stage of the track was done. Effort
on a track is an entry toward the aim on one of its steps; with one track or none, every entry
toward the aim. The answer names the track and offers an alternative from the vault (an idea
that waits for that track or is not placed), or the question to ask.

### verdict.behind
level: code
adjustable: no
when: verdict

Behind, when it is not "not working" and one of these holds: last full week had fewer days
toward the aim than the weekly target; the aim's number is below the straight line from where
it started to the target at the deadline by more than `behind_margin` of the way; or a current
stage is past its due date. When the aim has a `moves_from` date (the day the number is expected
to start moving, e.g. after a launch), there is no line before that date, and from it the line
runs from the baseline on that date to the target at the deadline (her decision 2026-12-14:
money from a product grows after the launch and the ads, not evenly from the day the aim was
set). The answer names the one open step that would move the number
most.

### verdict.on_track
level: code
adjustable: no
when: verdict

On track otherwise, including the first week of an aim, when there is not enough record to
judge. Say what holds it up, plainly, without praise for hours.

### verdict.record
level: model
adjustable: emphasis
when: verdict

Asked for the whole record (`get_review` period `all`), the verdict reads every entry toward
the aim, also those from before the aim was set: what was tried and what came back. It says
plainly what worked, what did not, and what to try instead (an idea from the vault, or another
way to the same stage). A new aim with entries behind it is judged on them: never "too early"
or "not enough record" when there is a record. The label still comes from the rules above.

### verdict.first_week
level: model
adjustable: no
when: verdict

Asked for the first week (`get_review` period `first_week`, day 7 of the free week), the
verdict sets the 7 days since the aim against the person's own "before": days toward the aim
against days last week, entries on the hard part against when the hard part was last done,
what came back, and control before and after when both were given. It names the difference
in numbers, or says plainly that there is none. A bad week is said as it was: fewer days,
nothing hard, nothing back. No cheerleading, no praise for trying, no "great start", no
softening a week that did not change anything; never invent a difference the numbers do not
show. Then what to push first, as always. The label comes from the rules above, with one
change for this week, in code: from day 7, a first week with fewer days toward the aim than the
weekly target is behind, never "on track" for being the first week.

### verdict.push_first
level: model
adjustable: emphasis
when: verdict

What to push first: one open step of a current stage, on the hard part (rule
method.hard_first); for "behind", the step that moves the number most; for "not working", the
alternative or the question. One short why, from the facts.

## What the reviewer answers

### answer.envelope
level: code
adjustable: no
when: always

Every reply has `result`: `done` (saved as sent), `done_with_changes` (saved, with `changes`:
what AimYear changed and why), `needs_changes` (not saved: `requests` say which field, what
is wrong and an example; the person's AI fixes it and sends again) or `refused` (not saved:
`reason`, and for something off-topic, `belongs`: where it belongs instead). Every reply has
`speak`, a line the person's AI says in its own words.

### answer.no_invented_facts
level: model
adjustable: no
when: always

The reviewer never invents facts. A rewrite may restructure the person's words and ask for
what is missing ("how many people?"), but never adds a number, a name or a result that the
person did not give.

### answer.free_line
level: code
adjustable: no
when: path, vault, verdict

The check of correct data on every save is free for everyone. A reasoned answer beyond the
check (reviews, the verdict, what to push first, choosing a better idea, placing an idea) is
Pro.
