import { loadCatalog, manilaDate, orderLineName } from "@/lib/catalog";
import { addDays, planRenewals, type PlanRow, type RenewalAction, type RenewalOrder } from "@/lib/plan-renewals";
import { sendPlanEmail } from "@/lib/plans";
import { estimateShippingWeight } from "@/lib/shipping";
import { getSupabaseAdmin } from "@/lib/supabase-admin";

/*
 * The daily Gutguard Daily job (GET /api/cron/plan-renewals). Reads the plans and their refill
 * orders, asks `planRenewals` what today needs, and does it with the service role. Safe to run
 * twice: a cycle write only lands while the plan is still as this run read it, and the unique
 * index on (plan_id, renewal_due) refuses a second refill for the same due date.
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

export async function runPlanRenewals(now = new Date()): Promise<RenewalRunResult> {
  const today = manilaDate(now);
  const supabase = getSupabaseAdmin();
  const result: RenewalRunResult = {
    today,
    done: { advance: 0, cancelOrder: 0, expire: 0, remind: 0, createOrder: 0 },
    errors: [],
  };

  const [planRows, orderRows, catalog] = await Promise.all([
    supabase.from("shop_plans").select(PLAN_COLUMNS),
    supabase
      .from("shop_orders")
      .select("id, plan_id, renewal_due, status, payment_status, renewal_reminded_at")
      .not("renewal_due", "is", null)
      .gte("renewal_due", addDays(today, -120)),
    loadCatalog(supabase),
  ]);
  const failed = planRows.error ?? orderRows.error;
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

  for (const action of planRenewals({ today, plans: [...plans.values()], orders })) {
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
      case "createOrder":
        return sendPlanEmail(supabase, await createRefillOrder(plans.get(action.planId)!, action.due), "renewal_link");
    }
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
