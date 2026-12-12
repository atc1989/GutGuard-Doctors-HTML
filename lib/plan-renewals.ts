/*
 * Gutguard Daily refills by payment link. Pure: the daily job loads the rows, asks
 * `planRenewals` what today needs, and does it. Ported from the gutguard repo's
 * lib/site/plan-renewals.ts, without skips or pauses. A plan with a saved card (Maya Vault) is
 * charged on the due date instead of being reminded; a declined card falls back to the link.
 *
 * The refill now due is plan.started_on + CYCLE_DAYS. Paying a refill, or letting one
 * expire unpaid, moves started_on to that refill's due date, so the next one is due
 * 30 days after the previous due date. An unpaid refill never ends the plan.
 */

/** A row of `shop_plans`. Dates are YYYY-MM-DD (Manila days). */
export type PlanRow = { id: string; status: string; started_on: string };

/** A refill order: a `shop_orders` row with `plan_id` and `renewal_due` set. */
export type RenewalOrder = {
  id: string;
  plan_id: string;
  renewal_due: string;
  status: string;
  payment_status: string;
  /** The due-day reminder was already sent. */
  reminded: boolean;
};

export type RenewalAction =
  | { type: "advance"; planId: string; startedOn: string }
  | { type: "cancelOrder"; orderId: string }
  | { type: "expire"; orderId: string; planId: string; startedOn: string }
  | { type: "remind"; orderId: string }
  | { type: "createOrder"; planId: string; due: string }
  /** Charge the saved card. `last`: no more tries after this one, a decline sends the pay link. */
  | { type: "charge"; orderId: string; last: boolean };

export const CYCLE_DAYS = 30;
/** The link goes out this many days before the due date. */
export const LINK_DAYS_BEFORE = 3;
/** Still unpaid this many days after the due date: the refill is cancelled, the plan goes on. */
export const EXPIRE_DAYS_AFTER = 7;
/** A saved card is charged on these days after the due date (0 = the due date), once a day. */
export const CHARGE_DAYS = [0, 1];
export const isLastChargeDay = (late: number) => late === CHARGE_DAYS[CHARGE_DAYS.length - 1];

export function addDays(day: string, days: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (negative when `to` is earlier). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export const dueDate = (plan: PlanRow) => addDays(plan.started_on, CYCLE_DAYS);

const isPaid = (o: RenewalOrder) => o.payment_status === "paid";
const isOpen = (o: RenewalOrder) => !isPaid(o) && o.payment_status !== "refunded" && o.status !== "cancelled";

/** Today's actions. Each step sees the plans as the earlier steps left them. */
export function planRenewals(input: {
  today: string;
  plans: PlanRow[];
  orders: RenewalOrder[];
  /** Ids of plans whose buyer has an active saved card. */
  cards?: Set<string>;
  /** Order id -> the days its card was already tried. */
  charged?: Map<string, string[]>;
}): RenewalAction[] {
  const { today, orders, cards = new Set<string>(), charged = new Map<string, string[]>() } = input;
  const plans = new Map(input.plans.map((p) => [p.id, { ...p }]));
  const actions: RenewalAction[] = [];
  const active = (id: string) => {
    const plan = plans.get(id);
    return plan?.status === "active" ? plan : undefined;
  };

  // 1. A paid refill moves the cycle to its due date, once that day has come.
  for (const order of orders) {
    const plan = active(order.plan_id);
    if (!plan || !isPaid(order) || order.renewal_due > today || plan.started_on >= order.renewal_due) continue;
    actions.push({ type: "advance", planId: plan.id, startedOn: order.renewal_due });
    plan.started_on = order.renewal_due;
  }

  // 2. Unpaid refills: cancel one whose plan ended or moved on, expire one a week late, else remind
  //    once. A saved card is charged on CHARGE_DAYS instead; after its last decline the job sends
  //    the card-failed email with the link, which counts as the reminder.
  const gone = new Set<string>();
  for (const order of orders.filter(isOpen)) {
    const plan = active(order.plan_id);
    if (!plan || dueDate(plan) !== order.renewal_due) {
      actions.push({ type: "cancelOrder", orderId: order.id });
      gone.add(order.id);
      continue;
    }
    const late = daysBetween(order.renewal_due, today);
    if (late >= EXPIRE_DAYS_AFTER) {
      actions.push({ type: "expire", orderId: order.id, planId: plan.id, startedOn: order.renewal_due });
      plan.started_on = order.renewal_due;
      gone.add(order.id);
    } else if (cards.has(plan.id) && CHARGE_DAYS.includes(late)) {
      if (!(charged.get(order.id) ?? []).includes(today)) {
        actions.push({ type: "charge", orderId: order.id, last: isLastChargeDay(late) });
      }
    } else if (late >= 0 && !order.reminded) {
      actions.push({ type: "remind", orderId: order.id });
    }
  }

  // 3. One link per due date, from 3 days before.
  for (const plan of plans.values()) {
    if (plan.status !== "active") continue;
    // The job did not run for a long time: cycles whose link would expire at once are passed over.
    while (daysBetween(dueDate(plan), today) >= EXPIRE_DAYS_AFTER) {
      plan.started_on = dueDate(plan);
      actions.push({ type: "advance", planId: plan.id, startedOn: plan.started_on });
    }
    const due = dueDate(plan);
    if (daysBetween(today, due) > LINK_DAYS_BEFORE) continue;
    const exists = orders.some(
      (o) => o.plan_id === plan.id && o.renewal_due === due && !gone.has(o.id) && (isPaid(o) || isOpen(o)),
    );
    if (!exists) actions.push({ type: "createOrder", planId: plan.id, due });
  }

  return actions;
}
