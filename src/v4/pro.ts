/**
 * Pro for v4: the same checker as the current service (src/pro.ts: AIMYEAR_PRO_UIDS, then
 * RevenueCat's REST API, then the stored status), with the stored status in the new layout,
 * {root}/users/{uid}/pro/main, written by v4's own /revenuecat/webhook. No read of the old
 * users/{uid}/aim/pro.
 */
import { createPro, type ProStatus } from '../pro.js';
import { initFirestore } from '../store.js';
import { v4Root } from './store.js';

let real: ReturnType<typeof createPro> | null = null;
export function v4Pro(root = v4Root()) {
  const doc = (uid: string) => initFirestore().doc(`${root}/users/${uid}/pro/main`);
  real ??= createPro({
    env: process.env, fetch: (...a) => fetch(...a), now: () => new Date(),
    getStatus: async uid => { const s = await doc(uid).get(); return s.exists ? (s.data() as ProStatus) : null; },
    saveStatus: async (uid, s) => { await doc(uid).set(JSON.parse(JSON.stringify(s))); },
  });
  return real;
}
