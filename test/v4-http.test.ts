/** The v4 service over HTTP: its own tool surface, the sign-in gate, the envelope through MCP. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createV4App } from '../src/v4/http.js';
import { V4_TOOLS } from '../src/v4/access.js';
import { FirestoreOAuthProvider } from '../src/oauth.js';
import { TOOLS as OLD_TOOLS } from '../src/access.js';
import { call, INIT, rpc } from './helpers.js';
import { setup, sureJev } from './v4-fakes.js';

async function start() {
  const { svc, store } = setup({ jev: sureJev() });
  let server!: Server;
  await new Promise<void>(resolve => {
    const app = createV4App({ tokens: new Map([['tok', 'u1']]), baseUrl: new URL('http://localhost:1'), provider: new FirestoreOAuthProvider(new URL('http://localhost:1/mcp'), {} as any), serviceFor: () => svc });
    server = app.listen(0, () => resolve());
  });
  const url = `http://localhost:${(server.address() as AddressInfo).port}`;
  return { url, store, close: () => new Promise<void>(r => server.close(() => r())) };
}

test('tools/list without a token: exactly the v4 tools, no old names, each described and annotated', async () => {
  const s = await start();
  try {
    const r = await rpc(`${s.url}/mcp`, call(1, 'tools/list'));
    assert.equal(r.status, 200);
    const tools = r.json.result.tools as { name: string; description: string; annotations: any }[];
    assert.deepEqual(tools.map(t => t.name).sort(), Object.keys(V4_TOOLS).sort());
    for (const t of tools) {
      assert.ok(!['add_move', 'start_session', 'get_now', 'add_session'].includes(t.name), `${t.name} is an old name`);
      assert.ok(t.annotations?.title, `${t.name} has no annotations`);
    }
    // Write tools say the model can refuse a well-formed request.
    for (const name of ['add_entry', 'stop_work', 'start_work', 'edit_entry', 'describe_week', 'describe_day', 'set_settings']) {
      assert.match(tools.find(t => t.name === name)!.description, /can still come back as needs_changes .* or refused/, name);
    }
    const init = await rpc(`${s.url}/mcp`, call(2, 'initialize', INIT));
    assert.match(init.json.result.instructions, /Call get_brief first, at the start of every chat/);
    assert.ok(Object.keys(OLD_TOOLS).length > 0);
  } finally { await s.close(); }
});

test('tools/call needs a sign-in; with a token, add_entry answers with the envelope through MCP', async () => {
  const s = await start();
  try {
    const anon = await rpc(`${s.url}/mcp`, call(1, 'tools/call', { name: 'get_brief', arguments: {} }));
    assert.equal(anon.status, 401);
    assert.match(anon.headers.get('www-authenticate') ?? '', /resource_metadata=/);
    const auth = { Authorization: 'Bearer tok' };
    const add = await rpc(`${s.url}/mcp`, call(2, 'tools/call', { name: 'add_entry', arguments: { what: 'Sent the pilot offer to 3 companies; 1 replied' } }), auth);
    const body = JSON.parse(add.json.result.content[0].text);
    assert.equal(body.result, 'done');
    assert.equal(body.entry.toward_aim, true);
    assert.equal(s.store.entries.size, 1);
    const vague = await rpc(`${s.url}/mcp`, call(3, 'tools/call', { name: 'add_entry', arguments: { what: 'x' } }), auth);
    assert.equal(JSON.parse(vague.json.result.content[0].text).result, 'needs_changes');
    assert.notEqual(vague.json.result.isError, true, 'needs_changes is an answer, not a tool failure');
    const brief = await rpc(`${s.url}/mcp`, call(4, 'tools/call', { name: 'get_brief', arguments: {} }), auth);
    assert.match(JSON.parse(brief.json.result.content[0].text).speak, /1 of 4 days toward the aim this week/);
  } finally { await s.close(); }
});

test('health names the version and the rules version', async () => {
  const s = await start();
  try {
    const r = await fetch(`${s.url}/health`).then(x => x.json()) as any;
    assert.equal(r.ok, true);
    assert.match(r.version, /^\d+\.\d+\.\d+$/);
    assert.match(r.rules, /^2026-12-14\.1\+/);
  } finally { await s.close(); }
});

test('the v4 /aim skill: served without sign-in as the "aim" prompt and resource; it names every v4 tool and no old one', async () => {
  const { V4_SKILL } = await import('../src/v4/tools.js');
  for (const name of Object.keys(V4_TOOLS)) assert.match(V4_SKILL, new RegExp(`\\b${name}\\b`), `the skill does not mention ${name}`);
  for (const old of ['get_now', 'add_move', 'add_session', 'start_session', 'stop_session', 'set_goal', 'check_goal_draft', 'set_milestones', 'add_steps', 'get_planning_context', 'summarize_week', 'add_idea']) {
    assert.doesNotMatch(V4_SKILL, new RegExp(`\\b${old}\\b`), `the skill still names the old tool ${old}`);
  }
  const s = await start();
  try {
    const p = await rpc(`${s.url}/mcp`, call(1, 'prompts/get', { name: 'aim' }));
    assert.equal(p.status, 200);
    assert.match(p.json.result.messages[0].content.text, /^Use this method/);
    assert.match(p.json.result.messages[0].content.text, /Start every chat with get_brief/);
    const r = await rpc(`${s.url}/mcp`, call(2, 'resources/read', { uri: 'aimyear://skill/aim' }));
    assert.equal(r.json.result.contents[0].text, V4_SKILL);
  } finally { await s.close(); }
});

test('the web app at app.aimyear.com: preflight answered, CORS on its calls, other sites get no CORS and stay refused', async () => {
  const s = await start();
  try {
    const web = 'https://app.aimyear.com';
    const pre = await fetch(`${s.url}/mcp`, { method: 'OPTIONS', headers: { Origin: web, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization, content-type' } });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), web);
    assert.match(pre.headers.get('access-control-allow-headers') ?? '', /authorization/);
    const brief = await rpc(`${s.url}/mcp`, call(1, 'tools/call', { name: 'get_brief', arguments: {} }), { Authorization: 'Bearer tok', Origin: web });
    assert.equal(brief.status, 200);
    assert.equal(brief.headers.get('access-control-allow-origin'), web);
    // A signed-out call from the web app still carries CORS, so the browser can read the 401.
    const anon = await rpc(`${s.url}/mcp`, call(2, 'tools/call', { name: 'get_brief', arguments: {} }), { Origin: web });
    assert.equal(anon.status, 401);
    assert.equal(anon.headers.get('access-control-allow-origin'), web);
    const evil = await rpc(`${s.url}/mcp`, call(3, 'tools/call', { name: 'get_brief', arguments: {} }), { Authorization: 'Bearer tok', Origin: 'https://evil.example' });
    assert.equal(evil.status, 403);
    assert.equal(evil.headers.get('access-control-allow-origin'), null);
    // claude.ai calls server-side: let in, but no CORS.
    const claude = await rpc(`${s.url}/mcp`, call(4, 'tools/call', { name: 'get_brief', arguments: {} }), { Authorization: 'Bearer tok', Origin: 'https://claude.ai' });
    assert.equal(claude.status, 200);
    assert.equal(claude.headers.get('access-control-allow-origin'), null);
  } finally { await s.close(); }
});
