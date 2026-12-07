/**
 * Deleting an account on v4 (POST /account/delete, the app's Firebase sign-in only; both stores
 * require it in the app). Everything AimYear keeps about the person goes:
 *
 * - {root}/users/{uid} with every subcollection (aim, path, entries, plans, vault, progress,
 *   timer, settings, social logins, posts, auto posts, Pro mirror);
 * - their rows in {root}/pending (queued WIP todos, the weekly review email) and
 *   {root}/gate_log (the gate's decisions about their writes; no words, but their uid);
 * - then, through the current service's AccountService: the OAuth tokens and codes, the OAuth
 *   clients only they used, the old users/{uid} tree, the old top-level rows, and last the
 *   Firebase Auth user, so a delete that fails half way can be run again by the same sign-in.
 *
 * A store subscription is not touched: Apple, Google and Paddle bill on their own.
 */
import type { Firestore } from 'firebase-admin/firestore';
import { AccountService, type AccountBackend } from '../account.js';
import { v4Root } from './store.js';

export interface V4DeleteBackend {
  /** {root}/users/{uid} and everything under it; answers how many documents went. */
  deleteTree(uid: string): Promise<number>;
  /** The person's rows in the shared v4 collections (pending, gate_log), by collection. */
  deleteRowsOf(uid: string): Promise<Record<string, number>>;
}

export interface V4DeleteResult {
  ok: boolean;
  result: 'done' | 'refused';
  speak: string;
  error?: string;
  auth_user_deleted: boolean;
  subscriptions_cancelled: false;
  deleted: { v4_documents: number; v4_rows: Record<string, number>; documents: number; server_rows: number; oauth_tokens: number; oauth_codes: number; oauth_clients: number };
}

export async function deleteV4Account(uid: string, v4: V4DeleteBackend, accounts: AccountBackend): Promise<V4DeleteResult> {
  // Agents' sign-ins go first, so none can write while the data goes; the app's own Firebase
  // user is deleted last (inside deleteEverything), so a failed delete can be run again.
  const svc = new AccountService(accounts, uid);
  const tokens = await accounts.tokensOf(uid);
  const clients = [...new Set(tokens.map(t => t.client_id))];
  await accounts.deleteTokens(tokens.map(t => t.id));
  const v4Rows = await v4.deleteRowsOf(uid);
  const v4Docs = await v4.deleteTree(uid);
  const old = await svc.deleteEverything();
  // Its token list was already empty, so the clients only this person used are removed here.
  let clientsDeleted = old.deleted.oauth_clients;
  for (const c of clients) if (!(await accounts.clientUsedByOthers(c, uid))) { await accounts.deleteClient(c); clientsDeleted++; }
  const ok = old.ok;
  return {
    ok, result: ok ? 'done' : 'refused',
    speak: ok
      ? 'Your AimYear account and everything in it are deleted, and every connected agent is disconnected. This does not cancel a Pro subscription: cancel it where you bought it (App Store, Google Play or aimyear.com), or it keeps renewing.'
      : 'Your AimYear data is deleted, but the sign-in could not be deleted. Try again, or write to valentina@aimyear.com.',
    ...(ok ? {} : { error: old.error ?? 'The sign-in could not be deleted; try again.' }),
    auth_user_deleted: old.auth_user_deleted,
    subscriptions_cancelled: false,
    deleted: { v4_documents: v4Docs, v4_rows: v4Rows, ...old.deleted, oauth_tokens: old.deleted.oauth_tokens + tokens.length, oauth_clients: clientsDeleted },
  };
}

const SHARED = ['pending', 'gate_log'] as const;

export function firestoreV4Delete(db: () => Firestore, root = v4Root()): V4DeleteBackend {
  return {
    async deleteTree(uid) {
      const d = db();
      const writer = d.bulkWriter();
      let n = 0;
      writer.onWriteResult(() => { n++; });
      await d.recursiveDelete(d.doc(`${root}/users/${uid}`), writer);
      await writer.close();
      return n;
    },
    async deleteRowsOf(uid) {
      const d = db();
      const out: Record<string, number> = {};
      for (const col of SHARED) {
        let n = 0;
        for (;;) {
          const snap = await d.collection(`${root}/${col}`).where('uid', '==', uid).limit(400).get();
          if (snap.empty) break;
          const batch = d.batch();
          snap.docs.forEach(x => batch.delete(x.ref));
          await batch.commit();
          n += snap.size;
          if (snap.size < 400) break;
        }
        out[col] = n;
      }
      return out;
    },
  };
}
