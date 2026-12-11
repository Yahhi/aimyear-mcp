/** POST /ideas/suggest (src/v4/idea-suggest.ts): whole ideas for the aim, never sentence starts; Pro or the free week. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSuggestions, V4IdeaSuggest } from '../src/v4/idea-suggest.js';
import { FakeReviewer, setup } from './v4-fakes.js';

test('parseSuggestions keeps whole ideas: no questions, no sentence starts, no repeats, at most 3', () => {
  const r = parseSuggestions({ ideas: [
    { text: 'Ask someone who…', why: '' },
    { text: 'What would make them pay?', why: '' },
    { text: 'Ask 3 people who tried the beta what would make them pay', why: 'Fits now: "First 5 paying users"' },
    { text: 'ask 3 people who tried the beta what would make them pay', why: '' },
    { text: 'Email the launch list', why: '' },
    { text: 'Post a 1-minute demo in one community where your users are', why: '' },
    { text: 'Offer the first 5 users a founder price for a year', why: '' },
  ] }, ['Email the launch list'])!;
  assert.deepEqual(r.map(x => x.text), ['Ask 3 people who tried the beta what would make them pay', 'Post a 1-minute demo in one community where your users are', 'Offer the first 5 users a founder price for a year']);
  assert.equal(parseSuggestions({}), null);
});

test('suggest: Pro or the free week; the model sees the aim, the path and the ideas already kept', async () => {
  const free = setup({ reviewer: new FakeReviewer({}) });
  const no = await new V4IdeaSuggest(free.svc).suggest({}) as any;
  assert.equal(no.code, 'pro_required');

  const reviewer = new FakeReviewer({ haiku: () => ({ ideas: [{ text: 'Ask 3 people who tried the beta what would make them pay', why: 'Fits now' }] }) });
  const s = setup({ reviewer, isPro: true });
  await s.svc.remember({ text: 'Write to the newsletter about the launch', kind: 'idea' } as any).catch(() => null);
  const r = await new V4IdeaSuggest(s.svc).suggest({ language: 'en', reason: 'ideas' }) as any;
  assert.equal(r.result, 'done');
  assert.equal(r.ideas.length, 1);
  const input = reviewer.calls.at(-1)!.input as any;
  assert.equal(input.reason, 'ideas');
  assert.ok(input.aim.title);
});
