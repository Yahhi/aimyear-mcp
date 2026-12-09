/** Writes rules/by-situation.md from rules/aimyear-rules.md (src/v4/rules-doc.ts). */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { rules } from '../src/v4/rules.js';
import { rulesBySituation } from '../src/v4/rules-doc.js';

const out = fileURLToPath(new URL('../rules/by-situation.md', import.meta.url));
writeFileSync(out, rulesBySituation(rules()));
console.log(`rules/by-situation.md: rules ${rules().settings.version}`);
