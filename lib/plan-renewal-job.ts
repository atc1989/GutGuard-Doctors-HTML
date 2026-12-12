import { loadCatalog, manilaDate, orderLineName, verifyRefillAmounts } from "@/lib/catalog";
import { PAYABLE_ORDER_COLUMNS, type PayableOrder } from "@/lib/maya-payable";
import { chargeSavedCard, closeEarlierCheckout, isVaultEnabled, VAULT_CARD_COLUMNS, type VaultCard } from "@/lib/maya-vault";
import {
  addDays, CHARGE_DAYS, daysBetween, isLastChargeDay, planRenewals, type PlanRow, type RenewalAction, type RenewalOrder,
} from "@/lib/plan-renewals";
import { sendPlanEmail } from "@/lib/plans";
import { estimateShippingWeight } from "@/lib/shipping";
import { getSupabaseAdmin } from "@/lib/supabase-admin";

/*
 * The daily Gutguard Daily job (GET /api/cron/plan-renewals). Reads the plans and their refill
 * orders, asks `planRenewals` what today needs, and does it with the service role. Safe to run
 * twice: a cycle write only lands while the plan is still as this run read it, and the unique
 * index on (plan_id, renewal_due) refuses a second refill for the same due date. With Maya
 * Vault on, a plan whose buyer saved a card is charged on the due date (at most once a day per
 * order: shop_vault_charges) and gets the payment link only if the card is declined twice.
 */

type Plan = PlanRow & {
  email: string; product_id: string; price: number; referral_slug: string | null;
  first_name: string; last_name: string; mobile: string;
  address: string; barangay: string; city: string; province: string; zip: string;
  /** A gifted plan: who every refill is delivered to. */
  recipient_name: string | null; recipient_mobile: string | null;
};

export type RenewalRunResult = { today: string; done: Record<RenewalAction["type"], number>; errors: string[] };

const PLAN_COLUMNS =
  "id, status, started_on, email, product_id, price, referral_slug, first_name, last_name, mobile, address, barangay, city, province, zip, recipient_name, recipient_mobile";

