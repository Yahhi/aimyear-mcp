import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createV4App } from '../src/v4/http.js';
import { deleteV4Account, type V4DeleteBackend } from '../src/v4/delete.js';
import { createPro } from '../src/pro.js';
import { FirestoreOAuthProvider } from '../src/oauth.js';
import { FakeAccountBackend } from './fake-account.js';
import { setup, sureJev } from './v4-fakes.js';

class FakeV4Delete implements V4DeleteBackend {
  trees = new Map<string, number>();
  rows = new Map<string, Record<string, number>>();
  calls: string[] = [];
  async deleteTree(uid: string) { this.calls.push(`tree:${uid}`); const n = this.trees.get(uid) ?? 0; this.trees.delete(uid); return n; }
  async deleteRowsOf(uid: string) { this.calls.push(`rows:${uid}`); const r = this.rows.get(uid) ?? { pending: 0, gate_log: 0 }; this.rows.delete(uid); return r; }
}

function seed() {
  const acc = new FakeAccountBackend();
  acc.authUsers.add('u1'); acc.authUsers.add('u2');
  acc.clients.set('c-mine', { client_id: 'c-mine', client_name: 'Claude' });
  acc.clients.set('c-shared', { client_id: 'c-shared', client_name: 'AimYear app' });
  acc.addToken('u1', 'c-mine', '2026-12-01T10:00:00Z');
  acc.addToken('u1', 'c-shared', '2026-12-01T10:00:00Z');
  acc.addToken('u2', 'c-shared', '2026-12-01T10:00:00Z');
  acc.codes.set('code1', { uid: 'u1' });
  acc.trees.set('u1', { 'aim/main': {}, 'days/2026-12-01': {} });
  acc.topLevel.set('u1', { pending_notifications: [{ uid: 'u1' }] });
  const v4 = new FakeV4Delete();
  v4.trees.set('u1', 12); v4.trees.set('u2', 5);
  v4.rows.set('u1', { pending: 1, gate_log: 7 });
  return { acc, v4 };
}

test('deleteV4Account: both trees, the shared rows, the sign-ins and the Firebase user; not anyone else\'s', async () => {
  const { acc, v4 } = seed();
  const r = await deleteV4Account('u1', v4, acc);
  assert.equal(r.ok, true);
  assert.equal(r.result, 'done');
  assert.equal(r.subscriptions_cancelled, false);
  assert.match(r.speak, /does not cancel a Pro subscription/);
  assert.deepEqual(r.deleted, { v4_documents: 12, v4_rows: { pending: 1, gate_log: 7 }, documents: 2, server_rows: 1, oauth_tokens: 2, oauth_codes: 1, oauth_clients: 1 });
  assert.equal(acc.authUsers.has('u1'), false);
  assert.equal(acc.clients.has('c-mine'), false, 'a client only u1 used goes');
  assert.equal(acc.clients.has('c-shared'), true, 'a client u2 still uses stays');
  assert.equal([...acc.tokens.values()].filter(t => t.uid === 'u1').length, 0);
  assert.equal([...acc.tokens.values()].filter(t => t.uid === 'u2').length, 1);
  assert.equal(v4.trees.get('u2'), 5);
  assert.equal(acc.authUsers.has('u2'), true);
  // Running it again finds nothing and still says done (the Firebase user is already gone).
  const again = await deleteV4Account('u1', v4, acc);
  assert.equal(again.ok, true);
  assert.equal(again.deleted.v4_documents, 0);
});

test('deleteV4Account: the sign-in that could not be deleted is said, and the call can be repeated', async () => {
  const { acc, v4 } = seed();
  acc.deleteAuthUser = async () => { throw Object.assign(new Error('down'), { code: 'auth/internal-error' }); };
  const r = await deleteV4Account('u1', v4, acc);
  assert.equal(r.ok, false);
  assert.equal(r.result, 'refused');
  assert.equal(r.auth_user_deleted, false);
  assert.match(r.speak, /sign-in could not be deleted/);
  assert.equal(v4.trees.has('u1'), false, 'the data went anyway');
});

test('POST /account/delete: the app\'s Firebase sign-in with confirm only', async () => {
  const { acc, v4 } = seed();
  const { svc } = setup({ jev: sureJev() });
  const pro = createPro({ env: {}, fetch: (async () => { throw new Error('no network'); }) as any, getStatus: async () => null, saveStatus: async () => {} });
  const verifyIdToken = async (t: string) => {
    if (t === 'eyJh.app-u1.sig') return { uid: 'u1', firebase: { sign_in_provider: 'google.com' } } as any;
    throw new Error('bad');
  };
  let server!: Server;
  await new Promise<void>(resolve => {
    server = createV4App({ tokens: new Map([['tok', 'u1']]), baseUrl: new URL('http://localhost:1'), provider: new FirestoreOAuthProvider(new URL('http://localhost:1/mcp'), {} as any), serviceFor: () => svc, accountBackend: acc, v4Delete: v4, pro, verifyIdToken, checkout: null, paddleWebhook: null }).listen(0, () => resolve());
  });
  const url = `http://localhost:${(server.address() as AddressInfo).port}/account/delete`;
  const post = (auth: string | null, body: unknown) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body) });
  try {
    assert.equal((await post(null, { confirm: true })).status, 401);
    const agent = await post('tok', { confirm: true });
    assert.equal(agent.status, 403, 'an agent\'s token cannot delete the account');
    assert.equal((await agent.json()).code, 'app_only');
    const noConfirm = await post('eyJh.app-u1.sig', {});
    assert.equal(noConfirm.status, 400);
    assert.equal((await noConfirm.json()).code, 'confirm_required');
    assert.deepEqual(v4.calls, [], 'nothing deleted before a confirmed call');
    const ok = await post('eyJh.app-u1.sig', { confirm: true });
    assert.equal(ok.status, 200);
    const j = await ok.json();
    assert.equal(j.ok, true);
    assert.equal(j.result, 'done');
    assert.equal(acc.authUsers.has('u1'), false);
    assert.equal(v4.trees.has('u1'), false);
  } finally { await new Promise<void>(r => server.close(() => r())); }
});
