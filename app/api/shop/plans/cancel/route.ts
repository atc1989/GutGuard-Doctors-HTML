import { NextResponse } from "next/server";
import { cancelPlan } from "@/lib/plans";
import { getSupabaseAdmin, isSupabaseAdminConfigured } from "@/lib/supabase-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The buyer's cancel link. The only proof asked for is the plan's secret token, which is sent
 * only to the plan's email address. Rate-limited per IP in proxy.ts.
 */
export async function POST(request: Request) {
  if (!isSupabaseAdminConfigured) return NextResponse.json({ error: "Not available on this environment." }, { status: 503 });

  let token = "";
  try {
    token = String(((await request.json()) as { token?: unknown })?.token ?? "");
  } catch {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }
  if (!/^[0-9a-f]{64}$/.test(token)) return NextResponse.json({ error: "This cancel link is not valid." }, { status: 404 });

  try {
    const supabase = getSupabaseAdmin();
    const { data: plan, error } = await supabase.from("shop_plans").select("id, status").eq("cancel_token", token).maybeSingle();
    if (error) throw error;
    if (!plan) return NextResponse.json({ error: "This cancel link is not valid." }, { status: 404 });
    // Already cancelled counts as done: a second click must not look like a failure.
    if (plan.status === "active") await cancelPlan(supabase, plan.id);
    return NextResponse.json({ cancelled: true });
  } catch (error) {
    console.error("Plan cancel failed", error);
    return NextResponse.json({ error: "We could not cancel your plan. Please try again, or reply to any plan email." }, { status: 500 });
  }
}
