import {
  cancelMayaPayment, chargeMayaCard, deleteMayaCard, getMayaPayment, getMayaPaymentsByReference, MayaApiError,
  type MayaVaultPayment,
} from "@/lib/maya";
import { applyPaymentToOrder, PAYMENT_ORDER_COLUMNS } from "@/lib/maya-orders";
import { mayaItems, mayaRedirects, type Amounts, type PayableOrder } from "@/lib/maya-payable";
import type { getSupabaseAdmin } from "@/lib/supabase-admin";

/*
 * Gutguard Daily on a saved card (Maya Vault). The buyer saves a card on their first plan order
 * (/api/maya/vault, then /api/maya/vault/return); the daily job charges it for each refill.
 * Both charge through `chargeSavedCard`, so a charge always ends in applyPaymentToOrder (paid
 * receipt, plan start) exactly like a Checkout payment.
 *
 * Off unless MAYA_VAULT_ENABLED=on: it needs Vault-enabled Maya keys, and the card tables of
 * 20261211000000_shop_vault_cards_<schema>.sql.
 */

type ShopAdminClient = ReturnType<typeof getSupabaseAdmin>;

export const isVaultEnabled = () => process.env.MAYA_VAULT_ENABLED?.trim() === "on";

/** A saved card as `shop_vault_cards` holds it: Maya's ids only, never card data. */
export type VaultCard = {
  id: string;
  email: string;
  maya_customer_id: string;
  maya_card_id: string;
  card_token: string;
  brand: string | null;
  last4: string | null;
  status: string;
  order_id: string | null;
};

export const VAULT_CARD_COLUMNS = "id, email, maya_customer_id, maya_card_id, card_token, brand, last4, status, order_id";

export type ChargeResult =
  | { result: "paid" | "failed" | "pending" }
  /** Maya wants 3DS for this charge and the buyer is here to do it: send them there. */
  | { result: "verify"; url: string }
  /** This order was already tried today: nothing was charged now. */
  | { result: "skipped" };

/**
 * Charges `card` for `order`, at most once per order per Manila day.
 *
 * The attempt is written to shop_vault_charges BEFORE Maya is called: Maya charges a repeated
 * requestReferenceNumber again, so the unique (order_id, charged_on) is the only thing between
 * a refresh, a re-run or a race and a second charge.
 *
 * `buyerPresent` is false for the daily job: a charge Maya wants 3DS for is then cancelled,
 * because nobody is there to finish it and an open one would block the payment link.
 *
 * ponytail: a run that dies between the claim and Maya leaves a 'started' row and no charge;
 * the next day's attempt (or the payment link) covers it.
 */
export async function chargeSavedCard(
  supabase: ShopAdminClient,
  order: Pick<PayableOrder, "id" | "order_code" | "payment_attempts" | "maya_request_reference" | "items">,
  amounts: Amounts,
  card: VaultCard,
  origin: string,
  today: string,
  buyerPresent: boolean,
): Promise<ChargeResult> {
  // A charge still waiting at Maya must not be doubled by a new one.
  const waiting = await supabase.from("shop_vault_charges").select("id").eq("order_id", order.id).eq("status", "pending").limit(1);
  if (waiting.error) throw new Error(`vault charges not read: ${waiting.error.message}`);
  if (waiting.data?.length) return { result: "pending" };

  // Same numbering as Maya Checkout, so the webhook maps any reference back to this order.
  const before = Number(order.payment_attempts) || 0;
  const attempt = before + 1;
  const reference = attempt === 1 ? order.order_code : `${order.order_code}-${attempt}`;

  const claim = await supabase
    .from("shop_vault_charges")
    .insert({ order_id: order.id, card_id: card.id, charged_on: today, reference })
    .select("id")
    .single();
  if (claim.error) {
    if (claim.error.code === "23505") return { result: "skipped" };
    throw new Error(`vault charge not recorded: ${claim.error.message}`);
  }
  const chargeId = claim.data.id as string;
  const mark = (fields: Record<string, unknown>) => supabase.from("shop_vault_charges").update(fields).eq("id", chargeId);

  // Reserve the attempt on the order, like Checkout does. Lands only while no other payment
  // attempt started meanwhile.
  const bump = await supabase
    .from("shop_orders")
    .update({ payment_attempts: attempt, maya_request_reference: reference, maya_checkout_id: null, maya_checkout_url: null })
    .eq("id", order.id)
    .eq("payment_attempts", before)
    .neq("payment_status", "paid")
    .select("id")
    .maybeSingle();
  if (bump.error || !bump.data) {
    await mark({ status: "failed", error_message: "order changed before the charge" });
    return { result: "failed" };
  }

  let payment: MayaVaultPayment;
  try {
    payment = await chargeMayaCard(card.maya_customer_id, card.card_token, {
      amount: amounts.total,
      items: mayaItems(order),
      redirectUrl: mayaRedirects(origin, order.order_code),
      requestReferenceNumber: reference,
    });
  } catch (caught) {
    // Maya's own message (a decline reason). Never the request body: it names the card token.
    const message = caught instanceof Error ? caught.message : "Maya refused the charge.";
    await mark({ status: "failed", error_message: message.slice(0, 300) });
    await settleRefusedAttempt(supabase, order, { before, attempt, reference }, caught);
    return { result: "failed" };
  }

  // Reconcile and the next attempt read maya_checkout_id; for a vaulted charge that is the payment id.
  await supabase.from("shop_orders").update({ maya_checkout_id: payment.id }).eq("id", order.id);

  let status = String(payment.paymentStatus ?? payment.status ?? "");
  if (payment.verificationUrl && status !== "PAYMENT_SUCCESS") {
    if (buyerPresent) {
      await mark({ status: "pending", maya_payment_id: payment.id });
      return { result: "verify", url: payment.verificationUrl };
    }
    try {
      payment = await cancelMayaPayment(payment.id);
      status = String(payment.paymentStatus ?? payment.status ?? "");
    } catch (cancelError) {
      console.error("[vault] 3DS charge not cancelled", order.order_code, cancelError instanceof Error ? cancelError.message : cancelError);
      await mark({ status: "pending", maya_payment_id: payment.id, error_message: "Maya asked for 3DS" });
      return { result: "pending" };
    }
  }

  const { data, error } = await supabase.from("shop_orders").select(PAYMENT_ORDER_COLUMNS).eq("id", order.id).single();
  if (error || !data) throw new Error(`order re-read failed: ${error?.message ?? "no row"}`);
  const applied = await applyPaymentToOrder(supabase, data, payment);
  const result = applied.paymentStatus === "paid" ? "paid" : status === "PAYMENT_SUCCESS" || applied.paymentStatus === "review" ? "pending" : "failed";
  await mark({ status: result, maya_payment_id: payment.id, error_message: result === "failed" ? status.slice(0, 300) : null });
  return { result };
}

