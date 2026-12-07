/** describe_week / describe_day storage: only busy time and meetings toward the aim, and only aim meetings keep titles. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeJev, FakeReviewer, modelOut, no, setup, yes } from './v4-fakes.js';

test('busy and free blocks are stored without titles: done_with_changes says so', async () => {
  const { svc, store } = setup();
  const r = await svc.describeWeek({ blocks: [
    { days: ['fri', 'mon', 'tue', 'wed', 'thu'], kind: 'busy', from: '9:00', to: '13:00', title: 'paid job at the agency' },
    { days: ['mon', 'tue', 'wed', 'thu', 'fri'], kind: 'busy', from: '15:00', to: '15:30', title: 'kids\' pickup' },
    { days: ['sat'], kind: 'free', from: '10:00', to: '12:00' },
  ] }) as any;
  assert.equal(r.result, 'done_with_changes');
  assert.equal(r.changes.length, 2);
  assert.equal(JSON.stringify(store.week).includes('agency'), false);
  assert.equal(JSON.stringify(store.week).includes('pickup'), false);
  assert.deepEqual(store.week!.blocks[0], { kind: 'busy', from: '09:00', to: '13:00', days: ['mon', 'tue', 'wed', 'thu', 'fri'] });
  assert.match(r.speak, /2 busy blocks, 1 free block/);
});

test('a meeting toward the aim keeps its title when JEV is sure it is one', async () => {
  const jev = new FakeJev(() => yes());
  const { svc, store } = setup({ jev });
  const r = await svc.describeWeek({ blocks: [{ days: ['thu'], kind: 'aim_meeting', from: '16:00', to: '16:30', title: 'Weekly call with the Prisma pilot team' }] }) as any;
  assert.equal(r.result, 'done');
  assert.equal(store.week!.blocks[0].title, 'Weekly call with the Prisma pilot team');
  assert.match(jev.calls[0].questions.meeting_0.instructions, /blocks\[0\]: "Weekly call with the Prisma pilot team"/);
});

test('a "meeting toward the aim" that is not one becomes busy time without its title', async () => {
  const jev = new FakeJev(() => yes(0.5));
  const reviewer = new FakeReviewer({ haiku: () => modelOut({ answers: { meeting_0: 'no', meeting_1: 'yes' } }) });
  const { svc, store } = setup({ jev, reviewer });
  const r = await svc.describeDay({ blocks: [
    { kind: 'aim_meeting', from: '10:00', to: '11:00', title: 'Dentist' },
    { kind: 'aim_meeting', from: '12:00', to: '12:30', title: 'Call with Joey about the pilot price' },
  ] }) as any;
  assert.equal(r.result, 'done_with_changes');
  const day = store.days.get('2026-12-09')!;
  assert.deepEqual(day.blocks![0], { kind: 'busy', from: '10:00', to: '11:00' });
  assert.equal(day.blocks![1].title, 'Call with Joey about the pilot price');
  assert.match(r.changes[0].why, /not a meeting toward the aim/);
});

test('when nobody can check a meeting, it is kept as busy time: privacy wins', async () => {
  const reviewer = new FakeReviewer({ haiku: () => new Error('down'), opus: () => new Error('down') });
  const { svc, store, log } = setup({ jev: new FakeJev(() => no(0.5)), reviewer });
  const r = await svc.describeWeek({ blocks: [{ days: ['thu'], kind: 'aim_meeting', from: '16:00', to: '16:30', title: 'Call with Prisma' }] }) as any;
  assert.equal(r.result, 'done_with_changes');
  assert.equal(store.week!.blocks[0].kind, 'busy');
  assert.equal(store.week!.blocks[0].title, undefined);
  assert.equal(log.records[0].degraded, true);
});

test('with no aim, a meeting toward the aim is kept as busy, without a model call', async () => {
  const jev = new FakeJev(() => yes());
  const { svc, store } = setup({ aim: null, jev });
  await svc.describeWeek({ blocks: [{ days: ['thu'], kind: 'aim_meeting', from: '16:00', to: '16:30', title: 'Call with Prisma' }] });
  assert.equal(store.week!.blocks[0].kind, 'busy');
  assert.equal(jev.calls.length, 0);
});

test('shape code checks: times, days, a title for aim meetings, a limit on blocks', async () => {
  const { svc, store } = setup();
  const bad = async (blocks: any[]) => (await svc.describeWeek({ blocks }) as any);
  assert.equal((await bad([{ days: ['mon'], kind: 'busy', from: '13:00', to: '09:00' }])).requests[0].field, 'blocks[0]');
  assert.equal((await bad([{ days: ['mon'], kind: 'busy', from: '25:00', to: '26:00' }])).result, 'needs_changes');
  assert.equal((await bad([{ days: [], kind: 'busy', from: '09:00', to: '10:00' }])).requests[0].field, 'blocks[0].days');
  assert.equal((await bad([{ days: ['mon'], kind: 'aim_meeting', from: '09:00', to: '10:00' }])).requests[0].field, 'blocks[0].title');
  assert.equal((await bad(Array.from({ length: 41 }, () => ({ days: ['mon'], kind: 'busy', from: '09:00', to: '10:00' })))).result, 'needs_changes');
  assert.equal(store.week, null);
});

test('describe_day: a level alone, today or up to 14 days ahead, never the past', async () => {
  const { svc, store } = setup();
  const r = await svc.describeDay({ level: 'none' }) as any;
  assert.equal(r.result, 'done');
  assert.deepEqual(store.days.get('2026-12-09')!.level, 'none');
  assert.equal((await svc.describeDay({ date: '2026-12-08', level: 'lighter' })).result, 'needs_changes');
  assert.equal((await svc.describeDay({ date: '2027-01-30', level: 'lighter' })).result, 'needs_changes');
  assert.equal((await svc.describeDay({ date: '2026-12-10' })).result, 'needs_changes', 'nothing to change');
});
