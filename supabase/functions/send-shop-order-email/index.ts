import { createClient } from "https://esm.sh/@supabase/supabase-js@2.106.2";
import { serveWithCors } from "../_shared/cors.ts";
import { isServiceRoleRequest } from "../_shared/service-auth.ts";

const PROD_SITE_URL = (Deno.env.get("SHOP_SITE_URL") ?? "https://gutguard.ph").replace(/\/$/, "");
const SANDBOX_SITE_URL = (Deno.env.get("SHOP_SANDBOX_SITE_URL") ?? PROD_SITE_URL).replace(/\/$/, "");

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

/**
 * "saved" is the order-received email; "paid" is the receipt fired by the Maya webhook.
 * The rest are Gutguard Daily plan emails, sent by the daily job and the cancel routes:
 * "renewal_link" (refill ready to pay), "renewal_due" (one reminder), "plan_cancelled", and for a
 * buyer with a saved card "renewal_card" (the card will be charged on the due date) and
 * "renewal_card_failed" (it could not be charged: here is the payment link).
 */
const EMAIL_KINDS = ["saved", "paid", "renewal_link", "renewal_due", "renewal_card", "renewal_card_failed", "plan_cancelled"] as const;
type EmailKind = (typeof EMAIL_KINDS)[number];

/** The plan an order belongs to: its first order and every refill carry plan_id. */
type Plan = { cancel_token: string; started_on: string };

/** The buyer's saved card (Maya Vault): `active` is the one charged for refills, if any. */
type Cards = { active: { brand: string | null; last4: string | null } | null; any: boolean };

type RequestPayload = {
  orderId?: string;
  kind?: EmailKind;
  /** Which Postgres schema holds the order. "sandbox" for the mirrored system. */
  schema?: string;
};

type ShopOrder = {
  id: string;
  /** Paid for someone else: who the parcel is for. Absent in a schema without the recipient migration. */
  recipient_name?: string | null;
  recipient_mobile?: string | null;
  order_code: string;
  payment_method: string | null;
  payment_status: string;
  customer_name: string | null;
  email: string | null;
  mobile: string | null;
  subtotal: number | string | null;
  shipping_fee: number | string | null;
  total_amount: number | string | null;
  address: string | null;
  barangay: string | null;
  city: string | null;
  province: string | null;
  zip: string | null;
  items: Array<{ name?: string; qty?: number; price?: number }> | null;
  created_at: string | null;
  plan_id: string | null;
  /** Set on a refill order: the day the refill is due (YYYY-MM-DD). */
  renewal_due: string | null;
};

