/** The record behind the gate: entries (moves and sessions as one), the timer, corrections, settings, the brief. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeJev, FakeReviewer, modelOut, no, NOW, setup, sureJev, yes } from './v4-fakes.js';

const minutesAfter = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);

test('add_entry: a move has no minutes, a session has its minutes and end; both answer with the week', async () => {
  const { svc, store } = setup({ jev: sureJev() });
  const move = await svc.addEntry({ what: 'Published the pricing post on dev.to' }) as any;
  assert.equal(move.result, 'done');
  assert.equal(move.entry.kind, 'move');
  assert.equal(move.entry.minutes, null);
  assert.match(move.speak, /Recorded a move for 2026-12-09: "Published the pricing post on dev\.to", toward the aim, on the hard part\. 1 of 4 days toward the aim this week/);
  const sess = await svc.addEntry({ what: 'Wrote the onboarding email sequence, 3 emails', minutes: 50, at: '2026-12-09T09:00:00+01:00' }) as any;
  assert.equal(sess.entry.kind, 'session');
  assert.equal(sess.entry.minutes, 50);
  const stored = store.entries.get(sess.entry.id)!;
  assert.equal(stored.ended_at, '2026-12-09T08:50:00.000Z');
  assert.equal(stored.date, '2026-12-09');
  assert.equal(sess.week.days_toward_aim, 1, 'two entries on one day are one day');
});

test('add_entry: the local date is the person\'s day, not UTC\'s', async () => {
  const { svc, store } = setup({ jev: sureJev() });
  await svc.addEntry({ what: 'Replied to 2 customers about refunds', at: '2026-12-08T23:30:00Z' });
  assert.equal([...store.entries.values()][0].date, '2026-12-09', '00:30 in Madrid');
});

test('code checks: future, too short a session, too long, bad time', async () => {
  const { svc, store } = setup({ jev: sureJev() });
  const future = await svc.addEntry({ what: 'Call with Prisma about the pilot', at: minutesAfter(NOW, 60).toISOString() }) as any;
  assert.equal(future.result, 'needs_changes');
  assert.equal(future.requests[0].field, 'at');
  // A clock a minute ahead is taken as now.
  const slack = await svc.addEntry({ what: 'Call with Prisma about the pilot', at: minutesAfter(NOW, 1).toISOString() }) as any;
  assert.equal(slack.result, 'done');
  assert.equal(slack.entry.at, NOW.toISOString());
  const tiny = await svc.addEntry({ what: 'Sent one cold email to Joey', minutes: 1 }) as any;
  assert.equal(tiny.result, 'needs_changes');
  assert.match(tiny.requests[0].problem, /at least 2 minutes/);
  assert.equal((await svc.addEntry({ what: 'Sent one cold email to Joey', minutes: 2000 })).result, 'needs_changes');
  assert.equal((await svc.addEntry({ what: 'Sent one cold email to Joey', at: 'yesterday' })).result, 'needs_changes');
  assert.equal(store.entries.size, 1);
});

test('a duplicate is caught by code and nothing new is saved; a different day or length is not a duplicate', async () => {
  const jev = sureJev();
  const { svc, store, log } = setup({ jev });
  await svc.addEntry({ what: 'Sent the pilot offer to 3 companies' });
  const again = await svc.addEntry({ what: '  sent the pilot offer   to 3 companies ' }) as any;
  assert.equal(again.result, 'refused');
  assert.equal(again.code, 'duplicate');
  assert.equal(jev.calls.length, 1, 'no model call for a duplicate');
  assert.deepEqual(log.records[1].rules_broken, ['entry.duplicate']);
  assert.equal((await svc.addEntry({ what: 'Sent the pilot offer to 3 companies', at: '2026-12-08T10:00:00Z' })).result, 'done');
  assert.equal((await svc.addEntry({ what: 'Sent the pilot offer to 3 companies', minutes: 20 })).result, 'done');
  assert.equal(store.entries.size, 3);
});

test('tracking moves: minutes are dropped with done_with_changes, and start_work is refused', async () => {
  const { svc, store } = setup({ jev: sureJev() });
  store.settings!.tracking = 'moves';
  const r = await svc.addEntry({ what: 'Recorded the 1-minute project video for WIP', minutes: 30 }) as any;
  assert.equal(r.result, 'done_with_changes');
  assert.deepEqual(r.changes, [{ field: 'minutes', from: 30, to: null, why: 'Tracking is set to moves, so no minutes are stored.' }]);
  assert.equal(r.quiet_numbers, true);
  assert.equal(r.entry.minutes, undefined, 'quiet replies carry no minutes');
  assert.equal([...store.entries.values()][0].minutes, null);
  const start = await svc.startWork({ what: 'outreach' }) as any;
  assert.equal(start.result, 'refused');
  assert.equal(start.code, 'moves_only');
  assert.match(start.belongs, /add_entry/);
});

test('start_work and stop_work: the session becomes an entry with its id, judged like add_entry', async () => {
  const { svc, store, setNow } = setup({ jev: sureJev() });
  const started = await svc.startWork({ what: 'send the pilot offer' }) as any;
  assert.equal(started.result, 'done');
  const id = started.session.id;
  assert.equal(store.timer.running.length, 1);
  // Starting the same work again is not a second session.
  const twice = await svc.startWork({ what: 'Send the pilot offer' }) as any;
  assert.equal(twice.session.id, id);
  assert.equal(store.timer.running.length, 1);
  setNow(minutesAfter(NOW, 40));
  const stopped = await svc.stopWork({ what: 'Sent the pilot offer to Prisma, Joey and Lumen; Joey replied yes' }) as any;
  assert.equal(stopped.result, 'done');
  assert.equal(stopped.entry.id, id);
  assert.equal(stopped.entry.minutes, 40);
  assert.match(stopped.speak, /Stopped and recorded \(40 min\)/);
  assert.equal(store.timer.running.length, 0);
  assert.equal(store.timer.started_at, null);
  // A retried stop finds the entry and answers the same, writing nothing new.
  const writes = store.writes;
  const retry = await svc.stopWork({ session_id: id, what: 'Sent the pilot offer to Prisma, Joey and Lumen; Joey replied yes' }) as any;
  assert.equal(retry.result, 'done');
  assert.match(retry.speak, /Already stopped/);
  assert.equal(store.writes, writes);
});

test('stop_work under 2 minutes: an accidental start, nothing recorded, and no review', async () => {
  const jev = sureJev();
  const { svc, store, setNow } = setup({ jev });
  await svc.startWork({ what: 'outreach' });
  setNow(minutesAfter(NOW, 1));
  const r = await svc.stopWork({ what: 'nothing really' }) as any;
  assert.equal(r.result, 'done');
  assert.equal(r.recorded, false);
  assert.match(r.speak, /accidental start/);
  assert.equal(store.entries.size, 0);
  assert.equal(store.timer.running.length, 0);
  assert.equal(jev.calls.length, 0);
});

test('stop_work with a vague summary: needs_changes, and the session keeps running', async () => {
  const reviewer = new FakeReviewer({ haiku: () => modelOut({ decision: 'needs_changes', requests: [{ field: 'what', problem: 'Say what changed.', example: 'sent the offer to 3 companies; 1 replied' }] }) });
  const { svc, store, setNow } = setup({ jev: new FakeJev(id => id === 'concrete' ? no() : yes()), reviewer });
  await svc.startWork({ what: 'outreach' });
  setNow(minutesAfter(NOW, 30));
  const r = await svc.stopWork({ what: 'did outreach' });
  assert.equal(r.result, 'needs_changes');
  assert.match(r.speak, /keeps running/);
  assert.equal(store.timer.running.length, 1);
  assert.equal(store.entries.size, 0);
});

test('several sessions: stop_work asks which one, with the candidates', async () => {
  const { svc, store, setNow } = setup({ jev: sureJev() });
  await svc.startWork({ what: 'paid job', project: 'paid job' });
  const b = await svc.startWork({ what: 'pilot offer' }) as any;
  setNow(minutesAfter(NOW, 30));
  const ask = await svc.stopWork({ what: 'Sent the pilot offer to 3 companies' }) as any;
  assert.equal(ask.result, 'needs_changes');
  assert.equal(ask.requests[0].field, 'session_id');
  assert.match(ask.requests[0].example, /pilot offer/);
  const r = await svc.stopWork({ session_id: b.session.id, what: 'Sent the pilot offer to 3 companies' });
  assert.equal(r.result, 'done');
  assert.equal(store.timer.running.length, 1);
  assert.equal((await svc.stopWork({ session_id: 'nope', what: 'x' })).result, 'refused');
});

test('stop_work with nothing running points to add_entry', async () => {
  const { svc } = setup({ jev: sureJev() });
  const r = await svc.stopWork({ what: 'Sent the pilot offer to 3 companies' }) as any;
  assert.equal(r.result, 'refused');
  assert.equal(r.belongs, 'add_entry');
});

test('edit_entry: the person\'s correction is kept, and new words keep it', async () => {
  const jev = new FakeJev(id => id === 'toward_aim' ? no(0.97) : no());
  const { svc, store } = setup({ jev });
  const r = await svc.addEntry({ what: 'Fixed the landing page signup button text' }) as any;
  assert.equal(r.entry.toward_aim, false);
  const fix = await svc.editEntry({ id: r.entry.id, toward_aim: true }) as any;
  assert.equal(fix.result, 'done');
  assert.equal(fix.entry.toward_aim, true);
  assert.equal(fix.entry.judged_by, 'user');
  // Rewording runs the gate again (code checks, JEV), but the person's judgement stays.
  const reword = await svc.editEntry({ id: r.entry.id, what: 'Fixed the signup button text on the landing page' }) as any;
  assert.equal(reword.result, 'done');
  assert.equal(reword.entry.toward_aim, true);
  assert.equal(reword.entry.judged_by, 'user');
  assert.equal(jev.calls.length, 2);
  assert.equal(store.entries.get(r.entry.id)!.what, 'Fixed the signup button text on the landing page');
});

test('edit_entry: a correction that breaks a rule is refused by code; unknown ids are refused', async () => {
  const { svc } = setup({ jev: new FakeJev(id => id === 'toward_aim' ? no(0.97) : no()) });
  const r = await svc.addEntry({ what: 'Paid job: code review for the team' }) as any;
  assert.equal((await svc.editEntry({ id: r.entry.id, hard: true })).result, 'needs_changes', 'not toward the aim is never hard');
  assert.equal((await svc.editEntry({ id: r.entry.id, step: 'nope' })).result, 'needs_changes');
  assert.equal((await svc.editEntry({ id: 'missing', what: 'x' }) as any).code, 'not_found');
});

test('edit_entry can turn a session into a move, and a reworded edit is not its own duplicate', async () => {
  const { svc } = setup({ jev: sureJev() });
  const r = await svc.addEntry({ what: 'Sent the pilot offer to 3 companies', minutes: 30 }) as any;
  const m = await svc.editEntry({ id: r.entry.id, minutes: null }) as any;
  assert.equal(m.result, 'done');
  assert.equal(m.entry.kind, 'move');
});

test('delete_entry and list_entries', async () => {
  const { svc, store } = setup({ jev: sureJev() });
  const a = await svc.addEntry({ what: 'Sent the pilot offer to 3 companies' }) as any;
  await svc.addEntry({ what: 'Replied to 2 customers about refunds', at: '2026-12-01T10:00:00Z' });
  const list = await svc.listEntries({}) as any;
  assert.equal(list.entries.length, 1, 'default: the last 7 days');
  assert.equal((await svc.listEntries({ from: '2026-12-01', to: '2026-12-09' }) as any).entries.length, 2);
  assert.equal((await svc.listEntries({ from: '2026-12-09', to: '2026-12-01' })).result, 'needs_changes');
  assert.equal((await svc.deleteEntry(a.entry.id)).result, 'done');
  assert.equal(store.entries.size, 1);
  assert.equal((await svc.deleteEntry(a.entry.id)).result, 'refused');
});

test('settings: checked by code; an unknown timezone or a target out of range needs changes', async () => {
  const { svc, store } = setup();
  assert.equal((await svc.setSettings({ timezone: 'Mars/Olympus' })).result, 'needs_changes');
  assert.equal((await svc.setSettings({ weekly_target: 9 })).result, 'needs_changes');
  assert.equal((await svc.setSettings({ weekly_target: 2.5 })).result, 'needs_changes');
  const ok = await svc.setSettings({ weekly_target: 5, tracking: 'quiet', timezone: 'America/Sao_Paulo' }) as any;
  assert.equal(ok.result, 'done');
  assert.deepEqual(ok.settings, { timezone: 'America/Sao_Paulo', tracking: 'quiet', weekly_target: 5, weekly_review_email: true, post_to: null, public_work: { aim: false, aim_hashtag: null, projects: [] }, onboarding: null });
  assert.equal((await svc.setSettings({ public_work: { aim: true, aim_hashtag: 'has space', projects: [] } })).result, 'needs_changes');
  const pub = await svc.setSettings({ public_work: { aim: true, aim_hashtag: '#aimyear', projects: [{ name: ' Worklore ', hashtag: 'worklore' }] } }) as any;
  assert.deepEqual(pub.settings.public_work, { aim: true, aim_hashtag: 'aimyear', projects: [{ name: 'Worklore', hashtag: 'worklore' }] });
  assert.match(pub.speak, /Public on WIP: work toward the aim, "Worklore"/);
  assert.equal(store.settings!.style, null, 'the style is never set from here');
  assert.match((await svc.getSettings()).speak, /weekly target 5 days/);
});

test('get_brief: what runs, today\'s entries, the week against the target, the shape for today; no verdict yet', async () => {
  const { svc, store, setNow } = setup({ jev: sureJev() });
  await svc.addEntry({ what: 'Sent the pilot offer to 3 companies', at: '2026-12-07T10:00:00Z' });
  await svc.addEntry({ what: 'Published the pricing post on dev.to' });
  await svc.describeWeek({ blocks: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri'], kind: 'busy', from: '09:00', to: '13:00', title: 'paid job' }] });
  await svc.describeDay({ level: 'lighter' });
  await svc.startWork({ what: 'onboarding emails' });
  setNow(minutesAfter(NOW, 25));
  const b = await svc.getBrief() as any;
  assert.equal(b.result, 'done');
  assert.equal(b.aim.title, '15 paying customers for AimYear Pro');
  assert.equal(b.running.length, 1);
  assert.equal(b.running[0].minutes_so_far, 25);
  assert.equal(b.today_entries.length, 1);
  assert.equal(b.week.days_toward_aim, 2);
  assert.equal(b.week.weekly_target, 4);
  assert.deepEqual(b.shape.usual_today, [{ kind: 'busy', from: '09:00', to: '13:00' }]);
  assert.equal(b.shape.today.level, 'lighter');
  assert.equal(b.verdict, null);
  assert.equal(b.push_first, null);
  assert.match(b.speak, /Aim: "15 paying customers.*Running: "onboarding emails".*2 of 4 days toward the aim this week.*Today is marked lighter/);
  // Quiet: no minutes anywhere in the brief.
  store.settings!.tracking = 'quiet';
  const q = await svc.getBrief() as any;
  assert.equal(q.quiet_numbers, true);
  assert.equal(q.running[0].minutes_so_far, undefined);
  assert.doesNotMatch(q.speak, /min/);
});

test('get_brief with no aim says so', async () => {
  const { svc } = setup({ aim: null });
  assert.match((await svc.getBrief()).speak, /No aim set yet/);
});
