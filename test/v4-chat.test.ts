/** The app's chat with AimYear: POST /chat (src/v4/chat.ts, docs/app-chat.md). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createV4App } from '../src/v4/http.js';
import { FirestoreOAuthProvider } from '../src/oauth.js';
import { CHAT_SYSTEM, ChatError, readChatBody, V4Chat, type ChatModel, type ChatTurnAnswer, type ChatTurnRequest } from '../src/v4/chat.js';
import { setup, sureJev } from './v4-fakes.js';

/** A model that plays a script: each turn answers with the next list of blocks. */
class ScriptModel implements ChatModel {
  readonly model = 'claude-opus-5-5';
  calls: ChatTurnRequest[] = [];
  constructor(private script: ((r: ChatTurnRequest) => { blocks: any[]; stop?: string })[]) {}
  async turn(r: ChatTurnRequest): Promise<ChatTurnAnswer> {
    this.calls.push(structuredClone(r));
    const step = this.script[this.calls.length - 1];
    if (!step) throw new Error('script ran out');
    const { blocks, stop } = step(r);
    const usesTool = blocks.some(b => b.type === 'tool_use');
    return { content: blocks, stop_reason: stop ?? (usesTool ? 'tool_use' : 'end_turn'), model: this.model, input_tokens: 1000, output_tokens: 100 };
  }
}
const say = (text: string) => () => ({ blocks: [{ type: 'text', text }] });
const use = (name: string, input: Record<string, unknown>, id = `tu_${name}`) => () => ({ blocks: [{ type: 'tool_use', id, name, input }] });
const ask = (text: string, about: unknown = null) => readChatBody({ messages: [{ role: 'person', text }], about });
const lastResults = (m: ScriptModel) => (m.calls[m.calls.length - 1].messages.at(-1)!.content as any[]);

test('readChatBody: checks the messages, keeps a known "about", drops the rest', () => {
  assert.throws(() => readChatBody({}), ChatError);
  assert.throws(() => readChatBody({ messages: [{ role: 'aimyear', text: 'hi' }] }), ChatError);
  assert.throws(() => readChatBody({ messages: [{ role: 'bot', text: 'hi' }] }), ChatError);
  const b = readChatBody({ messages: [{ role: 'person', text: 'why?' }], about: { kind: 'push_first', id: 's1', title: 'Post on Bluesky' }, language: 'en' });
  assert.deepEqual(b.about, { kind: 'push_first', id: 's1', title: 'Post on Bluesky' });
  assert.equal(readChatBody({ messages: [{ role: 'person', text: 'x' }], about: { kind: 'weird', title: 't' } }).about, null);
});

test('chat is Pro: without it the answer is pro_required and the model is never called', async () => {
  const s = setup();
  const m = new ScriptModel([say('hi')]);
  const r = await new V4Chat(s.svc, { model: m, dailyLimit: 40 }).send(ask('why is this in my plan?')) as any;
  assert.deepEqual([r.result, r.code], ['refused', 'pro_required']);
  assert.equal(m.calls.length, 0);
});

test('a "why" question: the model reads the brief through the tools, the answer comes back; nothing changed; cost logged without words', async () => {
  const s = setup({ isPro: true });
  const m = new ScriptModel([use('get_brief', {}), say('It is first because it is the hard step of the December launch.')]);
  const logs: any[] = [];
  const r = await new V4Chat(s.svc, { model: m, dailyLimit: 40, log: l => logs.push(l) }).send(ask('Why is this first?', { kind: 'push_first', id: 'st9', title: 'Post on Bluesky' })) as any;
  assert.equal(r.result, 'done');
  assert.equal(r.speak, 'It is first because it is the hard step of the December launch.');
  assert.equal(r.changed, false);
  assert.deepEqual(r.tools, ['get_brief']);
  // The long-pressed item reaches the model with the question.
  assert.match(m.calls[0].messages[0].content as string, /long-pressed the step AimYear says to push first: "Post on Bluesky" \(id st9\)/);
  // The brief went back as a tool result.
  const res = lastResults(m)[0];
  assert.equal(res.type, 'tool_result');
  assert.match(res.content, /"result":\s*"done"/);
  // Stable prompt and tools, cached; only allowed tools offered, sorted.
  assert.equal(m.calls[0].system[0].text, CHAT_SYSTEM);
  const names = m.calls[0].tools.map(t => t.name);
  assert.deepEqual(names, [...names].sort());
  for (const banned of ['start_work', 'stop_work', 'delete_entry', 'forget', 'delete_agent', 'add_post', 'set_aim']) assert.ok(!names.includes(banned), banned);
  assert.ok(m.calls[0].tools.at(-1)!.cache_control);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].evt, 'v4_chat');
  assert.ok(!JSON.stringify(logs[0]).includes('Bluesky'), 'no words of the person in the log');
});

