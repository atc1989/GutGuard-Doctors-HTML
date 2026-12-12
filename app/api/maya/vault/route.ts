import { NextResponse } from "next/server";
import { createMayaCard, createMayaCustomer, isMayaConfigured } from "@/lib/maya";
import {
  checkoutCodeProblem, mayaBuyer, orderPageUrl, PAYABLE_ORDER_COLUMNS, priceOrder, shopOrigin, type PayableOrder,
} from "@/lib/maya-payable";
import { closeEarlierCheckout, isVaultEnabled } from "@/lib/maya-vault";
import { getSupabaseAdmin, isSupabaseAdminConfigured } from "@/lib/supabase-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/maya/vault  body { orderId, paymentTokenId }  (Gutguard Daily, "charge my card for each refill")
 *   -> 200 { verificationUrl }               send the buyer there (3DS and Maya's card check, once)
 *   -> 200 { alreadyPaid: true, orderUrl }
 *   -> 400 / 403 (checkout code needed) / 404 / 409 / 502 (Maya refused) / 503 (not configured or Vault off)
 *
 * The browser tokenized the card with Maya's public key; only the token comes here, never a card
 * number. Creates the Maya customer and attaches the card; Maya sends the buyer back to
 * /api/maya/vault/return, which activates the card and charges this first order.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(request: Request) {
  if (!isVaultEnabled() || !isMayaConfigured || !isSupabaseAdminConfigured) {
    return NextResponse.json({ error: "Card saving is not available." }, { status: 503 });
  }

  const body = (await request.json().catch(() => null)) as { orderId?: unknown; paymentTokenId?: unknown } | null;
  const orderId = typeof body?.orderId === "string" ? body.orderId.trim() : "";
  const paymentTokenId = typeof body?.paymentTokenId === "string" ? body.paymentTokenId.trim() : "";
  if (!UUID.test(orderId) || paymentTokenId.length < 10 || paymentTokenId.length > 1024) {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase.from("shop_orders").select(PAYABLE_ORDER_COLUMNS).eq("id", orderId).single();
  if (error || !data) return NextResponse.json({ error: "Order not found." }, { status: 404 });
  const order = data as PayableOrder;
  const origin = shopOrigin(request);
  const orderUrl = orderPageUrl(origin, order.order_code);

  if (order.payment_status === "paid") return NextResponse.json({ alreadyPaid: true, orderUrl });
  if (order.payment_method !== "maya" || order.payment_status === "refunded" || order.status === "cancelled") {
    return NextResponse.json({ error: "This order can no longer be paid." }, { status: 409 });
  }

  // An earlier Maya Checkout for this order must not stay payable once the card is charged.
  const earlier = await closeEarlierCheckout(supabase, order.id);
  if (earlier === "paid") return NextResponse.json({ alreadyPaid: true, orderUrl });
  if (earlier === "open") {
    return NextResponse.json(
      { error: "An earlier Maya payment for this order is still open. Finish it, or try again in a few minutes." },
      { status: 409 },
    );
  }

  const priced = await priceOrder(supabase, order);
  if ("error" in priced) return NextResponse.json({ error: priced.error }, { status: priced.status });
  // Only the first order of a plan saves a card: that is where the buyer agreed to the charges.
  if (!priced.plan || order.renewal_due) {
    return NextResponse.json({ error: "Only a new Gutguard Daily plan can save a card." }, { status: 409 });
  }

  const gate = await checkoutCodeProblem(supabase, order);
  if (gate) {
    return NextResponse.json({ error: "Mobile not verified.", needsMobileVerification: true, codePending: gate.codePending }, { status: 403 });
  }

  // The row id is known before Maya is called, so Maya's return link can name it.
  const cardId = crypto.randomUUID();
  const back = `${origin}/api/maya/vault/return?card=${cardId}`;
  try {
    // ponytail: a new Maya customer per saved card; reuse one per email if Maya ever needs it.
    const customer = await createMayaCustomer(mayaBuyer(order));
    // Not the order code: this reference must never be mistaken for a payment of the order.
    const card = await createMayaCard(customer.id, paymentTokenId, { success: back, failure: back, cancel: back }, `VC-${cardId.slice(0, 8)}`);

    const saved = await supabase.from("shop_vault_cards").insert({
      id: cardId,
      email: order.email.trim().toLowerCase(),
      maya_customer_id: customer.id,
      maya_card_id: card.id,
      card_token: card.cardTokenId,
      brand: card.cardType ?? null,
      last4: card.maskedPan?.slice(-4) ?? null,
      status: "pending",
      order_id: order.id,
    });
    if (saved.error) throw new Error(`card not saved: ${saved.error.message}`);

    return NextResponse.json({ verificationUrl: card.verificationUrl || back });
  } catch (caught) {
    console.error("[vault] save failed", order.order_code, caught instanceof Error ? caught.message : caught);
    return NextResponse.json({ error: "Your card could not be saved. Please check it, or pay with Maya without saving it." }, { status: 502 });
  }
}
