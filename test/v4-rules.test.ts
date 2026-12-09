/** The rules file, the envelope, the JEV adapter, the Claude access check and the Pro line. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parseRules, rules, RULES_PATH } from '../src/v4/rules.js';
import { done, needsChanges, refused, saved } from '../src/v4/envelope.js';
import { jevFromEnv, TypeSafeDecider } from '../src/v4/gate/jev.js';
import { claudeReviewerFromEnv, costOf, MODELS } from '../src/v4/gate/claude.js';
import { reasoned } from '../src/v4/pro-line.js';
import { resolveStyle } from '../src/v4/styles.js';

const srcFiles = (dir: string): string[] => readdirSync(dir).flatMap(f => statSync(join(dir, f)).isDirectory() ? srcFiles(join(dir, f)) : f.endsWith('.ts') ? [join(dir, f)] : []);

test('the rules file parses: settings, rule ids, levels, JEV questions', () => {
  const rb = rules();
  assert.match(rb.version, /^2026-12-08\.3\+[0-9a-f]{8}$/);
  assert.equal(rb.settings.min_session_minutes, 2);
  assert.equal(rb.settings.weekly_target_default, 4);
  assert.ok(rb.rules.size >= 25);
  for (const id of ['method.one_aim', 'method.hard_first', 'method.weekly_target', 'method.preconditions', 'method.big_aim', 'method.honest_record']) assert.ok(rb.rules.has(id), id);
  for (const r of rb.rules.values()) if (r.level === 'jev' && r.id !== 'entry.step' && r.id !== 'vault.kind') assert.ok(r.ask, `${r.id} is a JEV rule with no question`);
  assert.equal(rb.rule('entry.concrete').adjustable, 'threshold');
  assert.throws(() => rb.rule('entry.nope'), /no rule entry\.nope/);
});

test('every rule id the v4 code cites is in the rules file', () => {
  const rb = rules();
  const dir = join(RULES_PATH, '../../src/v4');
  const cited = new Set<string>();
  for (const f of srcFiles(dir)) for (const m of readFileSync(f, 'utf8').matchAll(/'((?:method|entry|timer|shape|settings|count|answer)\.[a-z_]+)'/g)) cited.add(m[1]);
  assert.ok(cited.size >= 10);
  for (const id of cited) assert.ok(rb.rules.has(id), `src/v4 cites ${id}, which rules/aimyear-rules.md does not have`);
});

test('the parser refuses a broken file instead of starting with half the rules', () => {
  assert.throws(() => parseRules('# no settings'), /settings block/);
  const head = '---\nversion: 1\njev_min_confidence: 0.8\nmin_session_minutes: 2\nmax_entry_minutes: 9\nmin_entry_chars: 1\nmax_entry_chars: 9\nweekly_target_default: 4\nweekly_target_min: 1\nweekly_target_max: 7\naim_horizon_days: 366\nmax_tracks: 3\nmax_stages_per_track: 6\nmax_steps_per_stage: 20\nnot_working_weeks: 3\nbehind_margin: 0.1\n---\n';
  assert.throws(() => parseRules(`${head}### a.b\nlevel: sometimes\nadjustable: no\n\nx`), /level must be/);
  assert.throws(() => parseRules(`${head}### a.b\nlevel: jev\nadjustable: no\nask: boolean\n\nx`), /needs yes: and no:/);
  assert.throws(() => parseRules(`${head}### a.b\nlevel: code\nadjustable: no\nwhen: entry\n\nx\n### a.b\nlevel: code\nadjustable: no\nwhen: entry\n\ny`), /duplicate/);
  assert.throws(() => parseRules(`${head}### a.b\nlevel: code\nadjustable: no\n\nx`), /when: is missing/);
  assert.throws(() => parseRules(`${head}### a.b\nlevel: code\nadjustable: no\nwhen: lunch\n\nx`), /unknown situation/);
  const ok = parseRules(`${head}### a.b\nlevel: code\nadjustable: no\nwhen: always\n\nThe text.\n\n## Next section\n`);
  assert.equal(ok.rule('a.b').text, 'The text.');
});

test('the envelope: four results, each with speak', () => {
  assert.deepEqual(done('ok', { x: 1 }), { result: 'done', speak: 'ok', x: 1 });
  const w = saved('Saved.', [{ field: 'minutes', from: 3, to: null, why: 'No minutes in moves mode.' }], { y: 2 }) as any;
  assert.equal(w.result, 'done_with_changes');
  assert.equal(w.speak, 'Saved. No minutes in moves mode.');
  assert.equal(saved('Saved.', [], {}).result, 'done');
  const n = needsChanges([{ field: 'what', problem: 'Say what changed.', example: 'sent 3 offers' }]) as any;
  assert.equal(n.result, 'needs_changes');
  assert.match(n.speak, /Not saved yet: Say what changed\./);
  const r = refused('Not about the aim.', { belongs: 'your project docs' }) as any;
  assert.equal(r.speak, 'Not about the aim. It belongs in your project docs.');
});

test('JEV adapter: the HearBack shapes, yes/no as "noul", one retry on 5xx, none on 4xx, no body in errors', async () => {
  const sent: any[] = [];
  let status = [503, 200];
  const fake = (async (_url: string, init: any) => {
    sent.push(JSON.parse(init.body));
    const s = status.shift()!;
    if (s !== 200) return new Response('the person\'s words echoed', { status: s });
    return new Response(JSON.stringify({ model: 'jev-latest', answers: { a: { noul: 0.9 }, b: { choice: 's2', probabilities: { s2: 0.8, none: 0.2 }, confidence: 0.8 } } }), { status: 200 });
  }) as typeof fetch;
  const d = new TypeSafeDecider({ apiKey: 'k', fetch: fake });
  const out = await d.decide({ x: 1 }, { a: { type: 'boolean', instructions: 'i', criteria: { true: 'y', false: 'n' } }, b: { type: 'choice', instructions: 'j', criteria: { s2: 'step', none: 'none' } } });
  assert.equal(sent.length, 2);
  assert.equal(sent[0].model, 'jev-latest');
  assert.equal(sent[0].questions.a.type, 'noul');
  assert.equal(out.answers.a.answer, true);
  assert.equal(out.answers.a.confidence, 0.9);
  assert.equal(out.answers.b.answer, 's2');
  status = [400];
  await assert.rejects(() => d.decide('s', { a: { type: 'boolean', instructions: 'i', criteria: { true: 'y', false: 'n' } } }), (e: Error) => e.message === 'typesafe 400');
});

test('JEV and Claude are off without their configuration; the JEV model is configurable', () => {
  assert.equal(jevFromEnv({}), null);
  assert.equal(jevFromEnv({ TYPESAFE_API_KEY: '  ' }), null);
  assert.equal(jevFromEnv({ TYPESAFE_API_KEY: 'k' })!.model, 'jev-latest');
  assert.equal(jevFromEnv({ TYPESAFE_API_KEY: 'k', TYPESAFE_MODEL: 'jev-preview' })!.model, 'jev-preview');
  assert.equal(claudeReviewerFromEnv({ ANTHROPIC_API_KEY: 'sk-ant-not-real' }), null, 'an API key alone does nothing: only federation');
  assert.equal(typeof claudeReviewerFromEnv({ ANTHROPIC_FEDERATION_RULE_ID: 'fdrl_x', ANTHROPIC_ORGANIZATION_ID: 'org_x' })?.call, 'function');
  assert.deepEqual(MODELS, { haiku: 'claude-haiku-5-5', opus: 'claude-opus-5-5' });
  assert.equal(costOf('claude-opus-5-5', 1_000_000, 1_000_000), 24);
});

test('the Pro line: a reasoned answer is built only for Pro; a failing check is not Pro', async () => {
  let built = 0;
  const build = async () => { built++; return 'verdict'; };
  assert.deepEqual(await reasoned(async () => true, 'u', 'verdict', build), { available: true, value: 'verdict' });
  assert.deepEqual(await reasoned(async () => false, 'u', 'verdict', build), { available: false, pro_required: true, feature: 'verdict' });
  assert.deepEqual(await reasoned(async () => { throw new Error('rc down'); }, 'u', 'push_first', build), { available: false, pro_required: true, feature: 'push_first' });
  assert.equal(built, 1);
});

test('styles: off by default, a version mismatch or a threshold that would switch the gate off is ignored', async () => {
  const rb = rules();
  const src = { get: async (id: string) => id === 's' ? { id: 's', version: 1, name: 'S', jev_min_confidence: 0.1, model_addition: 'add' } : null };
  assert.equal(await resolveStyle({ id: 's', version: 1 }, src, rb, false), null);
  assert.equal(await resolveStyle({ id: 's', version: 2 }, src, rb, true), null);
  const r = await resolveStyle({ id: 's', version: 1 }, src, rb, true);
  assert.equal(r!.jev_min_confidence, undefined);
  assert.equal(r!.model_addition, 'add');
});

test('progressive disclosure: each situation gets its rules in full, the rest by first line; by-situation.md is current', async () => {
  const { rules, rulesFor, situationNotes, SITUATIONS } = await import('../src/v4/rules.js');
  const { rulesBySituation } = await import('../src/v4/rules-doc.js');
  const rb = rules();
  for (const r of rb.rules.values()) assert.ok(r.when.length, `${r.id} has no when`);
  for (const s of SITUATIONS) {
    const d = rulesFor(rb, s);
    assert.equal(d.full.length + d.listed.length, rb.rules.size, s);
    for (const id of ['answer.envelope', 'answer.no_invented_facts', 'method.thematic']) assert.ok(d.full.includes(id), `${s} misses ${id}`);
    assert.ok(d.text.length < rb.text.length * 0.6, `${s} is not much shorter than the whole file`);
  }
  const e = rulesFor(rb, 'entry');
  for (const id of ['entry.concrete', 'entry.toward_aim', 'entry.hard', 'entry.step', 'method.hard_first']) assert.ok(e.full.includes(id), id);
  assert.ok(e.listed.includes('aim.fields') && e.text.includes('- aim.fields: A count aim has a title'));
  assert.match(e.text, /later stage \(later_stage: true\)/);
  // The verdict section's opening text comes with its rules.
  assert.match(rulesFor(rb, 'verdict').text, /The verdict says whether the way is working/);
  assert.deepEqual(situationNotes('entry', { hasAim: true, openSteps: 3, laterSteps: true, tracking: 'time' }).length, 1);
  assert.deepEqual(situationNotes('entry', { hasAim: true, openSteps: 3, laterSteps: false, tracking: 'time' }), []);
  const { readFileSync } = await import('node:fs');
  assert.equal(readFileSync(new URL('../rules/by-situation.md', import.meta.url), 'utf8'), rulesBySituation(rb), 'run npm run rules-doc');
});
