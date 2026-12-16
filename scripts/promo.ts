/**
 * Promo codes for test users (docs/gifts.md, "Promo codes for test users"): gift codes made
 * without a purchase, 3 months of Pro each, redeemed at mcp.aimyear.com/gift/redeem.
 *
 *   npm run promo -- make <batch> <count>      new unused codes, no emails
 *   npm run promo -- give <code> <who>         note who got a code (e.g. u/someone)
 *   npm run promo -- list <batch>              each code: given to whom, redeemed or not
 */
import { FirestoreGifts, newGift, normalizeCode, type Gift } from '../src/gift.js';
import { initFirestore } from '../src/store.js';

type Promo = Gift & { promo?: string; givenTo?: string | null; givenAt?: string | null };
const [cmd, a, b] = process.argv.slice(2);
const db = initFirestore();
const col = db.collection('gifts');
const store = new FirestoreGifts(db);
const batchOk = (s: string | undefined) => !!s && /^[a-z0-9-]{3,40}$/.test(s);

if (cmd === 'make' && batchOk(a) && Number(b) > 0 && Number(b) <= 100) {
  const now = new Date();
  const have = (await col.where('promo', '==', a).get()).size;
  for (let i = 1; i <= Number(b); i++) {
    const n = String(have + i).padStart(2, '0');
    // No buyer email and no recipient email: buyerDueAt and deliverAt stay null, nothing is sent.
    const g = newGift(`promo-${a}-${n}`, { to_name: 'a tester', to_email: null, deliver_on: now.toISOString().slice(0, 10), tz: 'UTC', from_name: 'Valentina', from_email: '', message: '' }, now);
    if (!(await store.create(g))) throw new Error(`${g.id} exists`);
    await col.doc(g.id).update({ promo: a, givenTo: null, givenAt: null });
    console.log(g.code);
  }
} else if (cmd === 'give' && normalizeCode(a) && b) {
  const s = await col.where('code', '==', normalizeCode(a)).limit(1).get();
  if (s.empty || !(s.docs[0].data() as Promo).promo) throw new Error('no promo code like that');
  await s.docs[0].ref.update({ givenTo: b.slice(0, 80), givenAt: new Date().toISOString() });
  console.log(`${normalizeCode(a)} → ${b}`);
} else if (cmd === 'list' && batchOk(a)) {
  const rows = (await col.where('promo', '==', a).get()).docs.map(d => d.data() as Promo).sort((x, y) => x.id.localeCompare(y.id));
  for (const g of rows) {
    const st = g.status === 'redeemed' ? `REDEEMED ${g.redeemedAt?.slice(0, 10)}, Pro until ${g.proUntil?.slice(0, 10) ?? '?'}` : g.status === 'void' ? 'void' : 'not redeemed';
    console.log(`${g.code}  ${(g.givenTo ?? '(not given)').padEnd(24)}  ${st}`);
  }
  const given = rows.filter(g => g.givenTo).length, used = rows.filter(g => g.status === 'redeemed').length;
  console.log(`\n${rows.length} codes, ${given} given out, ${used} redeemed`);
} else {
  console.log('npm run promo -- make <batch> <count> | give <code> <who> | list <batch>');
  process.exit(1);
}
