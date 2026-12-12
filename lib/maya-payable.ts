import type { ShopOrderItem } from "@/lib/api";
import { loadCatalog, planInOrder, verifyOrderAmounts, verifyRefillAmounts, type Product } from "@/lib/catalog";
import { toMayaAmount, type MayaCheckoutRequest } from "@/lib/maya";
import { verifyOrderAddress } from "@/lib/order-address";
import { expectedShippingFee } from "@/lib/shipping";
import type { getSupabaseAdmin } from "@/lib/supabase-admin";

/*
 * What every way of paying an order on Maya shares: the row it reads, the price check, the
 * checkout-code gate and the buyer details Maya wants. Used by Maya Checkout
 * (/api/maya/checkout), by saving a card (/api/maya/vault) and by the daily refill job.
 */

type ShopAdminClient = ReturnType<typeof getSupabaseAdmin>;

export type PayableOrder = {
  id: string;
  order_code: string;
  status: string;
  payment_status: string;
  payment_method: string;
  customer_name: string;
  first_name: string | null;
  last_name: string | null;
  email: string;
  mobile: string;
  recipient_name: string | null;
  recipient_mobile: string | null;
  address: string;
  city: string;
  province: string;
  province_code: string | null;
  city_municipality_code: string | null;
  barangay: string | null;
  barangay_code: string | null;
  zip: string;
  shipping_fee: number | string;
  subtotal: number | string;
  total_amount: number | string;
  items: ShopOrderItem[];
  payment_attempts: number | null;
  maya_checkout_id: string | null;
  maya_checkout_url: string | null;
  maya_request_reference: string | null;
  maya_payment_id: string | null;
  maya_payment_status: string | null;
  paid_at: string | null;
  created_at: string;
  plan_id: string | null;
  renewal_due: string | null;
};

export const PAYABLE_ORDER_COLUMNS =
  "id, order_code, status, payment_status, payment_method, customer_name, first_name, last_name, email, mobile, recipient_name, recipient_mobile, address, city, province, province_code, city_municipality_code, barangay, barangay_code, zip, shipping_fee, subtotal, total_amount, items, payment_attempts, created_at, maya_checkout_id, maya_checkout_url, maya_request_reference, maya_payment_id, maya_payment_status, paid_at, plan_id, renewal_due";

export type Amounts = { subtotal: number; shippingFee: number; total: number };

/**
 * The amount this order may be charged, worked out from the catalog (or, for a Gutguard Daily
 * refill, from its plan), never from what the browser sent. `plan` is the plan product when the
 * order is a first plan order.
 */
export async function priceOrder(
  supabase: ShopAdminClient,
  order: PayableOrder,
): Promise<{ amounts: Amounts; plan: Product | null } | { error: string; status: number }> {
  // Same reads and fallbacks as the shop, so both agree on every price.
  const { products, promos } = await loadCatalog(supabase);

  // A Gutguard Daily refill (made by the daily job) is priced from its plan: the price agreed at
  // sign-up and free delivery. Nothing is priced from its address, which staff may have edited.
  const isRefill = Boolean(order.plan_id && order.renewal_due);
  let refillPlan: { product_id: string; price: number; status: string } | null = null;
  if (isRefill) {
    const { data: plan } = await supabase
      .from("shop_plans").select("product_id, price, status").eq("id", order.plan_id!).maybeSingle();
    if (!plan || plan.status !== "active" || order.status === "cancelled") {
      return { error: "This refill link is no longer open. If your Gutguard Daily plan is active, a new link is emailed the next morning.", status: 409 };
    }
    refillPlan = plan;
  }

  // Shipping is priced from the province code, so the address must be that real place.
  const addressProblem = isRefill ? "" : await verifyOrderAddress(order);
  if (addressProblem) {
    console.warn(`Order ${order.order_code} address rejected: ${addressProblem}`);
    return { error: "Your delivery address could not be verified. Please re-enter it and place the order again.", status: 409 };
  }

  // A first plan order ships free; a plan mixed with other items is never payable.
  const plan = planInOrder(order.items, products);
  const shippingFee = plan === "mixed" ? null : plan ? 0 : expectedShippingFee(order.items, { provinceCode: order.province_code });
  const amounts = refillPlan ? verifyRefillAmounts(order, refillPlan) : verifyOrderAmounts(order, shippingFee, products, promos);
  if (!amounts) {
    return { error: "Order totals could not be verified. Please rebuild your basket or contact support.", status: 409 };
  }
  return { amounts, plan: plan && plan !== "mixed" ? plan : null };
}

