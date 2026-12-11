/** "Change the path" in the person's words: POST /path/propose and POST /path/apply (src/v4/path-change.ts). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createV4App } from '../src/v4/http.js';
import { FirestoreOAuthProvider } from '../src/oauth.js';
import { checkChanges, PathChangeError, readProposeBody, V4PathChange, type PathChange } from '../src/v4/path-change.js';
import { freeWeekStart } from '../src/v4/free-week.js';
import { isOpen, type Path, type Stage, type Step } from '../src/v4/types.js';
import { FakeJev, FakeReviewer, modelOut, no, NOW, setup, sureJev, yes } from './v4-fakes.js';

const stage = (id: string, track: string, title: string, o: Partial<Stage> = {}): Stage => ({ id, track, title, kind: 'steps', metric: null, target: null, value: null, due: null, status: 'todo', done_note: null, stop_reason: null, ended_at: null, ...o });
const step = (id: string, st: string, title: string, o: Partial<Step> = {}): Step => ({ id, stage: st, title, status: 'todo', hard: true, done_note: null, stop_reason: null, replaced_by: null, ended_at: null, ...o });

const PATH = (): Path => ({
  tracks: [{ id: 't1', title: 'Launch', reach: 'the launch brings the first paying customers' }, { id: 't2', title: 'Pilots', reach: 'one company pays for a pilot' }],
  stages: [
    stage('s1', 't1', 'December launch', { status: 'doing' }),
    stage('s2', 't1', 'Windows and Linux builds'),
    stage('s3', 't2', 'One pilot agreed'),
  ],
  steps: [
    step('p0', 's1', 'Make the landing page', { status: 'done', done_note: 'live at aimyear.com' }),
    step('p1', 's1', 'Post on Product Hunt'),
    step('p2', 's1', 'Write the launch email', { hard: false }),
    step('w1', 's2', 'Port the app to Windows'),
    step('w2', 's2', 'Port the app to Linux'),
    step('o1', 's3', 'Send the pilot offer to 3 companies'),
  ],
  updated_at: '',
});

/** A change as the model writes it: every field present, null when not used. */
const mc = (o: Partial<Record<string, unknown>>) => ({ id: null, stage: null, track: null, title: null, position: null, reason: null, note: null, kind: null, metric: null, target: null, due: null, words: '', ...o });
const said = (text: string) => readProposeBody({ messages: [{ role: 'person', text }] });

function withPath(o: Parameters<typeof setup>[0] = {}) {
  const s = setup({ jev: sureJev(), ...o });
  s.store.path = PATH();
  return s;
}
const openTitles = (p: Path, st: string) => p.steps.filter(x => x.stage === st && isOpen(x.status)).map(x => x.title);

test('propose: valid changes kept with plain words, invalid ones dropped; the model sees the open path; nothing saved', async () => {
  const reviewer = new FakeReviewer({ haiku: () => ({ speak: 'I will add the call and stop the Windows step.', question: null, changes: [
    mc({ op: 'add_step', stage: 's1', title: 'Call Joey about the launch', position: 0, words: 'add it' }),
    mc({ op: 'move_step', id: 'nope', stage: 's1', position: 0 }),
    mc({ op: 'stop_step', id: 'w1' }),
    mc({ op: 'move_stage', id: 's2', position: 5 }),
    { op: 'fly' },
  ] }) });
  const s = withPath({ reviewer, isPro: true });
  const writes = s.store.writes;
  const r = await new V4PathChange(s.svc).propose(readProposeBody({ messages: [{ role: 'person', text: 'add a step to call Joey, put it first; stop the Windows step' }], stage: 's1' })) as any;
  assert.equal(r.result, 'done');
  assert.deepEqual(r.changes, [{ op: 'add_step', stage: 's1', title: 'Call Joey about the launch', position: 0, words: 'Add "Call Joey about the launch" to "December launch", as the first step' }]);
  assert.equal(r.question, null);
  assert.match(r.speak, /did not match/);
  assert.equal(s.store.writes, writes, 'nothing saved');
  assert.deepEqual(reviewer.tiers(), ['haiku'], 'one valid change: no Opus');
  const input = reviewer.calls[0].input as any;
  assert.equal(input.aim.title, '15 paying customers for AimYear Pro');
  assert.deepEqual(input.path.map((x: any) => x.id), ['s1', 's2', 's3']);
  assert.deepEqual(input.path[0].open_steps.map((x: any) => x.id), ['p1', 'p2']);
  assert.deepEqual(input.path[0].done_steps, ['Make the landing page']);
  assert.equal(input.path[0].current, true);
  assert.equal(input.path[1].current, false);
  assert.deepEqual(input.opened_from.stage, { id: 's1', title: 'December launch' });
  assert.equal(input.today, '2026-12-09');
  assert.equal(s.log.records.at(-1)!.kind, 'reasoned:path_change');
});

