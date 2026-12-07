---
version: 2026-12-07.1
jev_min_confidence: 0.85
min_session_minutes: 2
max_entry_minutes: 960
min_entry_chars: 8
max_entry_chars: 600
weekly_target_default: 4
weekly_target_min: 1
weekly_target_max: 7
---
# AimYear rules

The one place where AimYear's method and its data rules are written down. The server loads
this file at start. Every level of the gate reads it: the code checks cite rule ids from
here, JEV's questions are built from the `ask` rules below, and Claude Haiku and the
strongest model receive the whole file. When a rule changes, change it here; the skill and
the docs follow this file.

A rule is a `###` heading with its id, a few `key: value` lines, a blank line and its text.
- `level`: where it is enforced first: `code`, `jev` (a yes/no or pick-one question), `model`.
- `adjustable`: what a working style may change: `no` (a core rule), `threshold` (how sure the
  gate must be), `emphasis` (tone and what is praised or pushed).
- `ask`, `yes`, `no`: a question JEV answers, and what each answer means.

## The method

### method.one_aim
level: model
adjustable: no

One big aim for the year, countable or checkable. Usually a number in a unit, a value today,
a target and a deadline within 12 months. When no honest number exists, a one-time result
that can be checked yes or no ("launch v2 in the stores", "move to Spain") with a deadline.
It can be in any of the five areas: health, relations, work, money, happiness. "Be
healthier", "save money" and "find someone" are wishes, not aims.

### method.big_aim
level: model
adjustable: no

Keep the aim big; make every step achievable. Never shrink the aim to make it feel safe.
Order the path so each stage is possible now.

### method.preconditions
level: model
adjustable: emphasis

If the aim can't happen yet, work on what makes it possible. When the aim is paying
customers and there is no paywall, paying is the next stage, not today's work. Before it
come its preconditions, each with its own number: what people will get (the offer, the
product, the paywall), who they are and where they gather, and the channel that brings them
to the point of conversion. The same shape works outside money.

### method.hard_first
level: model
adjustable: emphasis

A small step toward the aim first, then comfortable work. The hard part is the work people
put off: asking, selling, sending, publishing, applying, calling. Preparation (a CV, a
profile, research, polishing) counts as hard only when it blocks the hard step, and only as
much as it blocks. Each day starts with one step toward the aim that fits in one or two
focus blocks and ends with something checkable.

### method.honest_record
level: model
adjustable: no

Honest record, told once. Record what really moved toward the aim, and whether it was the
hard thing. A move (no duration) and a tracked session are the same kind of fact; minutes
are a detail of a session, not its weight. Say the truth once, then move on: no nagging, no
cheerleading.

### method.weekly_target
level: code
adjustable: no

A weekly target, not an unbroken streak. The person picks how many days a week they want to
move toward the aim (1 to 7, default 4). A missed day is ordinary; only the week counts.
Lead with "3 of 4 days this week", never with a broken streak.

### method.thematic
level: model
adjustable: no

AimYear remembers the aim and only the aim. It keeps what moves the aim: the aim, the path,
ideas for reaching it, the people and companies involved, decisions about the way, what was
tried and why it stopped. It does not keep the work itself: an app design decision, a code
note or a meeting agenda belongs in the person's project, not here.

### method.facts_over_hours
level: code
adjustable: no

"Did she work toward the aim today / this week" counts entries, never minutes. Minutes
appear only where the person wants hours.

## The record

### entry.fact
level: model
adjustable: no

An entry is one fact of work that already happened: a move, or a session with its minutes.
A plan or an intention ("will call Prisma tomorrow") is not an entry: it belongs in the
day's plan. A note, an idea or a decision with no work done is not an entry either: it
belongs in the aim vault (when it is about the aim) or in the person's own project.

### entry.not_future
level: code
adjustable: no

An entry cannot happen in the future. A clock up to 2 minutes ahead of the server is taken
as now.

### entry.minutes
level: code
adjustable: no

A move has no minutes. A session has whole minutes, at least `min_session_minutes` and at
most `max_entry_minutes`. A session under `min_session_minutes` is an accidental start and
is not recorded. With tracking set to `moves`, no minutes are stored at all.

### entry.length
level: code
adjustable: no

An entry says something: at least `min_entry_chars` characters and at most
`max_entry_chars`.

### entry.duplicate
level: code
adjustable: no

The same entry is recorded once. An entry with the same words (ignoring case and spaces),
the same local day and the same minutes as one already on record is a duplicate.

