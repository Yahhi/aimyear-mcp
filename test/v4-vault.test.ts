/** Step 3: the aim vault. remember / recall / edit_memory / forget, thematic, placed on the path, ideas back in get_brief. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeJev, FakeReviewer, modelOut, no, pick, setup, sureJev, yes } from './v4-fakes.js';

const PATH = {
  stages: [
    { title: '20 conversations with possible buyers', metric: 'conversations', target: 20, steps: [{ title: 'Email 10 people from the waitlist' }] },
    { title: 'First 5 paying customers', metric: 'paying customers', target: 5, steps: [{ title: 'Send the yearly offer to the 3 warmest leads' }] },
  ],
};
/** JEV: on topic and the kind it is told. */
const vaultJev = (kind = 'idea') => new FakeJev(id => id === 'kind' ? pick(kind) : id === 'step' ? pick('none') : yes());

async function withPath(o: Parameters<typeof setup>[0] = {}) {
  const s = setup({ jev: sureJev(), ...o });
  await s.svc.setPath(PATH);
  return s;
}

test('remember: an idea on topic is kept; JEV sets the kind; the caller\'s placement is free', async () => {
  const s = await withPath();
  (s.gate as any).deps.jev = vaultJev('idea');
  const st = s.store.path.stages[1];
  const r = await s.svc.remember({ text: 'A referral offer: one free month for each friend who buys', stage: st.id }) as any;
  assert.equal(r.result, 'done');
  assert.equal(r.item.kind, 'idea');
  assert.equal(r.item.state, 'waiting');
  assert.equal(r.item.placed_by, 'agent');
  assert.match(r.speak, /^Saved an idea: /);
  assert.match(r.speak, /Linked to "First 5 paying customers": it comes up when that stage is current/);
  assert.equal([...s.store.vault.values()][0].status, 'waiting');
});

test('remember: content off the aim is saved anyway, for later, never placed', async () => {
  const reviewer = new FakeReviewer({ haiku: () => modelOut({ decision: 'refuse', reason: 'This is a code detail of the app, not about the aim.', belongs: 'the project\'s docs or code comments', broken_rules: ['vault.on_topic'] }) });
  const s = await withPath({ reviewer, isPro: true });
  (s.gate as any).deps.jev = new FakeJev(id => id === 'kind' ? pick('note', 0.6) : no(0.9));
  const r = await s.svc.remember({ text: 'The Flutter router should use go_router 14 with a ShellRoute for the tabs' }) as any;
  assert.equal(r.result, 'done');
  assert.match(r.speak, /^Saved a note: /);
  assert.match(r.speak, /Kept for later: it is not about the aim/);
  assert.equal(r.item.state, 'unplaced');
  assert.equal(s.store.vault.size, 1);
  // recall does not try to place it again
  const before = reviewer.calls.length;
  await s.svc.recall({});
  assert.equal(reviewer.calls.length, before);
});

test('remember: a sure "not about the aim" from JEV saves it for later with no model call', async () => {
  const reviewer = new FakeReviewer({});
  const s = await withPath({ reviewer, isPro: true });
  (s.gate as any).deps.jev = new FakeJev(id => id === 'kind' ? pick('idea') : no());
  const r = await s.svc.remember({ text: 'Add an idea with an image in the desktop app' }) as any;
  assert.equal(r.result, 'done');
  assert.match(r.speak, /^Saved an idea: .*Kept for later/);
  assert.equal(reviewer.calls.length, 0);
});

test('remember: AimYear keeps an idea no stage needs yet for later', async () => {
  const reviewer = new FakeReviewer({ haiku: c => ({ placements: [{ id: (c as any).input.items[0].id, stage: null, fit: 'For later: no stage needs it yet.' }] }) });
  const s = await withPath({ reviewer, isPro: true });
  (s.gate as any).deps.jev = vaultJev('idea');
  const r = await s.svc.remember({ text: 'A podcast tour in the spring' }) as any;
  assert.equal(r.item.state, 'unplaced');
  assert.match(r.speak, /^Saved an idea: .*Not linked to a stage: kept for later\. For later: no stage needs it yet\./);
  const n = reviewer.calls.length;
  await s.svc.recall({});
  assert.equal(reviewer.calls.length, n);
});

