/**
 * The day plan and routines (proposals/backend-redesign.md, "The day and the week"): set_plan /
 * edit_plan_item, get_routines / set_routines. A day's plan holds one main step toward the aim
 * (rule plan.one_main) and whatever else the person likes; routines repeat on weekdays or count
 * up to a number a week, and the server adds them to each matching day. Ticking an item or a
 * routine is not an entry: work toward the aim goes on the record as an entry (edit_plan_item
 * with `what` records one through add_entry).
 */
import { randomUUID } from 'node:crypto';
import { addDays, isValidDate, isoWeekday, weekStart } from '../dates.js';
import { done, needsChanges, refused, saved, type Reply } from './envelope.js';
import { planSpec, routinesSpec, type PlanInput, type RoutineInput } from './gate/specs-path.js';
import type { V4Service } from './service.js';
import { isOpen, type DayPlan, type Routine } from './types.js';

export const routineId = (r: Routine) => `routine:${r.id}`;

/** The routines due on a date: those on its weekday, and those counted a week that are not yet met. */
export interface RoutineDue { id: string; title: string; minimum: string | null; per_week: number | null; this_week: number | null; done: boolean; level: 'full' | 'minimum' | null }
export function routinesFor(list: Routine[], date: string, weekPlans: DayPlan[]): RoutineDue[] {
  const wd = isoWeekday(date);
  return list.flatMap((r): RoutineDue[] => {
    const tick = weekPlans.find(p => p.date === date)?.ticks[r.id] ?? null;
    if (r.per_week) {
      const count = weekPlans.reduce((n, p) => n + (p.ticks[r.id]?.count ?? 0), 0);
      if (count >= r.per_week && !tick) return [];
      return [{ id: routineId(r), title: r.title, minimum: r.minimum, per_week: r.per_week, this_week: count, done: !!tick, level: tick?.level ?? null }];
    }
    if (!r.days.includes(wd)) return [];
    return [{ id: routineId(r), title: r.title, minimum: r.minimum, per_week: null, this_week: null, done: !!tick, level: tick?.level ?? null }];
  });
}

export class V4Plans {
  constructor(private svc: V4Service) {}
  private get k() { return this.svc.kit(); }

  private async today() { const ctx = await this.k.context(); return ctx; }

  /** The day's plan as tools show it: the items, then the routines due that day. */
  async dayView(date: string) {
    const k = this.k;
    const [plan, routines, weekPlans] = await Promise.all([k.store.getPlan(date), k.store.getRoutines(), k.store.listPlans(weekStart(date), addDays(weekStart(date), 6))]);
    const items = plan?.items ?? [];
    return { date, main: items.find(i => i.main) ?? null, items, routines: routinesFor(routines, date, weekPlans) };
  }

  async setPlan(a: { date?: string; items: PlanInput[] }): Promise<Reply> {
    const ctx = await this.today();
    const date = a.date ?? ctx.today;
    if (!isValidDate(date) || date < addDays(ctx.today, -1) || date > addDays(ctx.today, 14)) return needsChanges([{ field: 'date', problem: 'A plan is for yesterday, today or up to 14 days ahead.', example: ctx.today }]);
    const path = await this.k.store.getPath();
    const r = await this.k.gate.review(planSpec(this.k.gate.rules, { path, hasAim: !!ctx.aim }), { items: a.items }, ctx);
    if (!r.ok) return r.reply;
    const old = await this.k.store.getPlan(date);
    const nowIso = this.k.now().toISOString();
    const items = r.fields.items.map(it => {
      const prev = it.id ? old?.items.find(x => x.id === it.id) : undefined;
      return { id: prev?.id ?? randomUUID().slice(0, 8), title: it.title, main: !!it.main, step: it.step ?? null, area: it.area ?? null, done: prev?.done ?? false, done_at: prev?.done_at ?? null };
    });
    await this.k.store.savePlan({ date, items, ticks: old?.ticks ?? {}, updated_at: nowIso });
    const main = items.find(i => i.main);
    const notHard = main && r.fields.main_hard === false ? ' The main step is preparation, not the hard part (rule method.hard_first): if a hard step can be done with what exists now, make that the main step.' : '';
    const vague = main && r.fields.main_concrete === false ? ' The main step is vague: say what will exist or who will be asked when it is done.' : '';
    return saved(`Plan for ${date} saved${main ? `: main step "${main.title}"` : ''}, ${items.length} item${items.length === 1 ? '' : 's'}.${notHard}${vague}`, r.changes, { plan: await this.dayView(date), main_hard: r.fields.main_hard ?? null }, r.reviewed_by);
  }