### entry.concrete
level: jev
adjustable: threshold
ask: boolean
yes: The entry names what changed: who was contacted or what was made, how many, or what came back (a reply, a number, a result). Examples: "emailed 3 founders from the waitlist about a pilot; 1 replied", "published the pricing post on dev.to", "call with Prisma: they want a pilot price".
no: The entry names only an activity or a topic, with nothing that says what changed. Examples: "worked on marketing", "did some outreach", "coding", "progress on the app".

An entry toward the aim says what changed: who, how many, what came back. "Worked on
marketing" is refused the way a vague step is. Work that is not toward the aim (paid work,
family, life) needs only a plain label ("paid job", "took the kids to the pool") and is not
asked to be concrete.

### entry.toward_aim
level: jev
adjustable: no
ask: boolean
yes: The work moves the person's aim, as written in the aim and its path: it builds, sells, publishes, asks, learns or prepares something that the aim's number or result depends on.
no: The work is not toward the aim: paid work for someone else, another project with no path to the aim, family, health routines, errands, rest.

Toward the aim is judged against the aim and the path, never by words in the text. A project
with its own path to the aim is aim work, even when it is building rather than selling.
When there is no aim yet, nothing is toward the aim.

### entry.hard
level: jev
adjustable: emphasis
ask: boolean
yes: The work is the hard part: something the person tends to put off because it exposes them to an answer. Asking, selling, sending, publishing, applying, calling, showing work to strangers, or preparation that directly blocked such a step.
no: Comfortable work: building, polishing, research, planning, organising, learning, or anything that is not toward the aim.

Hard is judged on what was done (rule method.hard_first). An entry that is not toward the
aim is never hard.

### entry.step
level: jev
adjustable: no

Which step of the path an entry belongs to, when the path has steps. JEV picks one of the
current steps or "none". With no path yet, there is no step.

### entry.correction
level: code
adjustable: no

The person's AI can correct the model's judgement of an entry (toward the aim, hard, which
step). A correction is kept as the person's, and the model never overwrites it.

## The timer

### timer.asked_only
level: code
adjustable: no

The timer starts and stops only when the person asks. Recording past work with add_entry is
always fine.

### timer.stop_says_what_changed
level: code
adjustable: no

Stopping work says what changed, in the words of rule entry.concrete. The stopped session
becomes an entry and passes the same review.

### timer.moves_only
level: code
adjustable: no

With tracking set to `moves`, there is no timer: start_work refuses and points to add_entry
without minutes.

## The week's shape

### shape.busy_has_no_title
level: code
adjustable: no

The week's shape and a day's changes store busy time, free blocks and meetings toward the
aim. Busy time is stored without its title: AimYear keeps what is about the aim, nothing
else.

### shape.aim_meeting
level: jev
adjustable: no
ask: boolean
yes: The meeting itself moves the aim: a call with a prospect, customer, partner, investor, recruiter or anyone the aim depends on.
no: Any other meeting or event: paid work, school, family, doctor, a routine.

A meeting toward the aim keeps its title. Any other event is stored as busy time.

### shape.times
level: code
adjustable: no

A block has days of the week (mon to sun), a start and an end in HH:MM, and the end comes
after the start on the same day.

## Settings

### settings.timezone
level: code
adjustable: no

The timezone is an IANA name, such as Europe/Madrid. Days and weeks (Monday to Sunday) are
cut in it.

### settings.weekly_target
level: code
adjustable: no

The weekly target is a whole number of days, from `weekly_target_min` to
`weekly_target_max`.

## Counting days toward the aim

### count.day_toward_aim
level: code
adjustable: no

A day toward the aim is a local day with at least one entry judged toward the aim: a move,
or a session of `min_session_minutes` or more. A move and a session count the same; minutes
never add weight. A session across midnight counts on both days. A running session counts
when it is stopped.

## What the reviewer answers

### answer.envelope
level: code
adjustable: no

Every reply has `result`: `done` (saved as sent), `done_with_changes` (saved, with `changes`:
what AimYear changed and why), `needs_changes` (not saved: `requests` say which field, what
is wrong and an example; the person's AI fixes it and sends again) or `refused` (not saved:
`reason`, and for something off-topic, `belongs`: where it belongs instead). Every reply has
`speak`, a line the person's AI says in its own words.

### answer.no_invented_facts
level: model
adjustable: no

The reviewer never invents facts. A rewrite may restructure the person's words and ask for
what is missing ("how many people?"), but never adds a number, a name or a result that the
person did not give.

### answer.free_line
level: code
adjustable: no

The check of correct data on every save is free for everyone. A reasoned answer beyond the
check (reviews, the verdict, what to push first, choosing a better idea, placing an idea) is
Pro.
