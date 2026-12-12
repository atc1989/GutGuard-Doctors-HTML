import { NextRequest, NextResponse } from "next/server";
import { adminErrorMessage } from "@/lib/admin-error";
import { getAdminPasswordFromSession } from "@/lib/admin-session";
import { addDays, CYCLE_DAYS } from "@/lib/plan-renewals";
import { isVaultEnabled, removeSavedCard } from "@/lib/maya-vault";
import { cancelPlan } from "@/lib/plans";
import { supabaseAdminShop } from "@/lib/supabase-admin";

// Gutguard Daily plans for Admin -> Plans. The admin session check is the authorisation; the
// service role then reads and writes shop_plans in the shop schema (doctors, or sandbox on the
// mirror). Rows hold names, mobiles and addresses: never log them, and never select cancel_token
// (it is the secret in the buyer's cancel link).

const PLAN_COLUMNS =
  "id, email, product_id, price, status, started_on, first_name, last_name, mobile, address, barangay, city, province, zip, cancelled_at, created_at";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// ponytail: one page of 1000, like the other admin lists. Page on the server when plans near that.
const LIST_LIMIT = 1000;

async function guard() {
  if (!(await getAdminPasswordFromSession("plans"))) {
    return NextResponse.json({ error: "Unauthorized: admin session expired, or this login can't open this section." }, { status: 401 });
  }
  if (!supabaseAdminShop) return NextResponse.json({ error: "Supabase is not configured." }, { status: 503 });
  return null;
}

export async function GET() {
  const denied = await guard();
  if (denied) return denied;

  const [plans, products, cards] = await Promise.all([
    supabaseAdminShop!.from("shop_plans").select(PLAN_COLUMNS).order("created_at", { ascending: false }).limit(LIST_LIMIT),
    supabaseAdminShop!.from("products").select("id, name"),
    // Saved cards (Maya Vault): brand and last 4 digits only. Not read while card saving is off.
    isVaultEnabled()
      ? supabaseAdminShop!.from("shop_vault_cards").select("email, brand, last4").eq("status", "active")
      : { data: [], error: null },
  ]);
  if (cards.error) console.error("Saved cards not loaded for admin Plans", cards.error.message);
  const cardByEmail = new Map(
    ((cards.data ?? []) as { email: string; brand: string | null; last4: string | null }[]).map((card) => [
      card.email,
      [card.brand, card.last4 ? `ending ${card.last4}` : ""].filter(Boolean).join(" ") || "Saved card",
    ]),
  );
  const error = plans.error ?? products.error;
  if (error) return NextResponse.json({ error: adminErrorMessage(error, "Failed to load plans.") }, { status: 500 });

  const names = new Map((products.data ?? []).map((product) => [String(product.id), String(product.name ?? "")]));
  return NextResponse.json({
    plans: (plans.data ?? []).map((row) => {
      const startedOn = String(row.started_on ?? "");
      return {
        id: String(row.id),
        email: String(row.email ?? ""),
        productId: String(row.product_id ?? ""),
        productName: names.get(String(row.product_id)) || String(row.product_id ?? ""),
        price: Number(row.price ?? 0),
        status: row.status === "active" ? "active" : "cancelled",
        startedOn,
        // A cancelled plan has no next refill.
        nextDue: row.status === "active" && startedOn ? addDays(startedOn, CYCLE_DAYS) : null,
        firstName: String(row.first_name ?? ""),
        lastName: String(row.last_name ?? ""),
        mobile: String(row.mobile ?? ""),
        address: String(row.address ?? ""),
        barangay: String(row.barangay ?? ""),
        city: String(row.city ?? ""),
        province: String(row.province ?? ""),
        zip: String(row.zip ?? ""),
        // "" = refills are paid by link. A cancelled plan's card is already removed.
        card: row.status === "active" ? cardByEmail.get(String(row.email ?? "")) ?? "" : "",
        cancelledAt: typeof row.cancelled_at === "string" ? row.cancelled_at : null,
        createdAt: String(row.created_at ?? ""),
      };
    }),
  });
}

export async function POST(req: NextRequest) {
  const denied = await guard();
  if (denied) return denied;

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const id = typeof body.id === "string" && UUID.test(body.id) ? body.id : "";
  if (!id) return NextResponse.json({ error: "Missing plan id." }, { status: 400 });

  if (body.action === "cancel") {
    try {
      if (!(await cancelPlan(supabaseAdminShop!, id))) {
        return NextResponse.json({ error: "This plan is already cancelled, or no longer exists." }, { status: 409 });
      }
    } catch (error) {
      return NextResponse.json({ error: adminErrorMessage(error, "Could not cancel the plan.") }, { status: 500 });
    }
    return NextResponse.json({ ok: true });
  }

  // Stops the automatic charges; the plan goes on and its refills come as a payment link.
  if (body.action === "removeCard") {
    const { data: plan } = await supabaseAdminShop!.from("shop_plans").select("email").eq("id", id).maybeSingle();
    if (!plan?.email) return NextResponse.json({ error: "This plan no longer exists." }, { status: 409 });
    try {
      if (!(await removeSavedCard(supabaseAdminShop!, plan.email))) {
        return NextResponse.json({ error: "This plan has no saved card." }, { status: 409 });
      }
    } catch (error) {
      return NextResponse.json({ error: adminErrorMessage(error, "Could not remove the saved card.") }, { status: 500 });
    }
    return NextResponse.json({ ok: true });
  }

  if (body.action === "delivery") {
    const text = (value: unknown) => (typeof value === "string" ? value.trim().slice(0, 200) : "");
    const row = {
      first_name: text(body.firstName),
      last_name: text(body.lastName),
      mobile: text(body.mobile),
      address: text(body.address),
      barangay: text(body.barangay),
      city: text(body.city),
      province: text(body.province),
      zip: text(body.zip),
    };
    if (!row.first_name || !row.last_name || !row.mobile || !row.address || !row.city || !row.province) {
      return NextResponse.json({ error: "Fill in first name, last name, mobile, address, city and province." }, { status: 400 });
    }

    const { data, error } = await supabaseAdminShop!
      .from("shop_plans")
      .update({ ...row, updated_at: new Date().toISOString() })
      .eq("id", id)
      .eq("status", "active")
      .select("id")
      .maybeSingle();
    if (error) return NextResponse.json({ error: adminErrorMessage(error, "Could not save the delivery details.") }, { status: 500 });
    if (!data) return NextResponse.json({ error: "This plan is cancelled, or no longer exists." }, { status: 409 });
    return NextResponse.json({ ok: true });
  }

  return NextResponse.json({ error: "Unknown action." }, { status: 400 });
}