/** `origin`: the shop's own address, where Maya sends a buyer back to after a charge. */
export async function runPlanRenewals(origin: string, now = new Date()): Promise<RenewalRunResult> {
  const today = manilaDate(now);
  const supabase = getSupabaseAdmin();
  const result: RenewalRunResult = {
    today,
    done: { advance: 0, cancelOrder: 0, expire: 0, remind: 0, createOrder: 0, charge: 0 },
    errors: [],
  };

  const vault = isVaultEnabled();
  const none = { data: [], error: null };
  const [planRows, orderRows, catalog, cardRows, chargeRows] = await Promise.all([
    supabase.from("shop_plans").select(PLAN_COLUMNS),
    supabase
      .from("shop_orders")
      .select("id, plan_id, renewal_due, status, payment_status, renewal_reminded_at")
      .not("renewal_due", "is", null)
      .gte("renewal_due", addDays(today, -120)),
    loadCatalog(supabase),
    vault ? supabase.from("shop_vault_cards").select(VAULT_CARD_COLUMNS).eq("status", "active") : none,
    vault ? supabase.from("shop_vault_charges").select("order_id, charged_on").gte("charged_on", addDays(today, -7)) : none,
  ]);
  const failed = planRows.error ?? orderRows.error ?? cardRows.error ?? chargeRows.error;
  if (failed) throw new Error(`plan renewals: could not read rows (${failed.message})`);

  const plans = new Map(((planRows.data ?? []) as Plan[]).map((plan) => [plan.id, plan]));
  // Each plan's cycle start as the database has it; planRenewals works on its own copies.
  const startedOn = new Map([...plans.values()].map((plan) => [plan.id, plan.started_on]));
  const orders: RenewalOrder[] = (orderRows.data ?? []).map((row) => ({
    id: row.id,
    plan_id: row.plan_id,
    renewal_due: row.renewal_due,
    status: row.status,
    payment_status: row.payment_status,
    reminded: Boolean(row.renewal_reminded_at),
  }));

  // A card belongs to an email, like a plan: the active card of the plan's email pays its refills.
  const cards = new Map(((cardRows.data ?? []) as VaultCard[]).map((card) => [card.email, card]));
  const charged = new Map<string, string[]>();
  for (const row of (chargeRows.data ?? []) as { order_id: string; charged_on: string }[]) {
    charged.set(row.order_id, [...(charged.get(row.order_id) ?? []), row.charged_on]);
  }
  const plansWithCard = new Set([...plans.values()].filter((plan) => cards.has(plan.email)).map((plan) => plan.id));

  for (const action of planRenewals({ today, plans: [...plans.values()], orders, cards: plansWithCard, charged })) {
    try {
      await apply(action);
      result.done[action.type] += 1;
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      console.error("[plan-renewals]", JSON.stringify(action), message);
      result.errors.push(`${action.type}: ${message}`);
    }
  }
  return result;

  async function apply(action: RenewalAction): Promise<void> {
    switch (action.type) {
      case "advance":
        return moveCycle(action.planId, action.startedOn);
      case "cancelOrder":
        return cancelOrder(action.orderId);
      case "expire":
        await cancelOrder(action.orderId);
        return moveCycle(action.planId, action.startedOn);
      case "remind": {
        await sendPlanEmail(supabase, action.orderId, "renewal_due");
        const { error } = await supabase
          .from("shop_orders").update({ renewal_reminded_at: new Date().toISOString() }).eq("id", action.orderId);
        if (error) throw new Error(error.message);
        return;
      }
      case "createOrder": {
        const plan = plans.get(action.planId)!;
        const orderId = await createRefillOrder(plan, action.due);
        const hasCard = cards.has(plan.email);
        await sendPlanEmail(supabase, orderId, hasCard ? "renewal_card" : "renewal_link");
        // Made on or after its due day (a missed run): charge it now, not on the next run.
        // planRenewals only charges orders that already existed when it read them.
        const late = daysBetween(action.due, today);
        if (hasCard && CHARGE_DAYS.includes(late)) await charge(orderId, isLastChargeDay(late));
        return;
      }
      case "charge":
        return charge(action.orderId, action.last);
    }
  }

  /**
   * Charges the saved card for this refill, at the plan's price. Anything but paid counts as not
   * charged: a decline, a charge Maya wants 3DS for (nobody is there to do it), or an earlier
   * payment link still open at Maya. After the last try the buyer gets the card-failed email
   * with the payment link, which also stands in for the due-day reminder.
   */
  async function charge(orderId: string, last: boolean): Promise<void> {
    const { data, error } = await supabase.from("shop_orders").select(PAYABLE_ORDER_COLUMNS).eq("id", orderId).single();
    if (error || !data) throw new Error(`order ${orderId} not read`);
    const order = data as PayableOrder;
    if (order.payment_status === "paid") return;
    const plan = order.plan_id ? plans.get(order.plan_id) : undefined;
    const card = plan ? cards.get(plan.email) : undefined;
    if (!plan || plan.status !== "active" || !card) throw new Error(`order ${order.order_code}: no active plan with a saved card`);
    const amounts = verifyRefillAmounts(order, plan);
    if (!amounts) throw new Error(`order ${order.order_code}: refill totals could not be verified`);

    const earlier = await closeEarlierCheckout(supabase, order.id);
    if (earlier === "paid") return;
    const result = earlier === "open" ? "open" : (await chargeSavedCard(supabase, order, amounts, card, origin, today, false)).result;
    if (result === "paid" || result === "skipped") return;

    console.warn("[plan-renewals] card not charged", order.order_code, result, last ? "(last try)" : "");
    if (!last) return;
    await sendPlanEmail(supabase, orderId, "renewal_card_failed");
    const reminded = await supabase.from("shop_orders").update({ renewal_reminded_at: new Date().toISOString() }).eq("id", orderId);
    if (reminded.error) throw new Error(reminded.error.message);
  }

  /** Compare-and-set: lands only while the plan is active and still where this run last saw it. */
  async function moveCycle(planId: string, to: string): Promise<void> {
    const { data, error } = await supabase
      .from("shop_plans")
      .update({ started_on: to, updated_at: new Date().toISOString() })
      .eq("id", planId)
      .eq("status", "active")
      .eq("started_on", startedOn.get(planId) ?? "")
      .select("id");
    if (error) throw new Error(error.message);
    if (!data?.length) throw new Error(`plan ${planId} changed meanwhile; the next run decides again`);
    startedOn.set(planId, to);
  }

  /** Cancels an unpaid order. A paid one is never touched. */
  async function cancelOrder(orderId: string): Promise<void> {
    const { error } = await supabase
      .from("shop_orders").update({ status: "cancelled" }).eq("id", orderId).neq("payment_status", "paid");
    if (error) throw new Error(error.message);
  }

  /**
   * One refill order for this plan and due date: the plan's product at the price agreed at
   * sign-up, free delivery, to the plan's delivery details, with the first order's referral so
   * the partner is credited like any paid order. Returns the order id.
   */
  async function createRefillOrder(plan: Plan, due: string): Promise<string> {
    // Any status: hiding a plan product stops new sign-ups, not the refills of existing plans.
    const product = catalog.products.find((candidate) => candidate.id === plan.product_id && candidate.kind === "plan");
    if (!product) throw new Error(`plan ${plan.id}: product ${plan.product_id} not found`);
    const items = [{ id: product.id, name: orderLineName(product), caps: product.caps, price: plan.price, qty: 1 }];

    const { data, error } = await supabase.rpc("create_shop_order", {
      p_first_name: plan.first_name,
      p_last_name: plan.last_name,
      p_email: plan.email,
      p_mobile: plan.mobile,
      p_address: plan.address,
      p_city: plan.city,
      p_province: plan.province,
      p_barangay: plan.barangay,
      p_zip: plan.zip,
      p_province_code: null,
      p_city_municipality_code: null,
      p_barangay_code: null,
      p_shipping_region: "Free delivery",
      p_shipping_fee: 0,
      p_shipping_weight_grams: estimateShippingWeight(items),
      p_total_amount: plan.price,
      p_items: items,
      p_subtotal: plan.price,
      p_payment_method: "maya",
      p_referral_slug: plan.referral_slug,
    });
    const row = (Array.isArray(data) ? data[0] : data) as { id?: string } | null;
    if (error || !row?.id) throw new Error(error?.message ?? "create_shop_order returned no order");

    const mark = await supabase.from("shop_orders").update({
      plan_id: plan.id,
      renewal_due: due,
      recipient_name: plan.recipient_name,
      recipient_mobile: plan.recipient_mobile,
    }).eq("id", row.id);
    if (mark.error) {
      // Most likely a refill for this due date already exists (two runs at once): drop this one.
      await supabase.from("shop_orders").update({ status: "cancelled" }).eq("id", row.id);
      throw new Error(`could not mark refill order: ${mark.error.message}`);
    }
    return row.id;
  }
}
