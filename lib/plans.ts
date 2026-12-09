import { isVaultEnabled, removeSavedCard } from "@/lib/maya-vault";
import { SHOP_SCHEMA, type getSupabaseAdmin } from "@/lib/supabase-admin";

// Server-only (service role). Gutguard Daily plan actions shared by the buyer's cancel link,
// the admin Plans screen and the daily job.

type ShopAdminClient = ReturnType<typeof getSupabaseAdmin>;

export type PlanEmailKind = "renewal_link" | "renewal_due" | "renewal_card" | "renewal_card_failed" | "plan_cancelled";

/** Plan emails hang off an order (the refill, or the plan's first order). Throws when not delivered. */
export async function sendPlanEmail(supabase: ShopAdminClient, orderId: string, kind: PlanEmailKind) {
  const { data, error } = await supabase.functions.invoke("send-shop-order-email", {
    body: { orderId, kind, schema: SHOP_SCHEMA },
  });
  if (error || (!data?.sent && !data?.duplicate && !data?.skipped)) throw new Error(`Plan email (${kind}) was not sent.`);
}

/**
 * Cancels an active plan: no more refills, any refill not yet paid is cancelled (a paid one
 * still ships), and a saved card is removed so it is never charged again. False when the plan
 * was not active. The confirmation email is best-effort:
 * the plan is already cancelled, and the cancel page says so.
 */
export async function cancelPlan(supabase: ShopAdminClient, planId: string): Promise<boolean> {
  const now = new Date().toISOString();
  const { data: plan, error } = await supabase
    .from("shop_plans")
    .update({ status: "cancelled", cancelled_at: now, updated_at: now })
    .eq("id", planId)
    .eq("status", "active")
    .select("id, first_order_id, email")
    .maybeSingle();
  if (error) throw new Error("Could not cancel the plan.");
  if (!plan) return false;

  const refills = await supabase
    .from("shop_orders")
    .update({ status: "cancelled" })
    .eq("plan_id", planId)
    .not("renewal_due", "is", null)
    .neq("payment_status", "paid")
    .neq("status", "cancelled");
  // The plan is cancelled either way; the daily job cancels a leftover refill on its next run.
  if (refills.error) console.error("Plan cancelled but its open refill was not", planId, refills.error.message);

  // Before the email, which tells the buyer whether a card was removed.
  if (isVaultEnabled() && plan.email) {
    await removeSavedCard(supabase, plan.email).catch((cardError) =>
      console.error("Plan cancelled but its saved card was not removed", planId, cardError),
    );
  }

  if (plan.first_order_id) {
    await sendPlanEmail(supabase, plan.first_order_id, "plan_cancelled").catch((emailError) =>
      console.error("Plan cancelled email failed", planId, emailError),
    );
  }
  return true;
}