test('propose: an answer that does not parse, or with no valid change and no question, is tried once with Opus', async () => {
  const good = () => ({ speak: 'Product Hunt moves up.', question: null, changes: [mc({ op: 'move_step', id: 'p2', stage: 's1', position: 0 })] });
  const a = new FakeReviewer({ haiku: () => ({ nonsense: true }), opus: good });
  const r = await new V4PathChange(withPath({ reviewer: a, isPro: true }).svc).propose(said('move the launch email up')) as any;
  assert.deepEqual(a.tiers(), ['haiku', 'opus']);
  assert.equal(r.changes[0].words, 'Move "Write the launch email" to be the first step in "December launch"');
  assert.equal(r.speak, 'Product Hunt moves up.');

  const b = new FakeReviewer({ haiku: () => ({ speak: 'x', question: null, changes: [mc({ op: 'rename_step', id: 'ghost', title: 'y' })] }), opus: good });
  await new V4PathChange(withPath({ reviewer: b, isPro: true }).svc).propose(said('move the launch email up'));
  assert.deepEqual(b.tiers(), ['haiku', 'opus']);

  // Opus fails too: nothing valid, and speak asks to say it another way.
  const c = new FakeReviewer({ haiku: () => ({ speak: 'x', question: null, changes: [] }), opus: () => new Error('down') });
  const rc = await new V4PathChange(withPath({ reviewer: c, isPro: true }).svc).propose(said('do the thing')) as any;
  assert.deepEqual([rc.changes, rc.question], [[], null]);
  assert.match(rc.speak, /Say it another way/);

  // No Claude at all.
  const rn = await new V4PathChange(withPath({ isPro: true }).svc).propose(said('do the thing')) as any;
  assert.match(rn.speak, /could not work out/);
});

test('propose: ambiguous words come back as a question, without Opus', async () => {
  const reviewer = new FakeReviewer({ haiku: () => ({ speak: 'Before I stop it, I need the reason.', question: 'Why does the Windows step stop?', changes: [] }) });
  const r = await new V4PathChange(withPath({ reviewer, isPro: true }).svc).propose(said('stop the Windows step')) as any;
  assert.deepEqual(reviewer.tiers(), ['haiku']);
  assert.equal(r.question, 'Why does the Windows step stop?');
  assert.deepEqual(r.changes, []);
  assert.equal(r.speak, 'Before I stop it, I need the reason.');
});

test('propose: Pro or the free week; without, pro_required and no model call', async () => {
  const answer = () => ({ speak: 'ok', question: null, changes: [mc({ op: 'stop_step', id: 'w1', reason: 'backlog, not for now' })] });
  const free = new FakeReviewer({ haiku: answer });
  const r = await new V4PathChange(withPath({ reviewer: free }).svc).propose(said('stop windows, backlog')) as any;
  assert.deepEqual([r.result, r.code], ['refused', 'pro_required']);
  assert.ok(r.speak);
  assert.equal(free.calls.length, 0);

  const week = new FakeReviewer({ haiku: answer });
  const s = withPath({ reviewer: week });
  s.store.freeWeek = freeWeekStart(new Date(NOW.getTime() - 2 * 86400_000), 'Europe/Madrid');
  const w = await new V4PathChange(s.svc).propose(said('stop windows, backlog')) as any;
  assert.equal(w.result, 'done');
  assert.equal(w.changes[0].words, 'Stop "Port the app to Windows": backlog, not for now');
});

