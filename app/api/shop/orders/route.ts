import { NextResponse } from "next/server";
import type { ShopOrderInput } from "@/lib/api";
import { loadCatalog, priceOrderLines } from "@/lib/catalog";
import { verifyOrderAddress } from "@/lib/order-address";
import { quoteShipping } from "@/lib/shipping";
import { getSupabaseAdmin, isSupabaseAdminConfigured } from "@/lib/supabase-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UNVERIFIED = "Order totals could not be verified. Please rebuild your basket or contact support.";

/**
 * The shop's only way to create an order. create_shop_order stores whatever amounts it is
 * given and partner commission is paid from them, so the browser is not allowed to call it:
 * this route takes only product ids and quantities from the basket, prices them from the
 * catalog, re-quotes shipping, and calls the function with the service role.
 */
export async function POST(request: Request) {
  if (!isSupabaseAdminConfigured) {
    return NextResponse.json({ error: "Orders cannot be placed on this environment." }, { status: 503 });
  }

  let input: Partial<ShopOrderInput>;
  try {
    input = ((await request.json()) ?? {}) as Partial<ShopOrderInput>;
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  // Consignment and cash orders are recorded by an admin (/api/admin/shop-orders/offline).
  if (text(input.paymentMethod) !== "maya") {
    return NextResponse.json({ error: "Unsupported payment method." }, { status: 400 });
  }
  const missing = [
    !text(input.firstName) && "first name",
    !text(input.lastName) && "last name",
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text(input.email)) && "email",
    !text(input.mobile) && "mobile",
    !text(input.address) && "address",
    !text(input.zip) && "ZIP code",
  ].filter(Boolean);
  if (missing.length) {
    return NextResponse.json({ error: `Enter the ${missing.join(", ")}.` }, { status: 400 });
  }

  try {
    const supabase = getSupabaseAdmin();
    const { products, promos } = await loadCatalog(supabase);

    // Name, capsules and price come from the catalog; the browser only picks products and quantities.
    const lines = Array.isArray(input.items) ? input.items.map((item) => ({ id: item?.id, qty: item?.qty })) : [];
    const items = priceOrderLines(lines, products, promos);
    if (!items) return NextResponse.json({ error: UNVERIFIED }, { status: 409 });

    // Shipping is priced from the province code, so the address must be that real place.
    const provinceCode = text(input.provinceCode);
    const addressProblem = await verifyOrderAddress({
      province: text(input.province),
      province_code: provinceCode,
      city: text(input.city),
      city_municipality_code: text(input.cityMunicipalityCode),
      barangay: text(input.barangay),
      barangay_code: text(input.barangayCode),
    });
    if (addressProblem) {
      console.warn(`Order address rejected: ${addressProblem}`);
      return NextResponse.json(
        { error: "Your delivery address could not be verified. Please re-enter it and place the order again." },
        { status: 409 },
      );
    }

    const shipping = quoteShipping(items, { provinceCode });
    if (shipping.error || shipping.fee <= 0) {
      return NextResponse.json({ error: shipping.error || UNVERIFIED }, { status: 409 });
    }

    const subtotal = items.reduce((sum, item) => sum + item.price * item.qty, 0);
    const total = subtotal + shipping.fee;
    // The buyer agreed to the total on their screen. If ours differs (a price or promo changed
    // since the page loaded, or the basket was edited) say so instead of charging another amount.
    if (Math.round(Number(input.totalAmount) * 100) !== Math.round(total * 100)) {
      return NextResponse.json({ error: UNVERIFIED }, { status: 409 });
    }

    const { data, error } = await supabase.rpc("create_shop_order", {
      p_first_name: text(input.firstName),
      p_last_name: text(input.lastName),
      p_email: text(input.email),
      p_mobile: text(input.mobile).replace(/\s/g, ""),
      p_address: text(input.address),
      p_city: text(input.city),
      p_province: text(input.province),
      p_barangay: text(input.barangay),
      p_zip: text(input.zip),
      p_province_code: provinceCode,
      p_city_municipality_code: text(input.cityMunicipalityCode),
      p_barangay_code: text(input.barangayCode),
      p_shipping_region: shipping.label,
      p_shipping_fee: shipping.fee,
      p_shipping_weight_grams: shipping.weightGrams,
      p_total_amount: total,
      p_items: items,
      p_subtotal: subtotal,
      p_payment_method: "maya",
      p_referral_slug: text(input.referralSlug) || null,
    });
    if (error) throw error;
    const order = Array.isArray(data) ? data[0] : data;
    if (!order?.id) throw new Error("The order was not created.");

    // Only what the checkout screen needs - not the whole row, which carries admin fields.
    return NextResponse.json({ order: { id: order.id, order_code: order.order_code } });
  } catch (error) {
    console.error("Shop order failed", error);
    return NextResponse.json({ error: "We could not place your order. Please try again." }, { status: 500 });
  }
}
