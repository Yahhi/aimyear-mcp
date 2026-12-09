/**
 * rules/by-situation.md: the rules file read by situation, generated from rules/aimyear-rules.md
 * with the same rulesFor() the gate uses, so what a person reads is what Claude Haiku receives.
 * `npm run rules-doc` writes it; test/v4-rules.test.ts fails when it is out of date.
 */
import { rulesFor, situationNotes, SITUATIONS, type RuleBook, type Situation } from './rules.js';

export const SITUATION_INFO: Record<Situation, { title: string; writes: string }> = {
  entry: { title: 'Recording work', writes: 'add_entry, stop_work, start_work, edit_entry' },
  aim: { title: 'Setting the aim', writes: 'set_aim' },
  path: { title: 'The path, its stages and steps', writes: 'set_path, edit_step, edit_stage; the proposal that replaces a stopped step' },
  progress: { title: 'Recording a number', writes: 'record_progress' },
  vault: { title: 'The aim vault', writes: 'remember, edit_memory; placing an idea; cleaning a spoken idea' },
  plan: { title: 'The day plan', writes: 'set_plan' },
  routines: { title: 'Routines', writes: 'set_routines' },
  shape: { title: "The week's shape", writes: 'describe_week, describe_day' },
  settings: { title: 'Settings', writes: 'set_settings' },
  verdict: { title: 'The review and what to push first', writes: 'get_review, the verdict in get_brief' },
};

export function rulesBySituation(rb: RuleBook): string {
  const whole = rb.text.length;
  const out: string[] = [
    '# AimYear rules, by situation',
    '',
    'Generated from rules/aimyear-rules.md by `npm run rules-doc`. Do not edit: change the rules file',
    `and run it again. Rules version ${rb.settings.version}.`,
    '',
    'The reviewer reads the rules progressively. Claude Haiku, which judges most writes, receives',
    'the rules of the write\'s situation in full (a rule\'s `when:` line says which situations it is',
    'for), and every other rule by its id and first line, so it knows they exist. When one of',
    'those decides the write, it answers "unsure" and the strongest model judges with the whole',
    'file. Before the rules, the code points to what is special about this write (the situation',
    'notes below each heading).',
    '',
    '| Situation | Tools | Rules in full | Other rules listed | Size (whole file = 100%) |',
    '|---|---|---|---|---|',
  ];
  const sections: string[] = [];
  for (const s of SITUATIONS) {
    const r = rulesFor(rb, s);
    const info = SITUATION_INFO[s];
    out.push(`| ${info.title} (\`${s}\`) | ${info.writes} | ${r.full.length} | ${r.listed.length} | ${Math.round((100 * r.text.length) / whole)}% |`);
    const notes = situationNotes(s, 'all');
    sections.push([
      `# ${info.title} (\`${s}\`)`,
      '',
      `Tools: ${info.writes}. In full: ${r.full.join(', ')}.`,
      ...(notes.length ? ['', 'Situation notes the code adds when they hold:', '', ...notes.map(n => `- ${n}`)] : []),
      '',
      r.text.replace(/^(#{2,3}) /gm, '#$1 '),
    ].join('\n'));
  }
  return [...out, '', ...sections.flatMap(x => [x, '']), ''].join('\n').replace(/\n{3,}/g, '\n\n');
}
