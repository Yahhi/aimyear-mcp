/**
 * Copies every person's old AimYear data (users/{uid}/...) into the v4 layout
 * ({AIMYEAR_V4_ROOT, default v4/main}/users/{uid}/...). The mapping is src/v4/migrate.ts.
 *
 *   npx tsx scripts/v4-migrate-all.ts            # dry run: one line per account, writes nothing
 *   npx tsx scripts/v4-migrate-all.ts --apply    # writes
 *
 * Per account:
 *  - nothing old (no aim, path, sessions, moves, routines or vault): skipped.
 *  - v4 empty: everything the mapping gives (aim, path, settings, routines, progress, entries, vault),
 *    as scripts/v4-migrate.ts --apply does, except that a v4 settings
 *    document the v4 app already saved (onboarding answers, the free week) is kept.
 *  - v4 already has an aim, a path or entries (the person uses v4 already): the record only, so
 *    their v4 aim, path and settings stay. Old entries and vault items are added by their own ids;
 *    a link to an old step or stage that is not in the v4 path is cleared. Old progress is left out
 *    (it belongs to the old aim's numbers).
 * The old documents are never changed and nothing in v4 is deleted. Ids are kept, so running it
 * again (at the cutover, for what the old app added since) writes the same documents again.
 * Skipped: "smoke-..." test accounts and the uid prefixes given with --skip. In record-only mode an
 * old entry with the same day and words as a v4 entry (recorded in both on the day of the switch)
 * is left out.
 * Reads with the server's credentials (src/store.ts initFirestore). Prints no names or emails:
 * accounts are shown by the first 6 characters of their uid.
 */
import { initFirestore } from '../src/store.js';
import { v4Root } from '../src/v4/store.js';
import { counts, migrateUser, type OldData, type OldVaultEntry } from '../src/v4/migrate.js';
import type { Goal, Move, Path, Profile, Routine, Session } from '../src/types.js';

const apply = process.argv.includes('--apply');
// --skip a,b: uid prefixes left alone (the App Store review accounts, seeded for v4 separately).
// Smoke-test accounts ("smoke-...") are always skipped.
const skipArg = process.argv.indexOf('--skip');
const skip = ['smoke-', ...(skipArg >= 0 ? (process.argv[skipArg + 1] ?? '').split(',').filter(Boolean) : [])];
/** Same day, same words: an old entry the person also recorded in v4 (the day of the switch). */
const sameWork = (w: string) => w.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 60);
const db = initFirestore();
const root = v4Root();
const plain = <T>(x: T): T => JSON.parse(JSON.stringify(x));

async function readOld(uid: string): Promise<OldData> {
  const u = db.collection('users').doc(uid);
  const aimDoc = async <T>(name: string) => { const s = await u.collection('aim').doc(name).get(); return s.exists ? (s.data() as T) : null; };
  const all = async <T>(col: string) => (await u.collection(col).get()).docs.map(d => ({ id: d.id, ...d.data() }) as T);
  return {
    goal: await aimDoc<Goal>('goal'),
    path: await aimDoc<Path>('path'),
    profile: await aimDoc<Partial<Profile>>('profile'),
    routines: (await aimDoc<{ items?: Routine[] }>('routines'))?.items ?? [],
    sessions: await all<Session>('sessions'),
    moves: await all<Move>('moves'),
    vault: await all<OldVaultEntry>('vault').catch(() => []),
  };
}

const uids = (await db.collection('users').listDocuments()).map(d => d.id);
const totals = { accounts: uids.length, skipped: 0, nothing_old: 0, full: 0, record_only: 0, duplicates_left_out: 0, written_docs: 0 };
console.log(`${apply ? 'APPLY' : 'DRY RUN'}: ${uids.length} accounts under users/, v4 root ${root}`);

for (const uid of uids) {
  if (skip.some(p => uid.startsWith(p))) { totals.skipped++; continue; }
  const old = await readOld(uid);
  const hasOld = !!old.goal || !!old.path || old.sessions.length > 0 || old.moves.length > 0 || old.routines.length > 0 || old.vault.length > 0;
  const tag = uid.slice(0, 6);
  if (!hasOld) { totals.nothing_old++; continue; }
  const data = migrateUser(old, { defaultTz: process.env.AIMYEAR_TZ ?? 'UTC', now: new Date() });
  const c = counts(data);
  const user = db.doc(`${root}/users/${uid}`);
  const [aimSnap, pathSnap, entriesSnap, settingsSnap] = await Promise.all([
    user.collection('aim').doc('main').get(),
    user.collection('path').doc('main').get(),
    user.collection('entries').limit(1).get(),
    user.collection('settings').doc('main').get(),
  ]);
  const v4Path = pathSnap.exists ? (pathSnap.data() as Path & { stages?: { id: string }[]; steps?: { id: string }[]; tracks?: { id: string }[] }) : null;
  const inV4 = aimSnap.exists || ((v4Path?.stages ?? []).length > 0) || !entriesSnap.empty;
  const mode = inV4 ? 'record_only' : 'full';
  totals[mode]++;

  const writes: [FirebaseFirestore.DocumentReference, unknown][] = [];
  if (mode === 'full') {
    if (data.aim) writes.push([user.collection('aim').doc('main'), data.aim]);
    writes.push([user.collection('path').doc('main'), data.path]);
    // Settings the v4 app already saved (onboarding answers, the free week) stay.
    if (!settingsSnap.exists) writes.push([user.collection('settings').doc('main'), data.settings]);
    if (data.routines.length) writes.push([user.collection('routines').doc('main'), { list: data.routines }]);
    for (const p of data.progress) writes.push([user.collection('progress').doc(p.id), p]);
    for (const e of data.entries) writes.push([user.collection('entries').doc(e.id), e]);
    for (const v of data.vault) writes.push([user.collection('vault').doc(v.id), v]);
  } else {
    const steps = new Set((v4Path?.steps ?? []).map(s => s.id));
    const stages = new Set((v4Path?.stages ?? []).map(s => s.id));
    const tracks = new Set((v4Path?.tracks ?? []).map(t => t.id));
    const v4Entries = new Set((await user.collection('entries').get()).docs.map(d => { const e = d.data() as { date: string; what: string }; return `${e.date}|${sameWork(e.what)}`; }));
    for (const e of data.entries) {
      if (v4Entries.has(`${e.date}|${sameWork(e.what)}`)) { totals.duplicates_left_out++; continue; }
      writes.push([user.collection('entries').doc(e.id), { ...e, step: e.step && steps.has(e.step) ? e.step : null }]);
    }
    for (const v of data.vault) {
      writes.push([user.collection('vault').doc(v.id), {
        ...v, stage: v.stage && stages.has(v.stage) ? v.stage : null, track: v.track && tracks.has(v.track) ? v.track : null, step: v.step && steps.has(v.step) ? v.step : null,
      }]);
    }
  }
  console.log(JSON.stringify({ uid: tag, mode, old: c, docs_to_write: writes.length }));
  if (!apply) continue;
  for (let i = 0; i < writes.length; i += 400) {
    const batch = db.batch();
    for (const [ref, doc] of writes.slice(i, i + 400)) batch.set(ref, plain(doc));
    await batch.commit();
  }
  totals.written_docs += writes.length;
}
console.log(JSON.stringify({ totals }));
if (!apply) console.log('Dry run: nothing written. Add --apply to write.');