test('propose body: at most 12 messages of 4000 characters, the last one the person\'s', () => {
  const m = (role: string, text = 'hi') => ({ role, text });
  assert.throws(() => readProposeBody({ messages: Array.from({ length: 13 }, () => m('person')) }), PathChangeError);
  assert.throws(() => readProposeBody({ messages: [m('person', 'x'.repeat(4001))] }), PathChangeError);
  assert.throws(() => readProposeBody({ messages: [m('person'), m('aimyear')] }), PathChangeError);
  assert.throws(() => readProposeBody({ messages: [m('robot')] }), PathChangeError);
  assert.throws(() => readProposeBody({}), PathChangeError);
  const ok = readProposeBody({ messages: [m('person', 'add a step'), m('aimyear', 'Which stage?'), m('person', 'the launch')], step: 'p1', language: 'en' });
  assert.deepEqual([ok.messages.length, ok.step, ok.stage, ok.language], [3, 'p1', null, 'en']);
});

test('check: positions count after the changes before them; a stop needs its reason', () => {
  const c = checkChanges(PATH(), null, [
    { op: 'add_step', stage: 's1', title: 'Call Joey', position: null, words: '' },
    { op: 'move_step', id: 'p1', stage: 's1', position: 2, words: '' },
    { op: 'move_step', id: 'w2', stage: 's1', position: 4, words: '' },
    { op: 'move_step', id: 'w1', stage: 's3', position: 0, words: '' },
    { op: 'add_stage', track: 'Pilots', title: 'Pilot running', kind: 'count', metric: 'weeks', target: 4, position: 0, words: '' },
    { op: 'stop_step', id: 'o1', reason: '  ', words: '' },
    { op: 'done_step', id: 'p2', note: 'sent to 40 people', words: '' },
  ]);
  assert.deepEqual(c.dropped.map(d => d.index), [2, 5]);
  assert.deepEqual(c.kept.map(k => k.words), [
    'Add "Call Joey" to "December launch", as the last step',
    'Move "Post on Product Hunt" to be the last step in "December launch"',
    'Move "Port the app to Windows" to "One pilot agreed", as the first step',
    'Add the stage "Pilot running" (4 weeks), first in "Pilots"',
    'Mark "Write the launch email" done: sent to 40 people',
  ]);
  const st = c.input!.stages;
  assert.deepEqual(st.map(x => x.title), ['December launch', 'Windows and Linux builds', 'Pilot running', 'One pilot agreed']);
  assert.deepEqual(st[0].steps!.map(x => x.title), ['Write the launch email', 'Call Joey', 'Post on Product Hunt']);
  assert.deepEqual(st[3].steps!.map(x => x.id), ['w1', 'o1']);
  assert.equal(st[2].track, 't2', 'a track named by its title resolves to its id');
});

