/**
 * What every model call of AimYear's review receives, captured from the real code with fakes
 * (no network, no Firestore, no person's data). Writes rules/gate-map.json and the diagram
 * rules/gate-map.html (from the template scripts/gate-map.html). `npm run gate-map`.
 *
 * For each kind of write, JEV is made unsure on purpose so the write goes on to Claude Haiku,
 * and Haiku says "unsure" so it goes on to the strongest model: that way one run shows what
 * all three levels receive. The reasoned answers (the verdict, placing an idea, replacing a
 * stopped step) are captured the same way.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Answer, Decider, Decision, Questions } from '../src/v4/gate/jev.js';
import type { ModelAnswer, ModelCall, Reviewer } from '../src/v4/gate/claude.js';
import { rules } from '../src/v4/rules.js';
import { surfaceDocV4 } from '../src/v4/surface.js';
import { V4Plans } from '../src/v4/plan.js';
import { NOW, setup } from '../test/v4-fakes.js';
import type { Path } from '../src/v4/types.js';

type Captured = { jev?: unknown; haiku?: unknown; opus?: unknown; reasoned?: unknown[] };
let cur: Captured = {};

class RecJev implements Decider {
  model = 'jev (TypeSafe classifier)';
  async decide(state: string | Record<string, unknown>, questions: Questions): Promise<Decision> {
    // As the adapter sends it (src/v4/gate/jev.ts): a yes/no question goes as "noul".
    cur.jev = { model: '<TYPESAFE_MODEL>', state, questions: Object.fromEntries(Object.entries(questions).map(([id, q]) => [id, q.type === 'boolean' ? { type: 'noul', instructions: q.instructions, criteria: q.criteria } : q])) };
    const unsure: Answer = { answer: true, probabilities: { true: 0.6, false: 0.4 }, confidence: 0.6 };
    return { model: this.model, answers: Object.fromEntries(Object.keys(questions).map(k => [k, unsure])) } as Decision;
  }
}

class RecReviewer implements Reviewer {
  async call(c: ModelCall): Promise<ModelAnswer> {
    const rec = { system: c.system, extra: c.extra ?? null, input: c.input, schema: c.schema };
    const isGate = typeof c.system === 'string' && c.system.startsWith("You are AimYear's reviewer");
    if (!isGate) (cur.reasoned ??= []).push({ tier: c.tier, ...rec });
    else cur[c.tier] = rec;
    const json = isGate
      ? { decision: c.tier === 'haiku' ? 'unsure' : 'accept', answers: [], rationale: '', requests: [], reason: '', belongs: '', rewrite: [], broken_rules: [] }
      : {};
    return { json, model: c.tier === 'haiku' ? 'claude-haiku-5-5' : 'claude-opus-5-5', input_tokens: 0, output_tokens: 0 };
  }
}

const stage = (id: string, title: string, status: 'doing' | 'todo', due: string | null) => ({ id, track: null, title, kind: 'steps' as const, metric: null, target: null, value: null, due, status, done_note: null, stop_reason: null, ended_at: null });
const step = (id: string, st: string, title: string, hard: boolean | null) => ({ id, stage: st, title, status: 'todo' as const, hard, done_note: null, stop_reason: null, replaced_by: null, ended_at: null });
const PATH: Path = {
  tracks: [],
  stages: [stage('pro', 'Pro sellable in the stores', 'doing', '2026-12-15'), stage('dec', 'December launch', 'todo', '2026-12-31')],
  steps: [step('ms', 'pro', 'Submit the v4 app to both stores', true), step('rl', 'dec', 'Post the "missed Tuesday" reel', true), step('bs', 'dec', 'Post the launch on Bluesky and WIP', true)],
  updated_at: '',
};

async function main() {
  const out: Record<string, Captured & { tool: string; call: unknown }> = {};
  const fresh = () => {
    const s = setup({ jev: new RecJev(), reviewer: new RecReviewer(), isPro: true });
    s.store.path = structuredClone(PATH);
    return s;
  };
  const run = async (id: string, tool: string, call: unknown, f: (s: ReturnType<typeof fresh>) => Promise<unknown>) => {
    const s = fresh();
    cur = {};
    await f(s);
    out[id] = { tool, call, ...cur };
  };

  const entry = { what: 'Recorded 2 app videos for the launch; nothing published yet' };
  await run('entry', 'add_entry', entry, s => s.svc.addEntry(entry));
  const stop = { what: 'Sent the build to App Review; waiting for the answer' };
  await run('stop_work', 'stop_work', stop, async s => { await s.svc.startWork({ what: 'Store submission' }); s.setNow(new Date(NOW.getTime() + 40 * 60_000)); return s.svc.stopWork(stop); });
  const aim = { title: 'Earn more from my own projects', metric: 'dollars a month', baseline: 0, target: 1000, deadline: '2026-12-31' };
  await run('aim', 'set_aim', aim, s => { s.store.aim = null; return s.svc.setAim(aim as never); });
  const path = { stages: [{ id: 'pro', title: 'Pro sellable in the stores', steps: [{ id: 'ms', title: 'Submit the v4 app to both stores' }, { title: 'Ask 5 testers for a store review' }] }, { id: 'dec', title: 'December launch', steps: [{ id: 'rl', title: 'Post the "missed Tuesday" reel' }, { id: 'bs', title: 'Post the launch on Bluesky and WIP' }] }] };
  await run('path', 'set_path', path, s => s.svc.setPath(path));
  const edit = { id: 'ms', status: 'done' as const, done_note: 'Both builds are in review; Apple asked for a demo account' };
  await run('step_edit', 'edit_step', edit, s => s.svc.editStep(edit));
  const memory = { text: 'Insist (getinsist.com) has virtue levels with progress bars; could inspire honest counts in AimYear' };
  await run('memory', 'remember', memory, s => s.svc.remember(memory));
  const plan = { items: [{ title: 'Answer Apple about the demo account', main: true }, { title: 'Paid work for the client' }] };
  await run('plan', 'set_plan', plan, s => new V4Plans(s.svc).setPlan(plan));
  const routines = { routines: [{ title: 'One Reddit comment in r/ClaudeCode', days: [1, 2, 3, 4, 5] }, { title: 'Workout', days: [2, 4] }] };
  await run('routines', 'set_routines', routines, s => new V4Plans(s.svc).setRoutines(routines as never));
  const week = { blocks: [{ days: ['mon', 'tue', 'wed', 'thu', 'fri'] as never, from: '09:00', to: '13:00', kind: 'busy' as never, title: 'Client work' }, { days: ['wed'] as never, from: '16:00', to: '16:30', kind: 'aim_meeting' as never, title: 'Call with a company about a pilot' }] };
  await run('shape', 'describe_week', week, s => s.svc.describeWeek(week as never));
  const stopStep = { id: 'bs', status: 'stopped' as const, stop_reason: 'Bluesky brought no visits in 3 weeks' };
  await run('replace_stopped', 'edit_step (stopped)', stopStep, s => s.svc.editStep(stopStep));
  const review = { period: 'week' as const };
  await run('verdict', 'get_review', review, async s => {
    await s.svc.addEntry({ what: 'Recorded 2 app videos for the launch; nothing published yet' });
    cur = {};
    return s.svc.getReview(review);
  });

  // What the person's own AI receives from AimYear on connecting: the instructions and each tool's description.
  const { init, doc } = await surfaceDocV4();
  const tools = Object.fromEntries((doc.tools ?? []).map((t: Record<string, unknown>) => [t.name as string, { description: t.description, input: t.inputSchema }]));
  const rb = rules();
  // The rules file goes once; every system text that holds it says {{RULES}} in its place.
  const dedupe = (o: unknown): unknown => JSON.parse(JSON.stringify(o, (_k, v) => typeof v === 'string' && v.includes(rb.text) ? v.split(rb.text).join('{{RULES}}') : v));
  const data = {
    rules_version: rb.settings.version, generated_from: 'scripts/gate-map.ts',
    jev_min_confidence: rb.settings.jev_min_confidence,
    rules_text: rb.text,
    code_rules: [...rb.rules.values()].filter(r => r.level === 'code').map(r => ({ id: r.id, when: r.when, text: r.text })),
    agent: { instructions: init.instructions ?? '', tools },
    scenarios: dedupe(out),
  };
  const json = JSON.stringify(data);
  writeFileSync(fileURLToPath(new URL('../rules/gate-map.json', import.meta.url)), JSON.stringify(data, null, 1));
  const tpl = readFileSync(fileURLToPath(new URL('./gate-map.html', import.meta.url)), 'utf8');
  writeFileSync(fileURLToPath(new URL('../rules/gate-map.html', import.meta.url)), tpl.replace('/*DATA*/null', () => json.replace(/</g, '\\u003c')));
  for (const [k, v] of Object.entries(out)) console.log(k.padEnd(16), 'jev', v.jev ? 'y' : '-', 'haiku', v.haiku ? 'y' : '-', 'opus', v.opus ? 'y' : '-', 'reasoned', (v.reasoned ?? []).length);
  console.log(`rules/gate-map.html: rules ${rb.settings.version}, ${Math.round(json.length / 1024)} KB of data`);
}
main().catch(e => { console.error(e); process.exit(1); });