test('a write the person asked for goes through the gate and marks the reply changed', async () => {
  const s = setup({ isPro: true, jev: sureJev() });
  const m = new ScriptModel([use('remember', { text: 'Ask Joey about a pilot after the launch', kind: 'idea' }), say('Saved the idea.')]);
  const r = await new V4Chat(s.svc, { model: m, dailyLimit: 40, log: () => {} }).send(ask('remember: ask Joey about a pilot after the launch')) as any;
  assert.equal(r.changed, true);
  assert.deepEqual(r.tools, ['remember']);
  assert.equal(s.store.vault.size, 1);
});

test('a tool outside the chat allowlist is refused to the model, not run', async () => {
  const s = setup({ isPro: true });
  const m = new ScriptModel([use('start_work', { what: 'launch' }), say('Use the Start button on Today.')]);
  const r = await new V4Chat(s.svc, { model: m, dailyLimit: 40, log: () => {} }).send(ask('start the timer')) as any;
  assert.equal(r.speak, 'Use the Start button on Today.');
  assert.equal(r.changed, false);
  const res = lastResults(m)[0];
  assert.equal(res.is_error, true);
  assert.match(res.content, /not available in the app's chat/);
  assert.equal(s.store.timer.running.length, 0);
});

test('daily limit: the next message after the limit is refused until tomorrow', async () => {
  const s = setup({ isPro: true });
  const chat = new V4Chat(s.svc, { model: new ScriptModel([say('a'), say('b'), say('c')]), dailyLimit: 2, log: () => {} });
  assert.equal(((await chat.send(ask('1'))) as any).speak, 'a');
  assert.equal(((await chat.send(ask('2'))) as any).speak, 'b');
  const r = await chat.send(ask('3')) as any;
  assert.deepEqual([r.result, r.code], ['refused', 'daily_limit']);
  s.setNow(new Date(Date.parse(s.store.chatTurns.date + 'T12:00:00Z') + 86_400_000));
  assert.equal(((await chat.send(ask('4'))) as any).speak, 'c');
});

test('a model failure answers a plain sorry, never an error page', async () => {
  const s = setup({ isPro: true });
  const broken: ChatModel = { model: 'claude-opus-5-5', turn: async () => { throw new Error('boom'); } };
  const r = await new V4Chat(s.svc, { model: broken, dailyLimit: 40, log: () => {} }).send(ask('hi')) as any;
  assert.equal(r.result, 'done');
  assert.match(r.speak, /could not answer right now/);
});

test('POST /chat: sign-in, Pro (402), a bad body (400), then the answer', async () => {
  let pro = false;
  const s = setup();
  s.svc.kit = ((orig) => () => ({ ...orig(), isPro: async () => pro }))(s.svc.kit.bind(s.svc));
  let server!: Server;
  await new Promise<void>(resolve => {
    server = createV4App({ tokens: new Map([['tok', 'u1']]), baseUrl: new URL('http://localhost:1'), provider: new FirestoreOAuthProvider(new URL('http://localhost:1/mcp'), {} as any), serviceFor: () => s.svc, speech: null, chatModel: new ScriptModel([say('Hello.')]), chatDaily: 40 }).listen(0, () => resolve());
  });
  const url = `http://localhost:${(server.address() as AddressInfo).port}`;
  const post = (body: unknown, auth = true) => fetch(`${url}/chat`, { method: 'POST', headers: { ...(auth ? { authorization: 'Bearer tok' } : {}), 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    assert.equal((await post({ messages: [{ role: 'person', text: 'hi' }] }, false)).status, 401);
    const wall = await post({ messages: [{ role: 'person', text: 'hi' }] });
    assert.equal(wall.status, 402);
    assert.equal((await wall.json()).code, 'pro_required');
    pro = true;
    const bad = await post({ messages: [] });
    assert.equal(bad.status, 400);
    const ok = await post({ messages: [{ role: 'person', text: 'hi' }] });
    assert.equal(ok.status, 200);
    const j = await ok.json();
    assert.deepEqual([j.result, j.speak, j.changed], ['done', 'Hello.', false]);
  } finally { await new Promise<void>(r => server.close(() => r())); }
});