test('apply: one set_path for the structure, then the stops and the done step; the path comes back as get_path answers it', async () => {
  const s = withPath();
  const changes: PathChange[] = [
    { op: 'add_step', stage: 's1', title: 'Call Joey about the launch', position: 0, words: 'Add "Call Joey about the launch" to "December launch", as the first step' },
    { op: 'move_step', id: 'p2', stage: 's1', position: 1, words: '' },
    { op: 'rename_step', id: 'w1', title: 'Port the app to Windows 11', words: '' },
    { op: 'edit_stage', id: 's1', title: 'December launch on Product Hunt', due: '2026-12-20', words: '' },
    { op: 'add_stage', track: 't1', title: 'First 10 paying users', kind: 'count', metric: 'paying users', target: 10, position: null, words: '' },
    { op: 'move_stage', id: 's1', position: 1, words: '' },
    { op: 'stop_step', id: 'o1', reason: 'they all said no for now', words: '' },
    { op: 'done_step', id: 'p1', note: 'posted it, 40 upvotes and 3 signups', words: '' },
    { op: 'stop_stage', id: 's2', reason: 'backlog, not for now', words: '' },
  ];
  const r = await new V4PathChange(s.svc).apply(changes) as any;
  assert.equal(r.result, 'done', r.speak);
  assert.equal(r.applied, 9);
  assert.match(r.speak, /^9 changes saved: Add "Call Joey about the launch" to "December launch", as the first step; Move "Write the launch email"/);
  const p = s.store.path;
  const s1 = p.stages.find(x => x.id === 's1')!;
  assert.deepEqual([s1.title, s1.due], ['December launch on Product Hunt', '2026-12-20']);
  assert.deepEqual(openTitles(p, 's1'), ['Call Joey about the launch', 'Write the launch email']);
  assert.equal(p.steps.find(x => x.id === 'p1')!.status, 'done');
  assert.equal(p.steps.find(x => x.id === 'o1')!.stop_reason, 'they all said no for now');
  assert.equal(p.steps.find(x => x.id === 'w1')!.title, 'Port the app to Windows 11');
  assert.equal(p.stages.find(x => x.id === 's2')!.status, 'stopped');
  assert.deepEqual(p.stages.filter(x => x.track === 't1' && isOpen(x.status)).map(x => x.title), ['December launch on Product Hunt', 'First 10 paying users']);
  assert.equal(p.stages.find(x => x.title === 'First 10 paying users')!.target, 10);
  assert.equal(r.path.result, 'done');
  assert.deepEqual(r.path.tracks.map((t: any) => t.current_stage), ['s1', 's3']);
  assert.equal(r.path.stages.length, 4);
  assert.equal(r.tracks, undefined, 'the path is under path only');
  assert.equal(s.store.entries.size, 1, 'the done step is recorded as a move');
});

test('apply: a due date is cleared after set_path; a stop without its reason or a stale id is a 400', async () => {
  const s = withPath();
  s.store.path.stages[0].due = '2026-12-20';
  const r = await new V4PathChange(s.svc).apply([{ op: 'edit_stage', id: 's1', due: null }]) as any;
  assert.equal(r.applied, 1, r.speak);
  assert.equal(s.store.path.stages[0].due, null);
  assert.match(r.speak, /no due date/);
  const before = structuredClone(s.store.path);
  await assert.rejects(new V4PathChange(s.svc).apply([{ op: 'stop_step', id: 'w1', reason: '' }]), PathChangeError);
  await assert.rejects(new V4PathChange(s.svc).apply([{ op: 'move_step', id: 'gone', stage: 's1', position: 0 }]), /path may have changed/);
  await assert.rejects(new V4PathChange(s.svc).apply([{ op: 'jump' }]), PathChangeError);
  await assert.rejects(new V4PathChange(s.svc).apply([]), PathChangeError);
  assert.deepEqual(s.store.path, before);
});

test('apply: set_path coming back needs_changes stops everything; nothing else is applied', async () => {
  const jev = new FakeJev(id => (id.startsWith('c_') ? no(0.9) : yes()));
  const reviewer = new FakeReviewer({ haiku: () => modelOut({ decision: 'needs_changes', requests: [{ field: 'stages[0].steps[0].title', problem: 'Name the action: what will you do?', example: 'call Joey about the launch' }] }) });
  const s = withPath({ jev, reviewer });
  const before = structuredClone(s.store.path);
  const r = await new V4PathChange(s.svc).apply([
    { op: 'add_step', stage: 's1', title: 'Joey', position: 0 },
    { op: 'stop_step', id: 'w1', reason: 'backlog, not for now' },
  ]) as any;
  assert.equal(r.result, 'needs_changes');
  assert.equal(r.applied, 0);
  assert.equal(r.requests[0].example, 'call Joey about the launch');
  assert.deepEqual(s.store.path, before);
  assert.equal(r.path.result, 'done');
});

