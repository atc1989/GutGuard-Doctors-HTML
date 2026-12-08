import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin, isSupabaseAdminConfigured, SHOP_SCHEMA } from "@/lib/supabase-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Texts the buyer a checkout code for the order they just saved, or emails it when asked to.
 *
 * Public by necessity - the buyer has no account - so it takes nothing but an order id and
 * returns nothing about the order. Every send is a real SMS credit, which is what the per-order
 * throttle in `proxy.ts` is for.
 */
export async function POST(request: NextRequest) {
  if (!isSupabaseAdminConfigured) {
    return NextResponse.json({ error: "Verification is not configured." }, { status: 500 });
  }

  let orderId = "";
  let channel: "sms" | "email" = "sms";
  try {
    const body = await request.json();
    orderId = typeof body?.orderId === "string" ? body.orderId : "";
    if (body?.channel === "email") channel = "email";
  } catch {
    return NextResponse.json({ error: "Missing orderId" }, { status: 400 });
  }
  if (!orderId) return NextResponse.json({ error: "Missing orderId" }, { status: 400 });

  // The payment gate in /api/maya/checkout only stands when SMS_PROVIDER is set. An email can
  // always be sent, so without this the shop would ask for a code that nothing checks.
  if (channel === "email" && !process.env.SMS_PROVIDER) {
    return NextResponse.json({ sent: false, skipped: true, channel });
  }

  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase.functions.invoke("send-order-sms", {
    body: { orderId, kind: "otp", action: "send", channel, schema: SHOP_SCHEMA },
  });

  if (error) {
    console.error("Checkout code send failed", orderId, error.message);
    return NextResponse.json({ error: "Could not send the code. Try again." }, { status: 502 });
  }
  // The channel the function actually used. One deployed before email existed ignores the
  // request and texts, and the buyer has to be told where to look.
  return NextResponse.json({
    sent: Boolean(data?.sent),
    skipped: Boolean(data?.skipped),
    channel: data?.channel === "email" ? "email" : "sms",
  });
}
