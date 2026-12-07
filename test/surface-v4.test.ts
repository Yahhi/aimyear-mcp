import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sha256, surfaceDoc, surfaceV4 } from '../src/v4/surface.js';

test('mcp-surface/1: the spec\'s test vectors hash as published', () => {
  const v1 = surfaceDoc({ protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'exemplo', version: '9.9.9' } },
    [{ name: 'b_tool', inputSchema: { type: 'object', required: ['z', 'a'] } }, { name: 'B_tool', inputSchema: { type: 'object' } }, { name: 'a_tool', description: 'Ç', inputSchema: { type: 'object' } }], [], null, null);
  assert.equal(sha256(v1), '06c6e65c1e1a1e00d7659498e41bb0cd2fe76fe5248f3a92d2d05ddfc01351d8');
  const v2 = surfaceDoc({ protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'exemplo', version: '1.0.0' } },
    [{ name: 'por_ano', inputSchema: { type: 'object', properties: { 10: { type: 'string' }, 9: { type: 'string' }, a: { type: 'string' } } } }], null, null, null);
  assert.equal(sha256(v2), 'c7255a44a9d70ea6417ae2757c0530895b628551c3ae9fbfc440878a375539b1');
});

test('the v4 surface matches surface-v4.lock.json: a changed surface needs a new V4_VERSION', async () => {
  const lock = JSON.parse(readFileSync(new URL('../surface-v4.lock.json', import.meta.url), 'utf8'));
  const now = await surfaceV4();
  if (now.sha256 !== lock.sha256) {
    assert.notEqual(now.version, lock.version, 'the v4 tools, prompts, resources or instructions changed: bump V4_VERSION in src/v4/http.ts, then run npm run surface-lock-v4');
    assert.fail(`V4_VERSION is now ${now.version}: run npm run surface-lock-v4 to record the new surface`);
  }
  assert.equal(now.version, lock.version, 'V4_VERSION changed without a surface change: run npm run surface-lock-v4');
  assert.match(now.version, /^\d+\.\d+\.\d+$/, 'a release version, not a prerelease (a prerelease sorts below its release in the Registry)');
});