test('/path/propose and /path/apply over HTTP: signed in; 402 without Pro; 400 on a bad body', async () => {
  const s = withPath();
  let server!: Server;
  await new Promise<void>(resolve => {
    server = createV4App({ tokens: new Map([['tok', 'u1']]), baseUrl: new URL('http://localhost:1'), provider: new FirestoreOAuthProvider(new URL('http://localhost:1/mcp'), {} as any), serviceFor: () => s.svc, speech: null }).listen(0, () => resolve());
  });
  const url = `http://localhost:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body: unknown, auth = true) => fetch(`${url}${path}`, { method: 'POST', headers: { ...(auth ? { authorization: 'Bearer tok' } : {}), 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post('/path/propose', { messages: [{ role: 'person', text: 'hi' }] }, false)).status, 401);
    const pro = await post('/path/propose', { messages: [{ role: 'person', text: 'stop windows' }] });
    assert.equal(pro.status, 402);
    const pj = await pro.json();
    assert.deepEqual([pj.result, pj.code], ['refused', 'pro_required']);
    const bad = await post('/path/propose', { messages: [{ role: 'aimyear', text: 'hi' }] });
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).code, 'bad_request');
    assert.equal((await post('/path/apply', { changes: [{ op: 'stop_step', id: 'w1' }] })).status, 400);
    const ok = await post('/path/apply', { changes: [{ op: 'stop_step', id: 'w1', reason: 'backlog, not for now', words: 'Stop the Windows port' }] });
    assert.equal(ok.status, 200);
    const oj = await ok.json();
    assert.deepEqual([oj.result, oj.applied], ['done', 1]);
    assert.equal(oj.speak, 'Changed: Stop the Windows port.');
    assert.equal(oj.path.stages.find((x: any) => x.id === 's2').steps.find((x: any) => x.id === 'w1').status, 'stopped');
  } finally { await new Promise<void>(r => server.close(() => r())); }
});

test('apply: the reviewer judges only what changes; asks about old stages and steps are dropped (her report, 2026-12-10)', async () => {
  const jev = new FakeJev(id => (id.startsWith('c_') ? no(0.9) : yes()));
  const old = [
    { field: 'stages[2].due', problem: 'The due date 2026-12-01 is already past.', example: '2026-12-20' },
    { field: 'stages[1].steps[0].title', problem: 'One step holds two separate sends.', example: 'split it' },
  ];
  let reviewer = new FakeReviewer({ haiku: () => modelOut({ decision: 'needs_changes', requests: old }) });
  let s = withPath({ jev, reviewer });
  let r = await new V4PathChange(s.svc).apply([{ op: 'add_step', stage: 's1', title: "Make the 'missed Tuesday' reel" }]) as any;
  assert.equal(r.applied, 1, r.speak);
  assert.deepEqual(openTitles(s.store.path, 's1'), ['Post on Product Hunt', 'Write the launch email', "Make the 'missed Tuesday' reel"]);
  const write = (reviewer.calls[0].input as any).write;
  assert.equal(write.stages[0].changed, undefined);
  assert.equal(write.stages[0].steps[2].changed, true);
  assert.equal(write.stages[0].steps[0].changed, undefined);

  // A request about the new step itself still stops the write.
  reviewer = new FakeReviewer({ haiku: () => modelOut({ decision: 'needs_changes', requests: [...old, { field: 'stages[0].steps[2].title', problem: 'Name the action.', example: 'record the reel' }] }) });
  s = withPath({ jev, reviewer });
  r = await new V4PathChange(s.svc).apply([{ op: 'add_step', stage: 's1', title: 'The reel' }]) as any;
  assert.equal(r.result, 'needs_changes');
  assert.deepEqual(r.requests.map((x: any) => x.field), ['stages[0].steps[2].title']);
});