test('edit_memory: unlinking keeps it for later, and AimYear does not link it again', async () => {
  const reviewer = new FakeReviewer({ haiku: c => ({ placements: (c as any).input.items.map((i: any) => ({ id: i.id, stage: (c as any).input.stages[0].id, fit: 'Comes up now.' })) }) });
  const s = await withPath({ reviewer, isPro: true });
  (s.gate as any).deps.jev = vaultJev('idea');
  const r = await s.svc.remember({ text: 'A launch-day banner with an offer code', id: 'banner-0001' }) as any;
  assert.equal(r.item.state, 'fits_now');
  const e = await s.svc.editMemory({ id: 'banner-0001', stage: null, track: null }) as any;
  assert.match(e.speak, /^Saved\. Unlinked: saved for later\./);
  assert.equal(e.item.state, 'unplaced');
  const n = reviewer.calls.length;
  await s.svc.recall({});
  assert.equal(reviewer.calls.length, n);
  assert.equal(s.store.vault.get('banner-0001')!.stage, null);
});

test('remember without a placement: free waits unplaced (no model call); Pro is placed by AimYear on an open stage only', async () => {
  const reviewer = new FakeReviewer({ haiku: c => {
    const input = JSON.parse(JSON.stringify((c as any).input));
    return { placements: input.items.map((i: any) => ({ id: i.id, stage: input.stages[1].id, fit: 'Comes up in "First 5 paying customers": a referral brings buyers.' })) };
  } });
  const free = await withPath({ reviewer, isPro: false });
  (free.gate as any).deps.jev = vaultJev('idea');
  let r = await free.svc.remember({ text: 'A referral offer: one free month for each friend who buys' }) as any;
  assert.equal(r.item.state, 'unplaced');
  assert.deepEqual(r.placement, { available: false, pro_required: true, feature: 'place_idea' });
  assert.match(r.speak, /link it with edit_memory/);
  assert.equal(reviewer.calls.length, 0);

  const pro = await withPath({ reviewer, isPro: true });
  (pro.gate as any).deps.jev = vaultJev('idea');
  r = await pro.svc.remember({ text: 'A referral offer: one free month for each friend who buys' }) as any;
  assert.equal(r.item.placed_by, 'ai');
  assert.equal(r.item.stage.title, 'First 5 paying customers');
  assert.equal(pro.log.records.at(-1)!.kind, 'reasoned:place');
});

test('a placement on a stage that is not offered is not kept', async () => {
  const reviewer = new FakeReviewer({ haiku: c => ({ placements: [{ id: (c as any).input.items[0].id, stage: 'made-up', fit: 'x' }] }) });
  const s = await withPath({ reviewer, isPro: true });
  (s.gate as any).deps.jev = vaultJev('idea');
  const r = await s.svc.remember({ text: 'Ask Joey for an intro to his CTO' }) as any;
  assert.equal(r.item.state, 'unplaced');
});

test('recall by words, kind and person ("what did we say to Prisma?")', async () => {
  const s = await withPath();
  (s.gate as any).deps.jev = vaultJev('person');
  await s.svc.remember({ text: 'Wants a pilot after their Q1 planning; call on Jan 12. Price talked: $400 a month.', name: 'Joey (Prisma)' });
  (s.gate as any).deps.jev = vaultJev('decision');
  await s.svc.remember({ text: 'Decided: no free plan in the redesigned app; storage and the check stay free through the agent.' });
  (s.gate as any).deps.jev = vaultJev('idea');
  await s.svc.remember({ text: 'A referral offer for Prisma\'s partners' });
  let r = await s.svc.recall({ person: 'prisma' }) as any;
  assert.equal(r.count, 2);
  r = await s.svc.recall({ person: 'Prisma', kind: 'person' }) as any;
  assert.equal(r.items[0].name, 'Joey (Prisma)');
  r = await s.svc.recall({ query: 'free plan' }) as any;
  assert.equal(r.count, 1);
  assert.equal(r.items[0].kind, 'decision');
  r = await s.svc.recall({ query: 'nothing like this' }) as any;
  assert.equal(r.count, 0);
  assert.match(r.speak, /Nothing in the vault matches/);
});

