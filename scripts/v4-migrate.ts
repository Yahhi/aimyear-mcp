/**
 * Copies one person's old AimYear data (users/{uid}/...) into the v4 layout
 * ({AIMYEAR_V4_ROOT, default v4/main}/users/{uid}/...). The mapping is src/v4/migrate.ts.
 *
 *   npx tsx scripts/v4-migrate.ts --uid <uid>             # dry run: reads, prints counts, writes nothing
 *   npx tsx scripts/v4-migrate.ts --uid <uid> --apply     # writes the v4 documents
 *   ... --apply --force                                   # also when v4 already has an aim, path or entries
 *
 * Reads with the same credentials as the server (src/store.ts initFirestore: AIMYEAR_SERVICE_ACCOUNT,
 * ~/.aimyear/service-account.json, else application default credentials). The old documents are
 * never changed. Ids are kept, so a second --apply writes the same documents again; nothing in
 * v4 is deleted (an entry or step made in v4 stays). Without --force it refuses to write over a
 * v4 account that already has an aim, a path or entries (with --force the v4 path and settings,
 * one document each, are replaced by the old ones).
 */
import { initFirestore } from '../src/store.js';
import { v4Root } from '../src/v4/store.js';
import { counts, migrateUser, type OldData, type OldVaultEntry } from '../src/v4/migrate.js';
import type { Goal, Move, Path, Profile, Routine, Session } from '../src/types.js';

const args = process.argv.slice(2);
const arg = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const uid = arg('--uid');
const apply = args.includes('--apply');
const force = args.includes('--force');
if (!uid || !/^[A-Za-z0-9_-]{1,128}$/.test(uid)) { console.error('usage: npx tsx scripts/v4-migrate.ts --uid <uid> [--apply] [--force]'); process.exit(2); }

const db = initFirestore();
const root = v4Root();
const oldUser = db.collection('users').doc(uid);
const aimDoc = async <T>(name: string) => { const s = await oldUser.collection('aim').doc(name).get(); return s.exists ? (s.data() as T) : null; };
const all = async <T>(col: string) => (await oldUser.collection(col).get()).docs.map(d => ({ id: d.id, ...d.data() }) as T);

const old: OldData = {
  goal: await aimDoc<Goal>('goal'),
  path: await aimDoc<Path>('path'),
  profile: await aimDoc<Partial<Profile>>('profile'),
  routines: (await aimDoc<{ items?: Routine[] }>('routines'))?.items ?? [],
  sessions: await all<Session>('sessions'),
  moves: await all<Move>('moves'),
  vault: await all<OldVaultEntry>('vault').catch(() => []),
};
const data = migrateUser(old, { defaultTz: process.env.AIMYEAR_TZ ?? 'UTC', now: new Date() });
console.log(JSON.stringify({ uid, root, mode: apply ? 'apply' : 'dry-run', counts: counts(data) }, null, 2));
if (!apply) { console.log('Dry run: nothing written. Add --apply to write.'); process.exit(0); }

const user = db.doc(`${root}/users/${uid}`);
const [hasAim, hasPath, hasEntries] = await Promise.all([
  user.collection('aim').doc('main').get().then(s => s.exists),
  user.collection('path').doc('main').get().then(s => s.exists && ((s.data()?.stages ?? []) as unknown[]).length > 0),
  user.collection('entries').limit(1).get().then(s => !s.empty),
]);
if ((hasAim || hasPath || hasEntries) && !force) {
  console.error(`v4 already has ${[hasAim && 'an aim', hasPath && 'a path', hasEntries && 'entries'].filter(Boolean).join(', ')} for this uid: nothing written. Add --force to write over them: documents with the same ids are replaced, and the path and settings are one document each, so the v4 path and settings become the old ones; nothing is deleted.`);
  process.exit(1);
}

const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x));
const writes: [FirebaseFirestore.DocumentReference, unknown][] = [];
if (data.aim) writes.push([user.collection('aim').doc('main'), data.aim]);
writes.push([user.collection('path').doc('main'), data.path]);
writes.push([user.collection('settings').doc('main'), data.settings]);
if (data.routines.length) writes.push([user.collection('routines').doc('main'), { list: data.routines }]);
for (const p of data.progress) writes.push([user.collection('progress').doc(p.id), p]);
for (const e of data.entries) writes.push([user.collection('entries').doc(e.id), e]);
for (const v of data.vault) writes.push([user.collection('vault').doc(v.id), v]);
for (let i = 0; i < writes.length; i += 400) {
  const batch = db.batch();
  for (const [ref, doc] of writes.slice(i, i + 400)) batch.set(ref, plain(doc));
  await batch.commit();
}
console.log(`Written: ${writes.length} documents under ${root}/users/${uid}.`);
