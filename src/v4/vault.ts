/**
 * The aim vault, pure (rules vault.*): where each item stands against the path, the order items
 * come back in, and recall's search. Ported from the idea treasury (branch idea-treasury,
 * src/domain/ideas.ts) to the v4 path and names: stages instead of milestones, ideas waiting /
 * taken / done / let_go, and three more kinds next to ideas (person, decision, note).
 *
 * An item waits for one stage. While that stage is current (the first open stage of its
 * track), the item "fits now". When its stage closes before the item was used, it is placed
 * again.
 */
import { currentStages } from './path.js';
import { isOpen, type Path, type VaultItem } from './types.js';

/** How an item shows: an idea's stored status, with waiting split by where it stands. Other kinds: fits_now / waiting / unplaced. */
export type ItemState = 'fits_now' | 'waiting' | 'unplaced' | 'taken' | 'done' | 'let_go';

export const currentStageIds = (p: Path) => new Set(currentStages(p).map(s => s.id));

export function itemState(v: VaultItem, p: Path, current = currentStageIds(p)): ItemState {
  if (v.kind === 'idea' && (v.status === 'let_go' || v.status === 'done')) return v.status;
  if (v.kind === 'idea' && v.status === 'taken') {
    // The step it became is done: the idea is made real.
    const step = v.step ? p.steps.find(s => s.id === v.step) : undefined;
    return step?.status === 'done' ? 'done' : 'taken';
  }
  if (!v.stage) return v.track && p.tracks.some(t => t.id === v.track) ? 'waiting' : 'unplaced';
  const st = p.stages.find(x => x.id === v.stage);
  // Its stage closed or is gone before the item was used: placed again.
  if (!st || !isOpen(st.status)) return 'unplaced';
  return current.has(st.id) ? 'fits_now' : 'waiting';
}

/** An open item with no open stage to wait for: placed again (by the agent, or AimYear for Pro). */
export const needsPlacing = (v: VaultItem, p: Path) => (v.kind !== 'idea' || v.status === 'waiting') && itemState(v, p) === 'unplaced';

export interface ItemView {
  id: string; kind: VaultItem['kind']; text: string; name: string | null; people: string[]; state: ItemState;
  stage: { id: string; title: string; due: string | null } | null;
  track: { id: string; title: string } | null;
  fit: string; placed_by: VaultItem['placed_by']; step: string | null; source: VaultItem['source'];
  created_at: string; updated_at: string;
}

const ORDER: ItemState[] = ['fits_now', 'taken', 'waiting', 'unplaced', 'done', 'let_go'];

/**
 * Items as the tools show them, in the order they come back: fits now first (the stage due
 * soonest, then the item that waited longest), then taken, then waiting in path order, then not
 * placed (newest first), then done and let go.
 */
export function itemViews(items: VaultItem[], p: Path): ItemView[] {
  const current = currentStageIds(p);
  const pos = new Map(p.stages.map((s, i) => [s.id, i]));
  const views = items.map(v => {
    const st = v.stage ? p.stages.find(x => x.id === v.stage) : undefined;
    const trackId = st?.track ?? v.track;
    const t = trackId ? p.tracks.find(x => x.id === trackId) : undefined;
    const state = itemState(v, p, current);
    return {
      view: {
        id: v.id, kind: v.kind, text: v.text, name: v.name, people: v.people, state,
        stage: st && state !== 'unplaced' ? { id: st.id, title: st.title, due: st.due } : null,
        track: t ? { id: t.id, title: t.title } : null,
        fit: v.fit, placed_by: v.placed_by, step: v.step, source: v.source, created_at: v.created_at, updated_at: v.updated_at,
      } satisfies ItemView,
      due: st?.due ?? '9999', at: pos.get(st?.id ?? '') ?? 1e3,
    };
  });
  views.sort((a, b) => {
    const s = ORDER.indexOf(a.view.state) - ORDER.indexOf(b.view.state);
    if (s) return s;
    switch (a.view.state) {
      case 'fits_now': return a.due.localeCompare(b.due) || a.view.created_at.localeCompare(b.view.created_at);
      case 'waiting': return a.at - b.at || a.view.created_at.localeCompare(b.view.created_at);
      default: return b.view.updated_at.localeCompare(a.view.updated_at);
    }
  });
  return views.map(v => v.view);
}

/** "the item" in a sentence: quoted, cut at a word near 90 characters. */
export function quote(text: string, max = 90): string {
  const t = text.trim().replace(/\s+/g, ' ');
  if (t.length <= max) return `"${t}"`;
  const cut = t.slice(0, max);
  return `"${cut.slice(0, Math.max(cut.lastIndexOf(' '), max - 20)).trimEnd()}…"`;
}

/** Ideas that now fit after a stage closed and the next became current: said with the answer that closed it. */
export function nowFitText(items: VaultItem[], before: Path, after: Path): string {
  const was = currentStageIds(before), now = currentStageIds(after);
  const fresh = itemViews(items.filter(v => v.kind === 'idea'), after).filter(v => v.state === 'fits_now' && v.stage && !was.has(v.stage.id) && now.has(v.stage.id));
  if (!fresh.length) return '';
  const top = fresh.slice(0, 3).map(v => quote(v.text)).join('; ');
  return ` ${fresh.length === 1 ? 'An idea from the vault fits' : `${fresh.length} ideas from the vault fit`} "${fresh[0].stage!.title}" now: ${top}. Offer to turn ${fresh.length === 1 ? 'it' : 'the best one'} into a step (set_path, then edit_memory status taken).`;
}

/**
 * recall's search: every word of the query must appear in the item's text, name, people or fit
 * (case and accents ignored). This is the person's own search, not a classifier.
 */
export function matches(v: VaultItem, query: string): boolean {
  const norm = (s: string) => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
  const hay = norm([v.text, v.name ?? '', v.people.join(' '), v.fit].join(' '));
  return norm(query).split(/\s+/).filter(Boolean).every(w => hay.includes(w));
}

export const aboutPerson = (v: VaultItem, person: string) => {
  const p = person.trim().toLowerCase();
  return !!p && ((v.name ?? '').toLowerCase().includes(p) || v.people.some(x => x.toLowerCase().includes(p)) || v.text.toLowerCase().includes(p));
};