/**
 * Maya refused the charge call. The order must stay payable by link afterwards, and Checkout
 * will not start a new payment while an earlier attempt is unexplained. So: if Maya recorded a
 * payment for the reference, point the order at it (its failed status then explains it); if Maya
 * has none, hand the attempt number back. Anything unclear is left as it is, for staff.
 */
async function settleRefusedAttempt(
  supabase: ShopAdminClient,
  order: Pick<PayableOrder, "id" | "order_code" | "maya_request_reference">,
  tried: { before: number; attempt: number; reference: string },
  caught: unknown,
) {
  // A timeout or network error says nothing about whether Maya took the charge.
  if (!(caught instanceof MayaApiError) || caught.status >= 500) return;
  try {
    let payments: Awaited<ReturnType<typeof getMayaPaymentsByReference>> = [];
    try {
      payments = await getMayaPaymentsByReference(tried.reference);
    } catch (lookupError) {
      if (!(lookupError instanceof MayaApiError) || lookupError.status !== 404) throw lookupError;
    }
    const mine = supabase.from("shop_orders").update(
      payments.length === 1
        ? { maya_checkout_id: payments[0].id }
        : { payment_attempts: tried.before, maya_request_reference: order.maya_request_reference },
    ).eq("id", order.id).eq("payment_attempts", tried.attempt).eq("maya_request_reference", tried.reference);
    if (payments.length <= 1) await mine;
  } catch (settleError) {
    console.error("[vault] refused attempt not settled", order.order_code, settleError instanceof Error ? settleError.message : settleError);
  }
}

/**
 * Closes this order's earlier Maya payment or Checkout session (if any) before a saved card is
 * charged: a forgotten Maya tab paid later would take the money twice.
 * "paid": it was paid meanwhile (the order is now marked paid). "open": Maya would not cancel it.
 */
export async function closeEarlierCheckout(supabase: ShopAdminClient, orderId: string): Promise<"none" | "paid" | "open"> {
  const { data } = await supabase.from("shop_orders").select("maya_checkout_id").eq("id", orderId).maybeSingle();
  const checkoutId = (data as { maya_checkout_id: string | null } | null)?.maya_checkout_id;
  if (!checkoutId) return "none";
  try {
    const payment = await getMayaPayment(checkoutId);
    const status = String(payment.paymentStatus ?? payment.status ?? "");
    if (status === "PAYMENT_SUCCESS") {
      const { data: row } = await supabase.from("shop_orders").select(PAYMENT_ORDER_COLUMNS).eq("id", orderId).single();
      if (row) await applyPaymentToOrder(supabase, row, payment);
      return "paid";
    }
    if (["PAYMENT_FAILED", "AUTH_FAILED", "PAYMENT_EXPIRED", "PAYMENT_CANCELLED", "VOIDED", "REFUNDED"].includes(status)) return "none";
    const cancelled = await cancelMayaPayment(checkoutId);
    return String(cancelled.paymentStatus ?? cancelled.status ?? "") === "PAYMENT_CANCELLED" ? "none" : "open";
  } catch (caught) {
    // No payment record yet: the session was never opened, nothing can be paid on it.
    if (caught instanceof MayaApiError && (caught.status === 404 || /does not exist/i.test(caught.message))) return "none";
    console.error("[vault] earlier checkout check failed", caught instanceof Error ? caught.message : caught);
    return "open";
  }
}

/**
 * Stops charging this email's saved card: the row is marked removed and the card is deleted
 * from Maya's vault. True when a card was removed. Used when a plan is cancelled and by staff.
 * The Maya delete is best-effort: a removed row is never charged by this app either way.
 */
export async function removeSavedCard(supabase: ShopAdminClient, email: string): Promise<boolean> {
  const { data, error } = await supabase
    .from("shop_vault_cards")
    .update({ status: "removed", updated_at: new Date().toISOString() })
    .eq("email", email.trim().toLowerCase())
    .eq("status", "active")
    .select(VAULT_CARD_COLUMNS);
  if (error) throw new Error(`saved card not removed: ${error.message}`);
  for (const card of (data ?? []) as VaultCard[]) {
    await deleteMayaCard(card.maya_customer_id, card.card_token).catch((deleteError) =>
      console.error("[vault] card removed here but not at Maya", card.id, deleteError instanceof Error ? deleteError.message : deleteError),
    );
  }
  return Boolean(data?.length);
}
