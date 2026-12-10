import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { V4Capture } from '../src/v4/capture.js';
import { createV4App } from '../src/v4/http.js';
import { FirestoreOAuthProvider } from '../src/oauth.js';
import { SpeechRefused, type SpeechToText } from '../src/v4/speech.js';
import { FakeReviewer, setup, sureJev } from './v4-fakes.js';

const speech: SpeechToText = {
  available: async () => true,
  transcribe: async (audio, mime) => { if (!mime.startsWith('audio/wav')) throw new SpeechRefused('Send WAV or FLAC audio.'); return audio.length > 3 ? 'call the founders of prisma' : ''; },
};

test('clean: misheard words fixed by Haiku from the aim and path; nothing saved; a wild answer is ignored', async () => {
  const reviewer = new FakeReviewer({ haiku: c => ({ text: (c.input as any).recognized.replace('prisma', 'Prisma') }) });
  const s = setup({ jev: sureJev(), reviewer });
  const r = await new V4Capture(s.svc, speech).clean('call the founders of prisma');
  assert.deepEqual([r.text, r.changed, r.cleaned], ['call the founders of Prisma', true, true]);
  assert.equal((reviewer.calls[0].input as any).context.aim.title, '15 paying customers for AimYear Pro');
  // The finish sheet sends what the words are about; the routines name the communities.
  s.store.routines = [{ id: 'cc', title: 'r/ClaudeCode: 1 comment', minimum: null, days: [1, 2, 3, 4, 5], per_week: null, area: null, toward_aim: true }];
  await new V4Capture(s.svc, speech).clean('posted in cloud code', undefined, 'Reply on Reddit and Product Hunt');
  const sent = reviewer.calls.at(-1)!.input as any;
  assert.deepEqual([sent.about, sent.context.routines], ['Reply on Reddit and Product Hunt', ['r/ClaudeCode: 1 comment']]);
  assert.match(reviewer.calls.at(-1)!.system, /second language/);
  assert.equal(s.store.vault.size, 0, 'nothing saved');
  const wild = setup({ jev: sureJev(), reviewer: new FakeReviewer({ haiku: () => ({ text: 'x'.repeat(500) }) }) });
  assert.equal((await new V4Capture(wild.svc, speech).clean('call the founders of prisma')).cleaned, false);
  const none = setup({ jev: sureJev() });
  const n = await new V4Capture(none.svc, null).clean('call the founders of prisma');
  assert.deepEqual([n.text, n.cleaned], ['call the founders of prisma', false]);
  assert.equal((await new V4Capture(none.svc, null).speechStatus()).available, false);
});

test('/ideas/transcribe and /ideas/clean: signed in only; audio in, words out; 503 without speech', async () => {
  const s = setup({ jev: sureJev() });
  const servers: Server[] = [];
  const start = async (sp: SpeechToText | null) => {
    let server!: Server;
    await new Promise<void>(resolve => {
      server = createV4App({ tokens: new Map([['tok', 'u1']]), baseUrl: new URL('http://localhost:1'), provider: new FirestoreOAuthProvider(new URL('http://localhost:1/mcp'), {} as any), serviceFor: () => s.svc, speech: sp }).listen(0, () => resolve());
    });
    servers.push(server);
    return `http://localhost:${(server.address() as AddressInfo).port}`;
  };
  try {
    const url = await start(speech);
    assert.equal((await fetch(`${url}/ideas/transcribe`)).status, 401);
    const auth = { authorization: 'Bearer tok' };
    assert.deepEqual(await (await fetch(`${url}/ideas/transcribe`, { headers: auth })).json(), { available: true, max_seconds: 60, formats: ['audio/wav'], cleanup: false });
    const t = await fetch(`${url}/ideas/transcribe?lang=en-US`, { method: 'POST', headers: { ...auth, 'content-type': 'audio/wav' }, body: Buffer.from('RIFFdata') });
    assert.equal((await t.json()).text, 'call the founders of prisma');
    assert.equal((await fetch(`${url}/ideas/transcribe`, { method: 'POST', headers: { ...auth, 'content-type': 'audio/ogg' }, body: Buffer.from('x') })).status, 400);
    const c = await fetch(`${url}/ideas/clean`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ text: 'call prisma' }) });
    assert.equal((await c.json()).text, 'call prisma');
    assert.equal((await fetch(`${url}/ideas/clean`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{}' })).status, 400);
    const off = await start(null);
    assert.equal((await fetch(`${off}/ideas/transcribe`, { method: 'POST', headers: { ...auth, 'content-type': 'audio/wav' }, body: Buffer.from('RIFFdata') })).status, 503);
  } finally { for (const sv of servers) await new Promise<void>(r => sv.close(() => r())); }
});
