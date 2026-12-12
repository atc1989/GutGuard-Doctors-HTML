import { NextResponse } from "next/server";
import { shopOrigin } from "@/lib/maya-payable";
import { runPlanRenewals } from "@/lib/plan-renewal-job";
import { isSupabaseAdminConfigured } from "@/lib/supabase-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The daily Gutguard Daily job. Not scheduled yet: until release it is called by hand on the
 * sandbox deployment, with `Authorization: Bearer <CRON_SECRET>` (the header Vercel Cron sends).
 * Without CRON_SECRET set the route is off.
 */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || !isSupabaseAdminConfigured) return NextResponse.json({ error: "Not configured." }, { status: 503 });
  if (request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }

  try {
    const result = await runPlanRenewals(shopOrigin(request));
    return NextResponse.json(result, { status: result.errors.length ? 500 : 200 });
  } catch (error) {
    console.error("Plan renewals failed", error);
    return NextResponse.json({ error: "Plan renewals failed." }, { status: 500 });
  }
}