serveWithCors(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);

  try {
    const isServiceRole = await isServiceRoleRequest(req);
    const { orderId, kind = "saved", schema } = (await req.json()) as RequestPayload;
    // The browser may only ask for the order-received email. The paid receipt is sent by the
    // Maya webhook route with the service role.
    if (kind !== "saved" && !isServiceRole) return jsonResponse({ error: "Forbidden" }, 403);
    const dbSchema = schema === "sandbox" || schema === "doctors" || schema === "public" ? schema : "doctors";
    if (!orderId) return jsonResponse({ error: "Missing orderId" }, 400);
    if (!EMAIL_KINDS.includes(kind)) return jsonResponse({ error: "Unknown email kind" }, 400);

    const resendApiKey = Deno.env.get("RESEND_API_KEY");
    const fromEmail = Deno.env.get("SHOP_ORDER_FROM_EMAIL") ?? "GutGuard Orders <onboarding@resend.dev>";
    const replyTo = Deno.env.get("SHOP_ORDER_REPLY_TO") ?? undefined;
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

    if (!resendApiKey || !supabaseUrl || !serviceRoleKey) {
      return jsonResponse({ error: "Missing Edge Function secrets" }, 500);
    }

    const supabase = createClient(supabaseUrl, serviceRoleKey);
    const { data, error } = await supabase
      .schema(dbSchema)
      .from("shop_orders")
      // "*" on purpose: this one function serves both schemas, and plan_id / renewal_due exist in a
      // schema only once its Gutguard Daily migration has run. Naming them would fail every email
      // (receipts included) for the schema that does not have them yet.
      .select("*")
      .eq("id", orderId)
      .single();

    if (error || !data) return jsonResponse({ error: "Order not found" }, 404);

    const order = data as ShopOrder;
    if (kind === "paid" && order.payment_status !== "paid") return jsonResponse({ error: "Order payment is not confirmed" }, 409);
    const email = (order.email ?? "").trim().toLowerCase();

    let plan: Plan | null = null;
    if (order.plan_id) {
      const { data: planRow } = await supabase
        .schema(dbSchema).from("shop_plans").select("cancel_token, started_on").eq("id", order.plan_id).maybeSingle();
      plan = (planRow as Plan | null) ?? null;
    }
    if (kind !== "saved" && kind !== "paid" && !plan) return jsonResponse({ error: "Order has no plan" }, 409);

    // A plan's refills are charged to the buyer's saved card when there is one. The card tables
    // exist in a schema only once its saved-card migration has run: an error means "no card".
    const cards: Cards = { active: null, any: false };
    if (plan && email) {
      const { data: cardRows } = await supabase
        .schema(dbSchema).from("shop_vault_cards").select("brand, last4, status").eq("email", email).in("status", ["active", "removed"]);
      const rows = (cardRows ?? []) as Array<{ brand: string | null; last4: string | null; status: string }>;
      cards.any = rows.length > 0;
      cards.active = rows.find((row) => row.status === "active") ?? null;
    }

    const subject = {
      saved: `We received your GutGuard order ${order.order_code}`,
      paid: `Payment confirmed for GutGuard order ${order.order_code}`,
      renewal_link: `Your Gutguard Daily refill is ready to pay (order ${order.order_code})`,
      renewal_due: `Reminder: your Gutguard Daily refill is due (order ${order.order_code})`,
      renewal_card: `Your Gutguard Daily refill is coming up (order ${order.order_code})`,
      renewal_card_failed: `We could not charge your card for your Gutguard Daily refill (order ${order.order_code})`,
      plan_cancelled: "Your Gutguard Daily plan is cancelled",
    }[kind];

    // Send each kind once per order, so a leaked order id cannot be used to mail-bomb the buyer.
    const { data: alreadySent, error: sentLookupError } = await supabase
      .schema(dbSchema)
      .from("shop_order_email_sends")
      .select("order_id")
      .eq("order_id", orderId)
      .eq("subject", subject)
      .eq("status", "sent")
      .limit(1);
    if (sentLookupError) throw new Error("Could not verify receipt delivery history");
    if (alreadySent?.length) return jsonResponse({ sent: false, duplicate: true });

    if (!isValidEmail(email)) {
      await recordSendAttempt(supabase, {
        orderId,
        schema: dbSchema,
        email,
        subject,
        status: "skipped",
        errorMessage: "Missing or invalid email address",
      });
      return jsonResponse({ sent: false, skipped: true });
    }

    const resendResponse = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        "Content-Type": "application/json",
        // Resend deduplicates overlapping requests/retries for 24 hours. The sent
        // log above provides lasting deduplication after that provider window.
        "Idempotency-Key": `shop-order/${dbSchema}/${orderId}/${kind}`,
      },
      body: JSON.stringify({
        from: fromEmail,
        to: [email],
        subject,
        html: renderEmail(order, kind, dbSchema, plan, cards),
        reply_to: replyTo,
      }),
    });

    const resendBody = await resendResponse.json();
    if (!resendResponse.ok) {
      const message = stringifyError(resendBody);
      await recordSendAttempt(supabase, {
        orderId,
        schema: dbSchema,
        email,
        subject,
        status: "failed",
        errorMessage: message,
      });
      return jsonResponse({ error: "Email send failed", details: resendBody }, 502);
    }

    await recordSendAttempt(supabase, {
      orderId,
      schema: dbSchema,
      email,
      subject,
      status: "sent",
      resendId: resendBody.id,
    });

    return jsonResponse({ sent: true, resendId: resendBody.id });
  } catch (error) {
    return jsonResponse({ error: error instanceof Error ? error.message : "Unexpected error" }, 500);
  }
});