test('ideas that fit the current stage come up in get_brief; a closed stage brings the next stage\'s ideas', async () => {
  const s = await withPath();
  (s.gate as any).deps.jev = vaultJev('idea');
  const [s0, s1] = s.store.path.stages;
  await s.svc.remember({ text: 'Ask each person on the waitlist what they would pay', stage: s0.id });
  await s.svc.remember({ text: 'A referral offer: one free month for each friend who buys', stage: s1.id });
  let b = await s.svc.getBrief() as any;
  assert.equal(b.ideas_now.length, 1);
  assert.match(b.speak, /An idea fits the current stage: "Ask each person on the waitlist/);
  const r = await s.svc.recordProgress({ target: s0.id, value: 20, note: '20th conversation' }) as any;
  assert.match(r.speak, /An idea from the vault fits "First 5 paying customers" now: "A referral offer/);
  b = await s.svc.getBrief() as any;
  assert.equal(b.ideas_now[0].text, 'A referral offer: one free month for each friend who buys');
});

test('edit_memory: an idea taken into the path, then made real when its step is done; let go keeps it as history', async () => {
  const s = await withPath();
  (s.gate as any).deps.jev = vaultJev('idea');
  const r0 = await s.svc.remember({ text: 'Email the 10 warmest people from the waitlist first' }) as any;
  const step = s.store.path.steps[0];
  let r = await s.svc.editMemory({ id: r0.item.id, step: step.id }) as any;
  assert.equal(r.item.state, 'taken');
  (s.gate as any).deps.jev = sureJev();
  await s.svc.editStep({ id: step.id, status: 'done', done_note: '4 replied, 2 want a demo' });
  assert.equal((await s.svc.recall({ include: 'all' }) as any).items[0].state, 'done');
  (s.gate as any).deps.jev = vaultJev('idea');
  const r1 = await s.svc.remember({ text: 'Run a webinar for founders' }) as any;
  r = await s.svc.editMemory({ id: r1.item.id, status: 'let_go' }) as any;
  assert.equal(r.item.state, 'let_go');
  assert.equal((await s.svc.recall({}) as any).count, 0, 'done and let go are out of the way by default');
  assert.equal((await s.svc.recall({ include: 'all' }) as any).count, 2);
  // Status is for ideas only.
  (s.gate as any).deps.jev = vaultJev('note');
  const n = await s.svc.remember({ text: 'Valentina works best on outreach before noon' }) as any;
  assert.equal((await s.svc.editMemory({ id: n.item.id, status: 'done' }) as any).result, 'needs_changes');
});

test('edit_memory: new words pass the gate again; forget deletes; a retried remember with the same id saves once', async () => {
  const s = await withPath();
  (s.gate as any).deps.jev = vaultJev('idea');
  const r0 = await s.svc.remember({ text: 'A referral offer', id: 'idea-abc-1' }) as any;
  const again = await s.svc.remember({ text: 'A referral offer', id: 'idea-abc-1' }) as any;
  assert.match(again.speak, /Already saved/);
  assert.equal(s.store.vault.size, 1);
  const calls = (s.gate as any).deps.jev.calls.length;
  const r = await s.svc.editMemory({ id: r0.item.id, text: 'A referral offer: one free month per friend who buys' }) as any;
  assert.equal(r.result, 'done');
  assert.ok((s.gate as any).deps.jev.calls.length > calls, 'new words are judged');
  assert.equal((await s.svc.forget(r0.item.id) as any).result, 'done');
  assert.equal(s.store.vault.size, 0);
  assert.equal((await s.svc.forget('nope') as any).code, 'not_found');
});
