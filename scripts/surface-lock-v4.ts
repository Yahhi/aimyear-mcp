import { writeFileSync } from 'node:fs';
import { surfaceV4 } from '../src/v4/surface.js';
const s = await surfaceV4();
writeFileSync(new URL('../surface-v4.lock.json', import.meta.url), JSON.stringify(s, null, 2) + '\n');
console.log(`surface-v4.lock.json: ${s.version} ${s.sha256.slice(0, 12)} (${s.tools} tools, ${s.prompts} prompts, ${s.resources} resources)`);
