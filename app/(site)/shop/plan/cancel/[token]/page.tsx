import Image from "next/image";
import Link from "next/link";
import CancelPlan from "@/components/CancelPlan";
import { getSupabaseAdmin, isSupabaseAdminConfigured } from "@/lib/supabase-admin";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Cancel your Gutguard Daily plan",
  robots: { index: false, follow: false },
};

/** The page behind the cancel link in every plan email. The token in the URL is the only key. */
export default async function CancelPlanPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const plan = await loadPlan(token);

  return (
    <main className="shop-shell">
      <nav className="shop-nav" aria-label="Shop header">
        <Link className="shop-brand" href="/">
          <Image src="/gutguard-logo.png" alt="GutGuard" width={34} height={40} priority />
          <span>GutGuard</span>
        </Link>
        <Link className="shop-nav-link" href="/shop">
          Back to shop
        </Link>
      </nav>
      {plan ? (
        <CancelPlan token={token} goal={plan.goal} price={plan.price} cancelled={plan.status !== "active"} />
      ) : (
        <section className="shop-order-panel failed">
          <p className="shop-kicker">Link not valid</p>
          <h1>We could not find this plan</h1>
          <p className="shop-lede">
            Open the cancel link from your most recent Gutguard Daily email, or reply to that email and we will cancel
            the plan for you.
          </p>
        </section>
      )}
    </main>
  );
}

async function loadPlan(token: string) {
  if (!isSupabaseAdminConfigured || !/^[0-9a-f]{64}$/.test(token)) return null;
  const supabase = getSupabaseAdmin();
  const { data: plan } = await supabase
    .from("shop_plans").select("status, price, product_id").eq("cancel_token", token).maybeSingle();
  if (!plan) return null;
  const { data: product } = await supabase.from("products").select("name").eq("id", plan.product_id).maybeSingle();
  return { status: plan.status as string, price: Number(plan.price), goal: String(product?.name ?? "Gutguard Daily") };
}
