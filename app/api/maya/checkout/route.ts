import { NextResponse } from "next/server";
import { createMayaCheckout, isMayaConfigured, toMayaAmount } from "@/lib/maya";
import { getSupabaseAdmin, isSupabaseAdminConfigured } from "@/lib/supabase-admin";
import { applyPaymentToOrder } from "@/lib/maya-orders";
import {
  checkoutCodeProblem, mayaBuyer, mayaItems, mayaRedirects, orderPageUrl, PAYABLE_ORDER_COLUMNS, priceOrder, shopOrigin,
  type PayableOrder as OrderRow,
} from "@/lib/maya-payable";
import { canReplaceCheckout, mayaStatus, retrieveOrderPayment } from "@/lib/maya-recovery";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  if (!isMayaConfigured || !isSupabaseAdminConfigured) {
    return NextResponse.json({ error: "Payments are not configured on this environment." }, { status: 503 });
  }

  let orderId = "";
  try {
    const body = (await request.json()) as { orderId?: string };
    orderId = body.orderId ?? "";
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  if (!orderId) return NextResponse.json({ error: "Missing orderId." }, { status: 400 });

  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from("shop_orders")
    .select(PAYABLE_ORDER_COLUMNS)
    .eq("id", orderId)
    .single();

  if (error || !data) return NextResponse.json({ error: "Order not found." }, { status: 404 });

  const order = data as OrderRow;
  const origin = shopOrigin(request);
  const orderUrl = orderPageUrl(origin, order.order_code);

  // Already settled - send them to the receipt instead of charging twice.
  if (order.payment_status === "paid") {
    return NextResponse.json({ alreadyPaid: true, orderUrl });
  }

  // Consignment/cash orders are settled offline and approved by an admin - never charge them on Maya.
  if (order.payment_method !== "maya") {
    return NextResponse.json({ error: "This order is not paid through Maya." }, { status: 409 });
  }

  if (order.payment_status === "refunded") {
    return NextResponse.json({ error: "This order was refunded. Please place a new order." }, { status: 409 });
  }

  // Local pending/failed is not proof that Maya did not take payment. Even a 404
  // or timeout is inconclusive and must not authorize a second checkout.
  if (order.maya_checkout_id || order.maya_request_reference || order.payment_attempts) {
    try {
      const payment = await retrieveOrderPayment(order);
      if (!payment) throw new Error("The previous payment attempt is still being verified. Please contact support before paying again.");
      const result = await applyPaymentToOrder(supabase, order, payment);
      if (result.paymentStatus === "paid") return NextResponse.json({ alreadyPaid: true, orderUrl });
      const status = mayaStatus(payment);
      if (["PENDING_PAYMENT", "PENDING_TOKEN"].includes(status) && order.maya_checkout_url) {
        return NextResponse.json({ redirectUrl: order.maya_checkout_url, orderUrl });
      }
      if (!canReplaceCheckout(status)) {
        throw new Error("Your previous payment is pending or needs review. Please contact support before paying again.");
      }
      // Payment application may have changed these fields. Use the fresh row for
      // the conditional reservation below, rather than a stale pre-lookup snapshot.
      const fresh = await supabase.from("shop_orders").select("*").eq("id", order.id).single();
      if (fresh.error || !fresh.data) throw new Error("Could not verify the latest order state.");
      if (fresh.data.payment_attempts !== order.payment_attempts || fresh.data.maya_request_reference !== order.maya_request_reference) {
        throw new Error("Another payment attempt is already being started.");
      }
      Object.assign(order, fresh.data);
      if (order.payment_status === "paid") return NextResponse.json({ alreadyPaid: true, orderUrl });
    } catch {
      return NextResponse.json({ error: "Your previous payment could not be cleared for a new attempt. Please check your order again or contact support before paying again." }, { status: 409 });
    }
  } else if (order.payment_status === "review") {
    return NextResponse.json({ error: "Your payment is being reviewed. Please contact support before paying again." }, { status: 409 });
  }

  const priced = await priceOrder(supabase, order);
  if ("error" in priced) return NextResponse.json({ error: priced.error }, { status: priced.status });
  const { amounts } = priced;

  // The checkout-code gate. Checked here, after the recovery block above - a payment that was
  // already taken must stay reconcilable - and before the reservation below, so a blocked attempt
  // leaves no CHECKOUT_CREATING behind. Both this route and the retry button pass through here,
  // which is why the gate is not in the cart form.
  const gate = await checkoutCodeProblem(supabase, order);
  if (gate) {
    return NextResponse.json({ error: "Mobile not verified.", needsMobileVerification: true, codePending: gate.codePending }, { status: 403 });
  }

  // Maya wants a unique reference per transaction, so retries get a suffix while
  // the order code (and therefore reconciliation) stays one-to-one with the order.
  const attempt = (Number(order.payment_attempts) || 0) + 1;
  const requestReferenceNumber = attempt === 1 ? order.order_code : `${order.order_code}-${attempt}`;

  try {
    // Reserve in Postgres BEFORE the external call. This is a cross-instance
    // compare-and-swap, not an in-memory lock. Never release an uncertain request:
    // its durable reference lets reconciliation find a lost Maya response.
    let claim = supabase.from("shop_orders").update({
      payment_attempts: attempt,
      maya_request_reference: requestReferenceNumber,
      maya_checkout_id: null,
      maya_checkout_url: null,
      maya_payment_status: "CHECKOUT_CREATING",
    }).eq("id", order.id).eq("payment_attempts", Number(order.payment_attempts) || 0)
      .eq("status", order.status).eq("payment_status", order.payment_status);
    claim = order.maya_payment_status === null
      ? claim.is("maya_payment_status", null) : claim.eq("maya_payment_status", order.maya_payment_status);
    const reservation = await claim.select("id").maybeSingle();
    if (reservation.error || !reservation.data) {
      return NextResponse.json({ error: "Payment is already being started or the order changed. Please check your order before trying again." }, { status: 409 });
    }

    const checkout = await createMayaCheckout({
      totalAmount: {
        value: toMayaAmount(amounts.total),
        currency: "PHP",
        details: {
          subtotal: toMayaAmount(amounts.subtotal),
          shippingFee: toMayaAmount(amounts.shippingFee),
        },
      },
      buyer: mayaBuyer(order),
      items: mayaItems(order),
      redirectUrl: mayaRedirects(origin, order.order_code),
      requestReferenceNumber,
      metadata: {},
    });

    const saved = await supabase
      .from("shop_orders")
      .update({
        maya_checkout_id: checkout.checkoutId,
        maya_checkout_url: checkout.redirectUrl,
      })
      .eq("id", order.id)
      .eq("payment_attempts", attempt)
      .eq("maya_request_reference", requestReferenceNumber)
      .select("id, payment_status").maybeSingle();
    if (saved.error || !saved.data) {
      throw new Error("Checkout details could not be saved. Please check your order or contact support before paying again.");
    }
    if (saved.data.payment_status === "paid") return NextResponse.json({ alreadyPaid: true, orderUrl });
    if (saved.data.payment_status === "refunded") {
      return NextResponse.json({ error: "This order was refunded. Please place a new order." }, { status: 409 });
    }

    return NextResponse.json({ redirectUrl: checkout.redirectUrl, orderUrl });
  } catch (caught) {
    const message = caught instanceof Error ? caught.message : "Maya checkout could not be started.";
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