  /**
   * One item or routine of a day: done or not (a routine: level full or minimum), a new title,
   * or removed. With `what` (what changed), done also records an entry through add_entry.
   */
  async editPlanItem(a: { date?: string; id: string; done?: boolean; level?: 'full' | 'minimum'; title?: string; remove?: boolean; what?: string }): Promise<Reply> {
    const ctx = await this.today();
    const date = a.date ?? ctx.today;
    if (!isValidDate(date)) return needsChanges([{ field: 'date', problem: 'date is YYYY-MM-DD.', example: ctx.today }]);
    const k = this.k;
    const nowIso = k.now().toISOString();
    const plan: DayPlan = (await k.store.getPlan(date)) ?? { date, items: [], ticks: {}, updated_at: nowIso };
    if (a.id.startsWith('routine:')) {
      const rid = a.id.slice(8);
      const routine = (await k.store.getRoutines()).find(r => r.id === rid);
      if (!routine) return refused(`No routine ${rid}. get_routines shows them.`, { code: 'not_found' });
      if (a.done === false || a.remove) delete plan.ticks[rid];
      else plan.ticks[rid] = { level: a.level ?? 'full', count: 1, at: nowIso };
      plan.updated_at = nowIso;
      await k.store.savePlan(plan);
      const recorded = a.what && plan.ticks[rid] ? await this.svc.addEntry({ what: a.what }, { routines: false }) : null;
      return done(plan.ticks[rid] ? `Ticked "${routine.title}"${plan.ticks[rid].level === 'minimum' ? ' (the bad-day minimum)' : ''}.` : `"${routine.title}" is open again.`, { plan: await this.dayView(date), ...(recorded ? { entry: recorded } : {}) });
    }
    const item = plan.items.find(i => i.id === a.id);
    if (!item) return refused(`No plan item ${a.id} on ${date}. get_brief shows today's ids.`, { code: 'not_found' });
    if (a.remove) {
      if (item.main && !item.done) return needsChanges([{ field: 'remove', problem: 'The main step cannot be removed alone: send a new plan with set_plan, with another main step.', example: '' }]);
      plan.items = plan.items.filter(i => i.id !== a.id);
    } else {
      if (a.title !== undefined) {
        const t = a.title.trim().replace(/\s+/g, ' ');
        if (t.length < 3) return needsChanges([{ field: 'title', problem: 'Name the item.', example: 'email 10 people from the waitlist' }]);
        item.title = t;
      }
      if (a.done !== undefined) { item.done = a.done; item.done_at = a.done ? nowIso : null; }
    }
    plan.updated_at = nowIso;
    await k.store.savePlan(plan);
    const recorded = a.what && item.done && !a.remove ? await this.svc.addEntry({ what: a.what }) : null;
    const step = item.step ? (await k.store.getPath()).steps.find(s => s.id === item.step) : null;
    const stepHint = item.done && step && isOpen(step.status) ? ` If "${step.title}" is finished, end it with edit_step (done with a done_note).` : '';
    const recordHint = item.done && !recorded && item.main ? ' Record what changed with add_entry, so it counts toward the aim.' : '';
    return done(`${a.remove ? `Removed "${item.title}".` : item.done ? `Done: "${item.title}".` : `Saved "${item.title}".`}${stepHint}${recordHint}`, { plan: await this.dayView(date), ...(recorded ? { entry: recorded } : {}) });
  }

  async getRoutines(): Promise<Reply> {
    const ctx = await this.today();
    const list = await this.k.store.getRoutines();
    const today = await this.dayView(ctx.today);
    return done(list.length ? `${list.length} routine${list.length === 1 ? '' : 's'}; today: ${today.routines.map(r => `"${r.title}"${r.done ? ' (done)' : ''}`).join(', ') || 'none due'}.` : 'No routines yet. A routine is a small step that repeats ("talk with one person on Reddit" on weekdays, or "talk to 5 people a week"), with an optional bad-day minimum.', { routines: list, today: today.routines });
  }

  async setRoutines(a: { routines: RoutineInput[] }): Promise<Reply> {
    const ctx = await this.today();
    const r = await this.k.gate.review(routinesSpec(this.k.gate.rules, { hasAim: !!ctx.aim }), { routines: a.routines }, ctx);
    if (!r.ok) return r.reply;
    const old = await this.k.store.getRoutines();
    const list: Routine[] = r.fields.routines.map(x => ({ id: (x.id && old.some(o => o.id === x.id) ? x.id : randomUUID().slice(0, 8)), title: x.title, minimum: x.minimum ?? null, days: x.days ?? [1, 2, 3, 4, 5, 6, 7], per_week: x.per_week ?? null, area: x.area ?? null, toward_aim: x.toward_aim ?? null }));
    await this.k.store.saveRoutines(list);
    const toward = list.filter(x => x.toward_aim).length;
    return saved(`Saved ${list.length} routine${list.length === 1 ? '' : 's'}${ctx.aim && list.length ? `, ${toward} toward the aim` : ''}. They show up in each matching day's plan.`, r.changes, { routines: list }, r.reviewed_by);
  }
}
