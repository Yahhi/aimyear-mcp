import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { NetworkClient } from '../src/social/clients.js';
import { MemoryPending } from '../src/v4/pending.js';
import { V4Posting } from '../src/v4/posting.js';
import type { V4Service } from '../src/v4/service.js';
import { setup, sureJev } from './v4-fakes.js';

before(() => { process.env.AIMYEAR_SOCIAL_KEY = randomBytes(32).toString('base64'); });

class FakeNet implements NetworkClient {
  posted: string[] = [];
  fail = false;
  constructor(private handle: string) {}
  async open(secret: Record<string, string>) {
    if (secret.apiKey === 'bad' || secret.appPassword === 'zzzz-zzzz-zzzz-zzzz') throw Object.assign(new Error('x'), { name: 'Error' });
    return {
      handle: this.handle, recent: async () => [],
      post: async (text: string) => { if (this.fail) throw new Error('down'); this.posted.push(text); return { id: `p${this.posted.length}`, url: `https://x.test/${this.posted.length}` }; },
    };
  }
}

function world(isPro = true) {
  const pending = new MemoryPending();
  const clients = { wip: new FakeNet('val'), bluesky: new FakeNet('val.bsky.social') };
  let posting!: V4Posting;
  const s = setup({ jev: sureJev(), isPro, onEntry: (e, st, svc: V4Service) => new V4Posting(svc, { clients, pending }).onEntry(e, st) });
  posting = new V4Posting(s.svc, { clients, pending });
  return { ...s, pending, clients, posting };
}

test('connect (from the web page): Pro only; the login is checked, sealed, and never returned', async () => {
  assert.equal((await world(false).posting.connect({ network: 'wip', api_key: 'k1' }) as any).code, 'pro_required');
  const w = world();
  assert.equal((await w.posting.connect({ network: 'bluesky', handle: 'val', app_password: 'my-real-password' }) as any).result, 'needs_changes');
  const r = await w.posting.connect({ network: 'wip', api_key: 'k1' }) as any;
  assert.equal(r.result, 'done');
  assert.equal(r.handle, 'val');
  assert.doesNotMatch(JSON.stringify(r) + JSON.stringify([...w.store.social.values()]), /"k1"/);
  assert.equal((await w.posting.connect({ network: 'wip', api_key: 'bad' }) as any).code, 'network');
  assert.equal((await w.posting.connect({ network: 'wip', remove: true }) as any).connected, false);
  assert.equal(w.store.social.size, 0);
});

test('get_post_draft and add_post: from the record only, once per day and network', async () => {
  const w = world();
  assert.match((await w.posting.draft({}) as any).speak, /Nothing recorded toward the aim today/);
  await w.svc.addEntry({ what: 'emailed 3 founders about a pilot; 1 replied' });
  await w.posting.connect({ network: 'wip', api_key: 'k1' });
  await w.posting.connect({ network: 'bluesky', handle: 'val', app_password: 'abcd-efgh-ijkl-mnop' });
  const d = await w.posting.draft({}) as any;
  assert.match(d.bluesky, /Emailed 3 founders about a pilot; 1 replied\./);
  assert.match(d.bluesky, /Tracked with aimyear\.com$/);
  assert.equal(d.wip.length, 1);
  assert.equal(d.share_links.bluesky, `https://bsky.app/intent/compose?text=${encodeURIComponent(d.bluesky)}`);
  assert.match(d.share_links.x, /^https:\/\/x\.com\/intent\/post\?text=Emailed%203%20founders/);
  assert.match(d.share_links.threads, /^https:\/\/www\.threads\.com\/intent\/post\?text=/);
  const p = await w.posting.post({}) as any;
  assert.deepEqual(p.results.map((x: any) => [x.network, x.status]), [['bluesky', 'posted'], ['wip', 'posted']]);
  const again = await w.posting.post({ text: 'something else' }) as any;
  assert.deepEqual(again.results.map((x: any) => x.status), ['already', 'already']);
  assert.equal(w.clients.bluesky.posted.length, 1);
  assert.equal((await w.posting.post({ text: 'x'.repeat(301), networks: ['bluesky'], date: '2026-12-08' }) as any).result, 'needs_changes');
});

test('the automatic WIP todo: only public work, joined within 2 hours, cancel or post with edits', async () => {
  const w = world();
  await w.posting.connect({ network: 'wip', api_key: 'k1' });
  let r = await w.svc.addEntry({ what: 'emailed 3 founders about a pilot; 1 replied' }) as any;
  assert.equal(r.auto_post, undefined, 'not public: nothing queued');
  await w.svc.setSettings({ public_work: { aim: true, aim_hashtag: 'aimyear', projects: [] } });
  r = await w.svc.addEntry({ what: 'called 2 founders from the waitlist; both want a demo' }) as any;
  assert.match(r.speak, /WIP todo is queued: it posts in 10 minutes/);
  assert.match(r.auto_post.text, /#aimyear$/);
  r = await w.svc.addEntry({ what: 'sent the demo link to both founders; 1 booked' }) as any;
  assert.match(r.speak, /Added to the WIP todo queued earlier/);
  assert.equal(w.store.autoPosts.size, 1);
  assert.equal(w.pending.items.size, 1);
  const id = [...w.store.autoPosts.keys()][0];
  const e = await w.posting.editAuto({ id, text: 'two founders booked a demo' }) as any;
  assert.equal(e.result, 'done');
  assert.equal(w.clients.wip.posted[0], 'Two founders booked a demo. #aimyear');
  assert.equal(w.pending.items.size, 0);
  assert.equal((await w.posting.editAuto({ id, cancel: true }) as any).code, 'conflict');
  // Past work carried over never posts by itself.
  r = await w.svc.addEntry({ what: 'called the bakery owner; she wants a quote', at: '2026-12-01T10:00:00Z' }) as any;
  assert.equal(r.auto_post, undefined);
});

test('a failed automatic todo is tried again, then left failed; send never posts twice', async () => {
  const w = world();
  await w.posting.connect({ network: 'wip', api_key: 'k1' });
  await w.svc.setSettings({ public_work: { aim: true, aim_hashtag: null, projects: [] } });
  await w.svc.addEntry({ what: 'called 2 founders from the waitlist; both want a demo' });
  const x = [...w.store.autoPosts.values()][0];
  w.clients.wip.fail = true;
  assert.equal((await w.posting.send(x)).status, 'failed');
  assert.equal(w.store.autoPosts.get(x.id)!.status, 'queued', 'retried later');
  w.clients.wip.fail = false;
  assert.equal((await w.posting.send(w.store.autoPosts.get(x.id)!)).status, 'posted');
  assert.equal((await w.posting.send(w.store.autoPosts.get(x.id)!)).status, 'skipped');
  assert.equal(w.clients.wip.posted.length, 1);
  assert.match((await w.posting.listAuto() as any).speak, /No WIP todo is queued/);
});