async function recordSendAttempt(
  supabase: ReturnType<typeof createClient>,
  input: {
    orderId: string;
    email: string;
    subject: string;
    status: "sent" | "failed" | "skipped";
    resendId?: string | null;
    errorMessage?: string | null;
    schema: string;
  },
) {
  const { error } = await supabase.schema(input.schema).from("shop_order_email_sends").insert({
    order_id: input.orderId,
    email: input.email,
    subject: input.subject,
    status: input.status,
    resend_id: input.resendId ?? null,
    error_message: input.errorMessage ?? null,
  });
  if (error) throw new Error("Could not record receipt delivery; retry required");
}

function renderEmail(order: ShopOrder, kind: EmailKind, dbSchema: string, plan: Plan | null, cards: Cards) {
  if (kind !== "saved" && kind !== "paid") return renderPlanEmail(order, kind, dbSchema, plan!, cards);
  const isPaid = kind === "paid";
  // Consignment/cash are settled offline and approved by an admin - no Maya link to chase.
  const isOffline = Boolean(order.payment_method) && order.payment_method !== "maya";
  const siteUrl = dbSchema === "sandbox" ? SANDBOX_SITE_URL : PROD_SITE_URL;
  const orderUrl = `${siteUrl}/shop/order/${encodeURIComponent(order.order_code)}`;
  const items = Array.isArray(order.items) ? order.items : [];
  const itemRows = items
    .map(
      (item) => `
        <tr>
          <td style="padding:10px 0;border-bottom:1px solid #E5E0D2;">${escapeHtml(item.name ?? "GutGuard item")}</td>
          <td style="padding:10px 0;border-bottom:1px solid #E5E0D2;text-align:center;">${item.qty ?? 1}</td>
          <td style="padding:10px 0;border-bottom:1px solid #E5E0D2;text-align:right;">${formatPeso(Number(item.price ?? 0))}</td>
        </tr>`,
    )
    .join("");

  return `
    <div style="margin:0;padding:0;background:#F4F1EA;color:#141019;font-family:Arial,sans-serif;">
      <div style="max-width:620px;margin:0 auto;padding:32px 20px;">
        <div style="background:#FCFAF5;border:1px solid #D8D2C2;padding:28px;">
          <p style="margin:0 0 10px;color:#0608A9;font-size:11px;font-weight:800;letter-spacing:.14em;text-transform:uppercase;">${isPaid ? "Payment confirmed" : "Order received"}</p>
          <h1 style="margin:0 0 16px;font-family:Georgia,serif;font-size:34px;font-weight:400;line-height:1.05;">${isPaid ? "Payment received. Thank you." : "We received your GutGuard order."}</h1>
          <p style="margin:0 0 18px;color:#3A3A48;font-size:16px;line-height:1.55;">Hi ${escapeHtml(order.customer_name ?? "there")}, ${
            isPaid
              ? `we have confirmed payment for order <strong>${escapeHtml(order.order_code)}</strong>.`
              : `your order <strong>${escapeHtml(order.order_code)}</strong> has been saved.`
          }</p>
          <p style="margin:0 0 22px;color:#3A3A48;font-size:16px;line-height:1.55;">${
            isPaid
              ? "Our admin team will call you to confirm delivery details before we ship."
              : isOffline
                ? "Our team will contact you using the details on your order to settle payment. Your order is confirmed once payment is approved."
                : "Complete payment on Maya to reserve your stock - card, Maya wallet, QRPh, or online banking. Before the Maya payment opens you will be asked for a 6-digit checkout code: we sent it in a separate email, and your order page below can send a new one."
          }</p>
          <a href="${orderUrl}" style="display:inline-block;background:#0608A9;color:#F4F1EA;text-decoration:none;padding:14px 18px;font-weight:800;">${isPaid || isOffline ? "View your order" : "View order and pay"}</a>
          <table style="width:100%;border-collapse:collapse;margin-top:26px;font-size:14px;">
            <thead>
              <tr>
                <th style="padding:0 0 8px;text-align:left;color:#6B6B7A;font-size:10px;letter-spacing:.14em;text-transform:uppercase;">Item</th>
                <th style="padding:0 0 8px;text-align:center;color:#6B6B7A;font-size:10px;letter-spacing:.14em;text-transform:uppercase;">Qty</th>
                <th style="padding:0 0 8px;text-align:right;color:#6B6B7A;font-size:10px;letter-spacing:.14em;text-transform:uppercase;">Price</th>
              </tr>
            </thead>
            <tbody>${itemRows}</tbody>
          </table>
          <div style="margin-top:20px;border-top:1px solid #E5E0D2;padding-top:14px;color:#3A3A48;font-size:14px;line-height:1.6;">
            <p style="margin:0;text-align:right;">Subtotal ${formatPeso(Number(order.subtotal ?? 0))}</p>
            <p style="margin:0;text-align:right;">Shipping ${formatPeso(Number(order.shipping_fee ?? 0))}</p>
            <p style="margin:8px 0 0;text-align:right;font-family:Georgia,serif;font-size:24px;color:#141019;">Total ${formatPeso(Number(order.total_amount ?? order.subtotal ?? 0))}</p>
          </div>
          <p style="margin:22px 0 0;color:#3A3A48;font-size:14px;line-height:1.55;"><strong>Delivery address:</strong><br>${deliveryBlock(order)}</p>
          ${isPaid && plan ? planNote(order, plan, siteUrl, cards) : ""}
          <p style="margin:26px 0 0;color:#6B6B7A;font-size:13px;line-height:1.5;">${
            isPaid
              ? "Keep this email for your records. Reply here if anything about the order looks wrong."
              : isOffline
                ? "Keep this email for your reference. Reply here if anything about the order looks wrong."
                : "Maya payment sessions expire after an hour, so always start payment from your order page rather than an old link."
          }</p>
        </div>
      </div>
    </div>`;
}

