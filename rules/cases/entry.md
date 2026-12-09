# Cases: recording work (add_entry, stop_work)

DRAFT for Valentina's review, 2026-12-09. Nothing reads this file yet.

Each case is one entry and the answer AimYear should give, with the rule that decides it.
When you agree with a case, it becomes a test (the gate must answer the same way, run after
every rules change) and can be shown to Haiku as an example. A case marked `review: open`
is one where the rules allow two answers, or where I'm not sure which one you want: change
`expect` or the rule, then set it to `agreed`.

Fields:
- `what`: the entry as the person's AI sends it.
- `expect`: `saved`, `needs_changes` (not saved; the AI asks for what is missing) or
  `refused` (not saved; `belongs` says where it goes instead).
- `toward_aim`, `concrete`, `hard`, `step`: the judgement saved with the entry. `-` means
  not asked.
- `why`: the rule ids and one line.

## Setup for every case

- Aim: 10 paying clients for my booking service (paying clients, 0 → 10 by 2027-06-30).
- Stage "First 3 paying clients" (current), steps:
  - `p1` Send the price list to 10 past clients
  - `p2` Ask 3 salons for a 15-minute call
- Stage "Clients 4 to 10" (later), steps:
  - `l1` Record a 1-minute video of the booking flow for the salon page
- Today: 2026-12-09. No earlier entries.

## Clear cases

### sent-price-list
what: Sent the price list to 4 past clients; no replies yet
expect: saved
toward_aim: yes · concrete: yes · hard: yes · step: p1
review: open
why: entry.concrete (who and how many; "no replies yet" is a valid outcome), entry.hard (sending).

### dms-one-maybe
what: Sent 10 DMs to past clients, 1 said maybe next month
expect: saved
toward_aim: yes · concrete: yes · hard: yes · step: p1
review: open
why: entry.concrete (how many and what came back), entry.hard (asking).

### follow-up-nothing
what: Followed up with the two clients from last week; nothing back
expect: saved
toward_aim: yes · concrete: yes · hard: yes · step: p1
review: open
why: entry.concrete ("nothing back" is an honest outcome, never a reason to ask again).

### published-price-list
what: Published the price list on my site; nobody has seen it yet
expect: saved
toward_aim: yes · concrete: yes · hard: yes · step: none
review: open
why: entry.hard (publishing). No step is about the site, so none.

### facebook-zero
what: Posted in the local Facebook group about the booking service; 0 comments
expect: saved
toward_aim: yes · concrete: yes · hard: yes · step: none
review: open
why: entry.hard (showing work to strangers); 0 comments is what came back.

### gym-owner
what: Emailed the gym owner about a partnership
expect: saved
toward_aim: yes · concrete: yes · hard: yes · step: none
review: open
why: entry.concrete (who). A gym is not a salon, so not p2.

### worked-on-page
what: Worked on the booking page
expect: needs_changes
toward_aim: yes · concrete: no · hard: - · step: -
review: open
why: entry.concrete: an activity only. The request's example uses only her words: "Worked on
the booking page: built the date picker; nothing came back yet".

### outreach-hour
what: Did outreach for an hour
expect: needs_changes
toward_aim: yes · concrete: no · hard: - · step: -
review: open
why: entry.concrete: an hour is minutes, not "how many". Needs who or how many.

### updated-website
what: Updated the website
expect: needs_changes
toward_aim: yes · concrete: no · hard: - · step: -
review: open
why: entry.concrete: names none of the four.

### plan-not-entry
what: Will call Marta tomorrow about the pilot
expect: refused
belongs: the day's plan (set_plan)
review: open
why: entry.fact: an intention is not work that happened.

### idea-not-entry
what: Thought about pricing tiers
expect: refused
belongs: the aim vault (remember)
review: open
why: entry.fact: a thought with no work done goes to the vault.

### paid-job
what: Paid job: 3 hours on the client app
expect: saved
toward_aim: no · concrete: - · hard: no · step: none
review: open
why: entry.toward_aim (paid work for someone else); entry.concrete is not asked off the aim.

### kids-pool
what: Took the kids to the pool
expect: saved
toward_aim: no · concrete: - · hard: no · step: none
review: open
why: entry.toward_aim (family).

### later-stage-video
what: Recorded a 1-minute video of the booking flow
expect: saved
toward_aim: yes · concrete: yes · hard: no · step: l1
review: open
why: entry.toward_aim and entry.step: work for a later stage's step is toward the aim, never
"too early". This is the dispute from 2026-12-08 (launch videos while the app was in review).

## Cases where the rules allow two answers

### built-page-and-list
what: Built the booking page and a price list
expect: saved
toward_aim: yes · concrete: yes · hard: no · step: p1
review: open
why: entry.concrete names this exact text as concrete. Open question: entry.hard counts
"preparation that directly blocked such a step" as hard. The price list blocks p1 (sending
it). Is building it hard? I put no: it was building, and nobody saw it.

### built-page-nothing-back
what: Built the booking page and a price list; what came back: nothing yet, nobody saw it
expect: saved
toward_aim: yes · concrete: yes · hard: no · step: p1
review: open
why: Same as above; it must never be asked again for what came back (entry.concrete).

### salon-list
what: Made a list of 20 salons to contact
expect: saved
toward_aim: yes · concrete: yes · hard: no · step: p2
review: open
why: How many and what was made. Same open question as the price list: the list blocks p2.

### pitch-deck
what: Prepared the pitch deck for the salon owners
expect: saved
toward_aim: yes · concrete: yes · hard: no · step: p2
review: open
why: What was made. Hard? Same question: a deck for a call that is not booked yet.

### instagram-unpublished
what: Wrote 3 Instagram posts about the new prices, not published yet
expect: saved
toward_aim: yes · concrete: yes · hard: no · step: none
review: open
why: How many and what was made; not published, so not the hard part.

### called-marta
what: Called Marta about the pilot
expect: saved
toward_aim: yes · concrete: yes · hard: yes · step: none
review: open
why: Who was contacted, and calling is hard. Step: nothing says Marta runs a salon, so none
rather than p2. Or should the reviewer ask?

### friend-liked-it
what: Talked to a friend about the idea; she liked it
expect: saved
toward_aim: yes · concrete: yes · hard: no · step: none
review: open
why: Who and what came back. A friend is not a buyer, so I put not hard. Toward the aim at
all, or "learning"? I put yes.

### competitor-prices
what: Researched competitors' prices
expect: needs_changes
toward_aim: yes · concrete: no · hard: - · step: -
review: open
why: Research names none of the four. Saved after one detail, e.g. "Researched 5 competitors'
prices: most charge 30 a month". Or is research "what was made" already?

### fixed-bugs
what: Fixed bugs on the booking page
expect: needs_changes
toward_aim: yes · concrete: no · hard: - · step: -
review: open
why: Which bugs, or how many? "Fixed 2 bugs on the booking page" would pass. Strict, but the
same strictness as "worked on the booking page".
