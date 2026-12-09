"use client";

import { useState } from "react";
import Link from "next/link";

const peso = (value: number) =>
  new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP", maximumFractionDigits: 0 }).format(value);

/** One confirm button, no log-in: the token from the email link is the proof. */
export default function CancelPlan(props: { token: string; goal: string; price: number; cancelled: boolean }) {
  const [cancelled, setCancelled] = useState(props.cancelled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function cancel() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/shop/plans/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: props.token }),
      });
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      if (!response.ok) throw new Error(body.error || "We could not cancel your plan. Please try again.");
      setCancelled(true);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "We could not cancel your plan. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  if (cancelled) {
    return (
      <section className="shop-order-panel" role="status">
        <p className="shop-kicker">Plan cancelled</p>
        <h1>Your Gutguard Daily plan is cancelled</h1>
        <p className="shop-lede">
          No more refills will be made and no more payment links will be sent. A refill you already paid for still
          ships. You can start a new plan anytime at the price shown in the shop.
        </p>
        <Link className="shop-primary" href="/shop">
          Back to shop
        </Link>
      </section>
    );
  }

  return (
    <section className="shop-order-panel">
      <p className="shop-kicker">Gutguard Daily</p>
      <h1>Cancel your plan?</h1>
      <p className="shop-lede">
        {props.goal}, {peso(props.price)} every 30 days.
      </p>
      <p className="shop-note">
        Cancelling stops all future refills and closes any refill you have not paid yet. A refill you already paid for
        still ships. This cannot be undone. A new plan starts at the price shown in the shop that day, which may be
        higher than the {peso(props.price)} you pay now.
      </p>
      {error ? (
        <div className="shop-error" role="alert">
          {error}
        </div>
      ) : null}
      <button type="button" className="shop-primary" onClick={cancel} disabled={busy}>
        {busy ? "Cancelling…" : "Cancel my plan"}
      </button>
      <Link className="shop-secondary" href="/shop">
        Keep my plan
      </Link>
    </section>
  );
}