/** Days from the due date: link closes after 7 (EXPIRE_DAYS_AFTER), cycle is 30 (CYCLE_DAYS) in lib/plan-renewals.ts. */
const CYCLE_DAYS = 30;

function addDays(day: string, days: number) {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** "December 31, 2026" from a YYYY-MM-DD day, without timezone drift. */
function formatDay(day: string) {
  const [y, m, d] = day.split("-").map(Number);
  return new Intl.DateTimeFormat("en-PH", { dateStyle: "long", timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, d)));
}

const cancelUrl = (plan: Plan, siteUrl: string) => `${siteUrl}/shop/plan/cancel/${encodeURIComponent(plan.cancel_token)}`;

/** On the paid receipt of a plan order (first order or refill): when the next refill is, and how to cancel. */
function planNote(order: ShopOrder, plan: Plan, siteUrl: string, cards: Cards) {
  const next = addDays(order.renewal_due ?? plan.started_on, CYCLE_DAYS);
  if (cards.active) {
    return `<p style="margin:22px 0 0;padding:14px 16px;background:#F4F1EA;color:#3A3A48;font-size:14px;line-height:1.55;"><strong>Your Gutguard Daily plan is active.</strong><br>Your next refill is due on ${formatDay(next)}. We email you 3 days before, then charge ${cardLabel(cards)} on that day. <a href="${cancelUrl(plan, siteUrl)}" style="color:#0608A9;">Cancel your plan</a> anytime and the charges stop.</p>`;
  }
  return `<p style="margin:22px 0 0;padding:14px 16px;background:#F4F1EA;color:#3A3A48;font-size:14px;line-height:1.55;"><strong>Your Gutguard Daily plan is active.</strong><br>Your next refill is due on ${formatDay(next)}. We email you a payment link 3 days before. Nothing is charged automatically. <a href="${cancelUrl(plan, siteUrl)}" style="color:#0608A9;">Cancel your plan</a> anytime.</p>`;
}

