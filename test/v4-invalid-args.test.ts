import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildV4Server } from '../src/v4/http.js';
import { setup, sureJev } from './v4-fakes.js';

async function connect() {
  const s = setup({ jev: sureJev() });
  const server = buildV4Server(s.svc, 'test');
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 't', version: '1' });
  await client.connect(b);
  return client;
}
const body = (r: any) => JSON.parse(r.content[0].text);

test('wrong arguments come back in the envelope (needs_changes with requests), not as a bare -32602 text', async () => {
  const c = await connect();
  const r = await c.callTool({ name: 'list_entries', arguments: { from: 'not-a-date' } }) as any;
  assert.equal(r.isError, true);
  const b = body(r);
  assert.equal(b.result, 'needs_changes');
  assert.equal(b.code, 'invalid_arguments');
  assert.equal(b.requests[0].field, 'from');
  assert.match(b.speak, /nothing changed/);
  // The session goes on.
  assert.equal(body(await c.callTool({ name: 'get_settings', arguments: {} })).result, 'done');
});

test('an old server\'s argument name is named: send id, not itemId; unknown extra fields are ignored', async () => {
  const c = await connect();
  const b = body(await c.callTool({ name: 'edit_plan_item', arguments: { itemId: 'abc', done: true } }));
  assert.equal(b.result, 'needs_changes');
  assert.match(b.requests[0].problem, /Send id, not itemId/);
  const ok = await c.callTool({ name: 'get_settings', arguments: { extra: 1 } }) as any;
  assert.notEqual(ok.isError, true);
  assert.equal(body(ok).result, 'done');
});
