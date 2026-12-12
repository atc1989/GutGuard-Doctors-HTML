import { NextResponse } from "next/server";
import { manilaDate } from "@/lib/catalog";
import { getMayaCard, isMayaConfigured } from "@/lib/maya";
import { mayaRedirects, PAYABLE_ORDER_COLUMNS, priceOrder, shopOrigin, type PayableOrder } from "@/lib/maya-payable";
import { chargeSavedCard, isVaultEnabled, VAULT_CARD_COLUMNS, type VaultCard } from "@/lib/maya-vault";
import { getSupabaseAdmin, isSupabaseAdminConfigured } from "@/lib/supabase-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/maya/vault/return?card=<id>  where Maya sends the buyer after verifying a saved card.
 *   -> 303 to the order page with ?p=success|failure (it confirms the outcome with Maya)
 *   -> 303 to Maya's 3DS page when Maya asks 3DS on the charge too
 *
 * Trusts nothing in the URL but the row id: the card's state is read from Maya, the amount from
 * the catalog. Safe to hit twice: a paid order is never charged again, and a charge runs at most
 * once per order per day (chargeSavedCard).
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function GET(request: Request) {
  const origin = shopOrigin(request);
  const shop = NextResponse.redirect(`${origin}/shop`, 303);
  if (!isVaultEnabled() || !isMayaConfigured || !isSupabaseAdminConfigured) return shop;

  const cardId = new URL(request.url).searchParams.get("card") ?? "";
  if (!UUID.test(cardId)) return shop;

  const supabase = getSupabaseAdmin();
  const { data: cardRow } = await supabase.from("shop_vault_cards").select(VAULT_CARD_COLUMNS).eq("id", cardId).maybeSingle();
  const card = cardRow as VaultCard | null;
  if (!card?.order_id) return shop;

  const { data: orderRow } = await supabase.from("shop_orders").select(PAYABLE_ORDER_COLUMNS).eq("id", card.order_id).maybeSingle();
  const order = orderRow as PayableOrder | null;
  if (!order) return shop;
  const to = (outcome: "success" | "failure") => NextResponse.redirect(mayaRedirects(origin, order.order_code)[outcome], 303);

  try {
    if (card.status === "pending") {
      const state = await cardState(card);
      if (state !== "VERIFIED") {
        // Still PREVERIFICATION: Maya may not have finished, so the row stays pending (a second
        // visit can still activate it). Any other state is a real failure.
        if (state !== "PREVERIFICATION") {
          await supabase.from("shop_vault_cards").update({ status: "failed", updated_at: new Date().toISOString() }).eq("id", card.id);
        }
        return to("failure");
      }
      await activate(supabase, card);
    } else if (card.status !== "active") {
      return to("failure");
    }

    if (order.payment_status === "paid") return to("success");
    if (order.payment_method !== "maya" || order.payment_status === "refunded" || order.status === "cancelled") return to("failure");
    const priced = await priceOrder(supabase, order);
    if ("error" in priced) return to("failure");

    const charged = await chargeSavedCard(supabase, order, priced.amounts, card, origin, manilaDate(new Date()), true);
    if (charged.result === "verify") return NextResponse.redirect(charged.url, 303);
    if (charged.result === "skipped") {
      // Already tried today (a refresh): show what that try did, never a success it did not have.
      const { data: row } = await supabase.from("shop_orders").select("payment_status").eq("id", order.id).maybeSingle();
      return to(row?.payment_status === "paid" ? "success" : "failure");
    }
    return to(charged.result === "failed" ? "failure" : "success");
  } catch (caught) {
    console.error("[vault] return failed", order.order_code, caught instanceof Error ? caught.message : caught);
    return to("failure");
  }
}

/** Maya can redirect a moment before it marks the card VERIFIED: ask up to 3 times, 1.5 s apart. */
async function cardState(card: VaultCard): Promise<string> {
  for (let attempt = 1; ; attempt++) {
    const { state } = await getMayaCard(card.maya_customer_id, card.card_token);
    if (state !== "PREVERIFICATION" || attempt === 3) return state;
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

/**
 * One active card per email: the newest replaces the one before. The old card is retired first
 * (the unique index allows one active row), and put back if the new one cannot be activated, so a
 * failed swap never leaves the buyer without a card.
 * ponytail: the retired card stays vaulted at Maya; it is never charged by this app again.
 */
async function activate(supabase: ReturnType<typeof getSupabaseAdmin>, card: VaultCard): Promise<void> {
  const now = new Date().toISOString();
  const { data: retired } = await supabase
    .from("shop_vault_cards")
    .update({ status: "removed", updated_at: now })
    .eq("email", card.email)
    .eq("status", "active")
    .select("id");
  const { error } = await supabase.from("shop_vault_cards").update({ status: "active", updated_at: now }).eq("id", card.id);
  if (!error) return;
  const ids = (retired ?? []).map((row) => String(row.id));
  if (ids.length) await supabase.from("shop_vault_cards").update({ status: "active", updated_at: now }).in("id", ids);
  throw new Error(`card not activated: ${error.message}`);
}