/** "your saved Visa card ending 1234", with whatever of that Maya told us. */
function cardLabel(cards: Cards) {
  const brand = cards.active?.brand ? ` ${escapeHtml(cards.active.brand)}` : "";
  const last4 = cards.active?.last4 ? ` ending ${escapeHtml(cards.active.last4)}` : "";
  return `your saved${brand} card${last4}`;
}

function renderPlanEmail(
  order: ShopOrder,
  kind: "renewal_link" | "renewal_due" | "renewal_card" | "renewal_card_failed" | "plan_cancelled",
  dbSchema: string,
  plan: Plan,
  cards: Cards,
) {
  const siteUrl = dbSchema === "sandbox" ? SANDBOX_SITE_URL : PROD_SITE_URL;
  const name = escapeHtml(order.customer_name ?? "there");
  const frame = (eyebrow: string, heading: string, body: string) => `
    <div style="margin:0;padding:0;background:#F4F1EA;color:#141019;font-family:Arial,sans-serif;">
      <div style="max-width:620px;margin:0 auto;padding:32px 20px;">
        <div style="background:#FCFAF5;border:1px solid #D8D2C2;padding:28px;">
          <p style="margin:0 0 10px;color:#0608A9;font-size:11px;font-weight:800;letter-spacing:.14em;text-transform:uppercase;">${eyebrow}</p>
          <h1 style="margin:0 0 16px;font-family:Georgia,serif;font-size:34px;font-weight:400;line-height:1.05;">${heading}</h1>
          ${body}
        </div>
      </div>
    </div>`;
  const text = (html: string) => `<p style="margin:0 0 18px;color:#3A3A48;font-size:16px;line-height:1.55;">${html}</p>`;
  const button = (href: string, label: string) =>
    `<a href="${href}" style="display:inline-block;background:#0608A9;color:#F4F1EA;text-decoration:none;padding:14px 18px;font-weight:800;">${label}</a>`;

  if (kind === "plan_cancelled") {
    return frame(
      "Plan cancelled",
      "Your Gutguard Daily plan is cancelled.",
      text(`Hi ${name}, your plan has been cancelled. No more refills will be made and no more payment links will be sent.${cards.any ? " Your saved card has been removed and will not be charged again." : ""}`) +
        text("A refill you already paid for still ships. You can start a new plan anytime from the shop.") +
        button(`${siteUrl}/shop`, "Visit the shop") +
        `<p style="margin:26px 0 0;color:#6B6B7A;font-size:13px;line-height:1.5;">If you did not ask for this, reply to this email.</p>`,
    );
  }

  const due = formatDay(order.renewal_due ?? plan.started_on);
  const item = (Array.isArray(order.items) ? order.items : [])[0];
  const total = formatPeso(Number(order.total_amount ?? 0));
  const orderUrl = `${siteUrl}/shop/order/${encodeURIComponent(order.order_code)}`;
  const shipsTo = `<p style="margin:22px 0 0;color:#3A3A48;font-size:14px;line-height:1.55;"><strong>This refill ships to:</strong><br>${deliveryBlock(order)}<br>If your address has changed, reply to this email before ${kind === "renewal_card" ? "the due date" : "you pay"}.</p>`;
  const fine = (html: string) => `<p style="margin:26px 0 0;color:#6B6B7A;font-size:13px;line-height:1.5;">${html}</p>`;
  const cancelLink = `<a href="${cancelUrl(plan, siteUrl)}" style="color:#0608A9;">cancel it here</a>`;

  if (kind === "renewal_card") {
    return frame(
      "Gutguard Daily refill",
      "Your next refill is coming up.",
      text(`Hi ${name}, your Gutguard Daily refill is due on <strong>${due}</strong>. On that day we charge ${cardLabel(cards)} <strong>${total}</strong> and ship your refill. You do not need to do anything.`) +
        text(`<strong>${escapeHtml(item?.name ?? "Gutguard Daily")}</strong><br>${total}, delivery included.`) +
        button(orderUrl, "View refill") +
        shipsTo +
        fine(`If the charge does not go through, we try once more the next day and then email you a payment link instead. To stop the plan before the charge, ${cancelLink}.`),
    );
  }

  if (kind === "renewal_card_failed") {
    return frame(
      "Card not charged",
      "We could not charge your card.",
      text(`Hi ${name}, we tried to charge your saved card for your Gutguard Daily refill, due on <strong>${due}</strong>, and it did not go through. Order <strong>${escapeHtml(order.order_code)}</strong> is waiting for payment.`) +
        text(`<strong>${escapeHtml(item?.name ?? "Gutguard Daily")}</strong><br>${total}, delivery included.`) +
        text("Pay on Maya from your order page and we ship your refill. Before the Maya payment opens you will be asked for a 6-digit checkout code, which your order page emails to you.") +
        button(orderUrl, "View refill and pay") +
        shipsTo +
        fine(`If you do not pay, this refill is skipped: its link closes 7 days after the due date and your plan continues with the next refill. To stop the plan, ${cancelLink}.`),
    );
  }

  return frame(
    kind === "renewal_link" ? "Gutguard Daily refill" : "Refill reminder",
    kind === "renewal_link" ? "Your next refill is ready to pay." : "Your refill is waiting for payment.",
    text(
      kind === "renewal_link"
        ? `Hi ${name}, your Gutguard Daily refill is due on <strong>${due}</strong>. Order <strong>${escapeHtml(order.order_code)}</strong> is ready for payment.`
        : `Hi ${name}, your Gutguard Daily refill was due on <strong>${due}</strong> and order <strong>${escapeHtml(order.order_code)}</strong> has not been paid yet.`,
    ) +
      text(`<strong>${escapeHtml(item?.name ?? "Gutguard Daily")}</strong><br>${total}, delivery included.`) +
      text("Pay on Maya from your order page and we ship your refill. Nothing is charged automatically. Before the Maya payment opens you will be asked for a 6-digit checkout code, which your order page emails to you.") +
      button(orderUrl, "View refill and pay") +
      `<p style="margin:22px 0 0;color:#3A3A48;font-size:14px;line-height:1.55;"><strong>This refill ships to:</strong><br>${deliveryBlock(order)}<br>If your address has changed, reply to this email before you pay.</p>` +
      `<p style="margin:26px 0 0;color:#6B6B7A;font-size:13px;line-height:1.5;">If you do not pay, this refill is skipped: its link closes 7 days after the due date and your plan continues with the next refill. To stop the plan, <a href="${cancelUrl(plan, siteUrl)}" style="color:#0608A9;">cancel it here</a>.</p>`,
  );
}

function formatPeso(value: number) {
  return new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP", maximumFractionDigits: 0 }).format(value);
}

/** The address as HTML, under the recipient's name and number when the order was paid for someone else. */
function deliveryBlock(order: ShopOrder) {
  const who = order.recipient_name
    ? `${escapeHtml(order.recipient_name)}${order.recipient_mobile ? ` · ${escapeHtml(order.recipient_mobile)}` : ""}<br>`
    : "";
  return who + escapeHtml(formatDeliveryAddress(order));
}

function formatDeliveryAddress(order: ShopOrder) {
  return [order.address, order.barangay, order.city, order.province, order.zip].filter(Boolean).join(", ");
}

function isValidEmail(value: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function stringifyError(value: unknown) {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return "Email send failed";
  }
}

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}
