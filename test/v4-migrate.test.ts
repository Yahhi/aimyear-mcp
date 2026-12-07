import { test } from 'node:test';
import assert from 'node:assert/strict';
import { counts, migrateUser, type OldData } from '../src/v4/migrate.js';

const OLD: OldData = {
  goal: {
    title: '15 paying customers', kind: 'count', area: 'money', why: 'freedom', metric: 'paying customers', baseline: 0, target: 15, deadline: '2027-06-30',
    baselineHistory: [{ value: 0, date: '2026-09-01' }, { value: 2, date: '2026-10-15' }, { value: 3, date: '2026-11-20' }],
    levers: [{ id: 'l1', name: 'Outreach', kind: 'hard', examples: [], match: { repos: [], keywords: ['email'] } }, { id: 'l2', name: 'Build', kind: 'comfortable', examples: [], match: { repos: [], keywords: [] } }],
    projects: [{ id: 'p1', name: 'Worklore', area: 'work', match: { repos: [], keywords: [] }, public: true, wipHashtag: 'worklore' }],
    createdAt: '2026-09-01T10:00:00Z', updatedAt: '2026-11-20T10:00:00Z',
  },
  path: {
    tracks: [{ id: 't1', title: 'Direct sales', reach: '15 from outreach' }],
    milestones: [
      { id: 'm1', title: 'Pro sellable', metric: '', target: 0, due: '2026-10-01', status: 'done', createdAt: '', doneAt: '2026-10-02T10:00:00Z', trackId: 't1' },
      { id: 'm2', title: '10 conversations', kind: 'count', metric: 'conversations', target: 10, due: '2026-12-31', status: 'doing', createdAt: '', progress: [{ value: 4, date: '2026-11-01' }, { value: 9, date: '2026-12-01' }], trackId: 't1' },
      { id: 'm3', title: 'Old idea', metric: '', target: 0, due: '', status: 'retired', createdAt: '', doneAt: '2026-11-05T10:00:00Z' },
    ],
    steps: [
      { id: 's2', milestoneId: 'm2', title: 'Email 10 founders', leverId: 'l1', estimateMin: 60, order: 2, status: 'todo' },
      { id: 's1', milestoneId: 'm1', title: 'Ship the paywall', leverId: 'l2', estimateMin: 60, order: 1, status: 'done', doneAt: '2026-09-30T10:00:00Z' },
      { id: 's9', milestoneId: 'gone', title: 'Orphan', estimateMin: 10, order: 3, status: 'todo' },
    ],
  },
  profile: { timezone: 'Europe/Madrid', tracking: 'moves', weeklyTarget: 5, weeklyReviewEmail: false, postTo: ['wip'] },
  routines: [{ id: 'r1', title: 'Talk to one person on Reddit', area: 'work', leverId: 'l1', days: [1, 2, 3, 4, 5], estimateMin: 10, minimum: 'read one thread', since: '2026-10-01' }],
  sessions: [
    { id: 'se1', start: '2026-12-01T23:30:00Z', end: '2026-12-02T00:30:00Z', source: 'agent', weight: 1, workplace: 'desktop', area: 'work', stepId: 's2', task: 'Outreach', notes: [], classification: 'goal_hard', verdictAtStart: 'ok', summary: 'emailed 4 founders, 1 replied' } as any,
    { id: 'se2', start: '2026-12-03T10:00:00Z', end: '2026-12-03T10:01:00Z', source: 'agent', weight: 1, workplace: 'desktop', area: 'work', task: 'oops', notes: [], classification: 'life', verdictAtStart: 'ok' } as any,
    { id: 'se3', start: '2026-12-04T10:00:00Z', source: 'agent', weight: 1, workplace: 'desktop', area: 'work', task: 'running', notes: [], classification: 'life', verdictAtStart: 'ok' } as any,
    { id: 'se4', start: '2026-12-05T10:00:00Z', end: '2026-12-05T11:00:00Z', source: 'manual', weight: 1, workplace: 'desktop', area: 'work', projectId: 'p1', task: 'Worklore story', notes: [], classification: 'other_project', verdictAtStart: 'ok', summary: 'Closed when the timer stopped.' } as any,
  ],
  moves: [{ id: 'mv1', date: '2026-12-06', at: '2026-12-06T09:00:00Z', task: 'Fixed the signup text', area: 'work', classification: 'goal_comfortable', source: 'agent', createdAt: '2026-12-06T09:00:00Z' }],
  vault: [{ id: 'v1', kind: 'idea', text: 'A referral offer', milestoneId: 'm2', trackId: 't1', fit: 'for the first buyers', placedBy: 'ai', status: 'planned', stepId: 's2', createdAt: '2026-11-01T10:00:00Z', updatedAt: '2026-11-01T10:00:00Z' }],
};

test('migration: aim, path, record, routines, settings and vault map to v4 without inventing moves', () => {
  const d = migrateUser(OLD, { defaultTz: 'UTC', now: new Date('2026-12-07T12:00:00Z') });
  assert.deepEqual([d.aim!.baseline, d.aim!.value, d.aim!.target], [0, 3, 15]);
  assert.equal((d.aim as any).levers, undefined, 'levers become none');
  assert.deepEqual(d.progress.filter(p => p.target === 'aim').map(p => [p.date, p.value]), [['2026-10-15', 2], ['2026-11-20', 3]]);
  assert.deepEqual(d.path.stages.map(s => [s.id, s.status, s.value]), [['m1', 'done', null], ['m2', 'doing', 9], ['m3', 'stopped', null]]);
  assert.match(d.path.stages[2].stop_reason!, /retired in the old AimYear/);
  assert.deepEqual(d.path.steps.map(s => [s.id, s.status, s.hard, s.ended_at]), [['s1', 'done', false, '2026-09-30T10:00:00Z'], ['s2', 'todo', true, null]]);
  const se1 = d.entries.find(e => e.id === 'se1')!;
  assert.deepEqual([se1.date, se1.minutes, se1.toward_aim, se1.hard, se1.step, se1.what], ['2026-12-02', 60, true, true, 's2', 'Outreach: emailed 4 founders, 1 replied']);
  const se4 = d.entries.find(e => e.id === 'se4')!;
  assert.deepEqual([se4.what, se4.toward_aim, se4.project, se4.source], ['Worklore story', false, 'Worklore', 'added']);
  assert.deepEqual(d.entries.find(e => e.id === 'mv1')!.minutes, null);
  assert.equal(d.entries.filter(e => e.step === 's1').length, 0, 'a done step makes no new entry');
  assert.deepEqual(d.settings.public_work, { aim: false, aim_hashtag: null, projects: [{ name: 'Worklore', hashtag: 'worklore' }] });
  assert.deepEqual([d.settings.tracking, d.settings.weekly_target, d.settings.weekly_review_email, d.settings.timezone], ['moves', 5, false, 'Europe/Madrid']);
  assert.deepEqual(d.routines[0], { id: 'r1', title: 'Talk to one person on Reddit', minimum: 'read one thread', days: [1, 2, 3, 4, 5], per_week: null, area: 'work', toward_aim: true });
  assert.deepEqual([d.vault[0].status, d.vault[0].stage, d.vault[0].step], ['taken', 'm2', 's2']);
  const c = counts(d);
  assert.deepEqual([c.entries, c.entries_sessions, c.skipped_sessions_running, c.skipped_sessions_short, c.skipped_steps_without_stage], [3, 2, 1, 1, 1]);
  assert.ok(!JSON.stringify(c).includes('founders'), 'counts carry no words');
});