/**
 * The buyer must have entered a checkout code before a payment starts. The code is texted to
 * the order's mobile, or emailed to the order's address from the order page, so a verified row
 * proves one of the two contacts, not always the mobile. Null when the gate is passed. With no
 * SMS provider configured nothing can send a code, so the gate stands down.
 */
export async function checkoutCodeProblem(
  supabase: ShopAdminClient,
  order: PayableOrder,
): Promise<{ codePending: boolean } | null> {
  if (!process.env.SMS_PROVIDER) return null;
  const { data: otp } = await supabase
    .from("shop_mobile_otps")
    .select("mobile, verified_at, expires_at")
    .eq("order_id", order.id)
    .maybeSingle();
  const sameNumber = otp?.mobile && phoneDigits(otp.mobile) === phoneDigits(order.mobile);
  if (otp?.verified_at && sameNumber) return null;
  // A code sent at checkout is still usable: the order page asks for it instead of sending
  // another, because a new code replaces the one already in the buyer's inbox.
  return { codePending: Boolean(otp && !otp.verified_at && new Date(otp.expires_at).getTime() > Date.now()) };
}

/**
 * This merchant runs with Kount, so the Kount Buyer spec applies: firstName, lastName, contact,
 * billingAddress and shippingAddress are all required, and each address needs countryCode. Only
 * one address is collected at checkout, so billing mirrors shipping.
 */
export function mayaBuyer(order: PayableOrder): NonNullable<MayaCheckoutRequest["buyer"]> {
  return {
    ...buyerName(order),
    contact: { phone: order.mobile, email: order.email },
    billingAddress: buildAddress(order),
    // Paid for someone else: the parcel is theirs, the bill and the receipt email stay the payer's.
    shippingAddress: {
      ...buildAddress(order),
      ...(order.recipient_name ? splitName(order.recipient_name) : buyerName(order)),
      phone: order.recipient_mobile || order.mobile,
      email: order.email,
      shippingType: "ST",
    },
  };
}

export function mayaItems(order: Pick<PayableOrder, "items">): NonNullable<MayaCheckoutRequest["items"]> {
  return order.items.map((item) => ({
    name: item.name,
    code: item.id,
    quantity: String(item.qty),
    amount: { value: toMayaAmount(item.price), currency: "PHP" },
    totalAmount: { value: toMayaAmount(item.price * item.qty), currency: "PHP" },
  }));
}

/**
 * The shop's own origin - NOT NEXT_PUBLIC_SITE_URL, which points at the partner/doctors
 * host that QR codes are generated against. Maya has to redirect a paying customer back
 * to the shop, so these must stay separate once the two live on different subdomains.
 * Falling back to the request origin keeps this correct even if the var is unset.
 */
export function shopOrigin(request: Request) {
  const configured = process.env.NEXT_PUBLIC_SHOP_URL;
  if (configured) return configured.replace(/\/$/, "");
  return new URL(request.url).origin;
}

export const orderPageUrl = (origin: string, orderCode: string) => `${origin}/shop/order/${encodeURIComponent(orderCode)}`;

/** Where Maya sends the buyer back to: the order page, which confirms the outcome with Maya. */
export function mayaRedirects(origin: string, orderCode: string): MayaCheckoutRequest["redirectUrl"] {
  const url = orderPageUrl(origin, orderCode);
  return { success: `${url}?p=success`, failure: `${url}?p=failure`, cancel: `${url}?p=cancel` };
}

function buildAddress(order: PayableOrder) {
  return {
    line1: order.address,
    city: order.city,
    state: order.province,
    zipCode: order.zip,
    countryCode: "PH",
  };
}

/**
 * Kount requires both names. New orders store them separately because splitting a single
 * field guesses wrong on compound surnames ("Juan dela Cruz" -> "Juan dela" / "Cruz").
 * The split is kept only as a fallback for rows created before those columns existed.
 */
function buyerName(order: PayableOrder) {
  const first = (order.first_name ?? "").trim();
  const last = (order.last_name ?? "").trim();
  if (first && last) return { firstName: first, lastName: last };

  return splitName(order.customer_name ?? "");
}

/** Maya wants both names: the last word is the surname, everything before it the first name. */
function splitName(fullName: string) {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { firstName: "Customer", lastName: "Customer" };
  if (parts.length === 1) return { firstName: parts[0], lastName: parts[0] };
  return { firstName: parts.slice(0, -1).join(" "), lastName: parts[parts.length - 1] };
}

/** `09XXXXXXXXX` from whatever shape the number is stored in, so the gate compares like with like. */
function phoneDigits(value: string | null | undefined) {
  const digits = (value ?? "").replace(/\D/g, "");
  return digits.startsWith("63") ? `0${digits.slice(2)}` : digits;
}
