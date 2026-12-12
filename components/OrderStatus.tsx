"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import Image from "next/image";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { CheckIcon } from "@/components/Icons";
import {
  getPublicShopOrder,
  reconcileMayaPayment,
  sendCheckoutCode,
  startMayaCheckout,
  verifyCheckoutCode,
  type PublicShopOrder,
} from "@/lib/api";

// Maya redirects here with ?p=success|failure|cancel. That flag only picks the opening
// copy - the payment result itself always comes from the webhook-written row, because
// a customer can close the Maya tab before the redirect ever fires.
type ReturnFlag = "success" | "failure" | "cancel" | null;

const POLL_INTERVAL_MS = 2000;
const POLL_ATTEMPTS = 10;

const peso = (value: number) =>
  new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP", maximumFractionDigits: 0 }).format(value);

export default function OrderStatus({ orderCode }: { orderCode: string }) {
  const searchParams = useSearchParams();
  const returnFlag = normalizeFlag(searchParams.get("p"));

  const [order, setOrder] = useState<PublicShopOrder | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isConfirming, setIsConfirming] = useState(returnFlag === "success");
  const [isPaying, setIsPaying] = useState(false);
  const [error, setError] = useState("");
  // The buyer left the shop before entering their checkout code: the code step happens here instead.
  const [needsCode, setNeedsCode] = useState(false);
  const [codeSent, setCodeSent] = useState(false);
  // One lockout per channel: asking for a text right after the automatic email must not wait.
  const [locked, setLocked] = useState({ sms: false, email: false });
  const [smsCode, setSmsCode] = useState("");
  const [notice, setNotice] = useState("");
  const pollsLeft = useRef(returnFlag === "success" ? POLL_ATTEMPTS : 0);

  const load = useCallback(async () => {
    const fetched = await getPublicShopOrder(orderCode);
    setOrder(fetched);
    return fetched;
  }, [orderCode]);

  useEffect(() => {
    let cancelled = false;

    load()
      .then(async (fetched) => {
        if (cancelled) return;
        setIsLoading(false);
        if (fetched?.payment_status === "paid") {
          pollsLeft.current = 0;
          setIsConfirming(false);
        }
        // Reopening the emailed order link has no ?p=success flag. Reconcile on
        // every visit too, including paid orders whose receipt needs a retry.
        if (fetched) {
          try {
            const result = await reconcileMayaPayment(orderCode);
            if (!cancelled && (result.changed || result.paymentStatus !== fetched.payment_status)) {
              await load();
              if (result.paymentStatus === "paid") {
                pollsLeft.current = 0;
                setIsConfirming(false);
              }
            }
          } catch {
            // Keep the saved order visible. The checkout endpoint independently
            // verifies Maya before allowing another payment attempt.
          }
        }
      })
      .catch((caught) => {
        if (!cancelled) setError(caught instanceof Error ? caught.message : "Order could not be loaded.");
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [load, orderCode]);

  // Maya redirects the customer back before (or racing with) the server-to-server webhook,
  // so a "success" return waits a few seconds for the row to settle rather than guessing.
  useEffect(() => {
    if (!isConfirming || pollsLeft.current <= 0) return;

    const timer = window.setTimeout(async () => {
      pollsLeft.current -= 1;
      try {
        const fetched = await load();
        if (fetched?.payment_status === "paid") {
          setIsConfirming(false);
          return;
        }

        // Polling exhausted and still not paid: the webhook may have been dropped or
        // never registered. Ask Maya directly rather than telling a paying customer
        // their order is unpaid.
        if (pollsLeft.current <= 0) {
          try {
            const result = await reconcileMayaPayment(orderCode);
            if (result.changed) await load();
          } catch {
            // Reconcile is best-effort; the page falls back to its normal unpaid view.
          }
          setIsConfirming(false);
        }
      } catch {
        setIsConfirming(false);
      }
    }, POLL_INTERVAL_MS);

    return () => window.clearTimeout(timer);
  }, [isConfirming, order, load, orderCode]);

  async function payNow() {
    if (!order) return;
    setIsPaying(true);
    setError("");

    try {
      const result = await startMayaCheckout(order.order_id);
      if (result.redirectUrl) {
        window.location.assign(result.redirectUrl);
        return;
      }
      await load();
    } catch (caught) {
      // The payment gate, not a Maya problem: run the code step here. The code is emailed
      // straight away because an email is free; a text costs a credit, so it waits for the button.
      if (caught instanceof Error && caught.name === "MobileNotVerified") {
        setNeedsCode(true);
        // A code from checkout is still live: ask for that one. Sending another would kill it.
        if ((caught as { codePending?: boolean }).codePending) {
          setCodeSent(true);
          setNotice("Enter the 6-digit checkout code we already sent you. Can't find it? Ask for a new one below.");
          return;
        }
        await sendCode("email");
        return;
      }
      setError(caught instanceof Error ? caught.message : "Payment could not be started.");
    } finally {
      setIsPaying(false);
    }
  }

  async function sendCode(channel: "sms" | "email") {
    if (!order) return;
    setIsPaying(true);
    setError("");
    setNotice("");
    try {
      const result = await sendCheckoutCode(order.order_id, channel);
      if (result.skipped || !result.sent) {
        throw new Error(
          channel === "email"
            ? "We could not email your code. Please contact us with your order code."
            : "We could not text your code. Try the email option instead.",
        );
      }
      setSmsCode("");
      setCodeSent(true);
      // ponytail: a plain 60-second lockout, same as the shop drawer. Keyed by where the code
      // really went, so an old function that texts instead of emailing still locks the text button.
      const used = result.channel;
      setLocked((current) => ({ ...current, [used]: true }));
      window.setTimeout(() => setLocked((current) => ({ ...current, [used]: false })), 60_000);
      // Say where the code really went, which is not always where it was asked to go.
      setNotice(
        result.channel === "email"
          ? `We emailed a 6-digit code to ${order.email_masked}.`
          : "We texted a 6-digit code to the mobile number on your order.",
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "We could not send your code. Try again.");
    } finally {
      setIsPaying(false);
    }
  }

  async function confirmCode(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!order) return;
    setIsPaying(true);
    setError("");
    setNotice("");
    try {
      await verifyCheckoutCode(order.order_id, smsCode);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "That code does not match.");
      setIsPaying(false);
      return;
    }
    setNeedsCode(false);
    await payNow();
  }

  if (isLoading) {
    return (
      <main className="shop-shell">
        <OrderNav />
        <section className="shop-order-panel" aria-busy="true">
          <p className="shop-kicker">Loading</p>
          <h1>Fetching your order</h1>
        </section>
      </main>
    );
  }

  // A failed lookup and a genuinely missing order are different problems: telling a
  // customer their order does not exist when the backend is down sends them to support
  // with the wrong story.
  if (!order) {
    return (
      <main className="shop-shell">
        <OrderNav />
        <section className={error ? "shop-order-panel failed" : "shop-order-panel"}>
          <p className="shop-kicker">{error ? "Could not load" : "Not found"}</p>
          <h1>{error ? "We could not load this order." : `We could not find order ${orderCode}.`}</h1>
          <p className="shop-lede">
            {error
              ? "Your order is safe - this is a problem on our side. Refresh in a moment, or contact us with your order code."
              : "Check the link in your email, or start a new order."}
          </p>
          {error ? <div className="shop-error">{error}</div> : null}
          <Link className="shop-primary" href="/shop">
            <span>Back to the shop</span>
          </Link>
        </section>
      </main>
    );
  }

  const isPaid = order.payment_status === "paid";
  const view = getView(order, returnFlag, isConfirming);

  return (
    <main className="shop-shell">
      <OrderNav />

      <section className={`shop-order-panel ${view.tone}`}>
        {isPaid ? <CheckIcon /> : null}
        <p className="shop-kicker">{view.kicker}</p>
        <h1>{view.headline}</h1>
        <p className="shop-lede">{view.body}</p>

        <dl className="shop-order-meta">
          <div>
            <dt>Order</dt>
            <dd>{order.order_code}</dd>
          </div>
          <div>
            <dt>Placed</dt>
            <dd>{formatDate(order.created_at)}</dd>
          </div>
          <div>
            <dt>Confirmation sent to</dt>
            <dd>{order.email_masked}</dd>
          </div>
          {order.maya_reference ? (
            <div>
              <dt>Payment reference</dt>
              <dd>
                {order.maya_reference}
                <small>Quote this if you contact us</small>
              </dd>
            </div>
          ) : null}
        </dl>

        {/* Shown in every state, not just after payment: someone checking an unpaid order
            is just as likely to be verifying where it ships, and it is cheapest to correct
            an address before fulfilment starts. */}
        {formatDeliveryAddress(order) ? (
          <div className="shop-order-address">
            <p className="shop-kicker">Delivering to</p>
            <p>
              <strong>{order.recipient_first_name ?? order.first_name}</strong>
              <br />
              {formatDeliveryAddress(order)}
            </p>
            <small>Wrong address? Contact us with your order code before we ship.</small>
          </div>
        ) : null}

        {error ? <div className="shop-error">{error}</div> : null}

        {notice ? <p className="shop-note" role="status">{notice}</p> : null}

        {view.showPayButton && needsCode ? (
          <>
            {codeSent ? (
              <form className="shop-form" onSubmit={confirmCode}>
                <label className="shop-field" htmlFor="sms-code">
                  <span>Checkout code</span>
                  <input
                    id="sms-code"
                    name="code"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={6}
                    placeholder="123456"
                    value={smsCode}
                    onChange={(event) => setSmsCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                  />
                </label>
                <button type="submit" className="shop-primary" disabled={isPaying || smsCode.length !== 6}>
                  <span>
                    {isPaying ? "One moment" : `Confirm and pay ${peso(order.total_amount)}`}
                    <small>Card, Maya wallet, QRPh or online banking</small>
                  </span>
                </button>
              </form>
            ) : (
              <p className="shop-note">Enter a 6-digit code before paying. Choose where we send it.</p>
            )}
            <button type="button" className="shop-secondary" onClick={() => sendCode("email")} disabled={isPaying || locked.email}>
              {locked.email ? "A new email can be sent in a minute" : codeSent ? "Email me a new code" : "Email me the code"}
            </button>
            <button type="button" className="shop-secondary" onClick={() => sendCode("sms")} disabled={isPaying || locked.sms}>
              {locked.sms ? "A new text can be sent in a minute" : "Text me the code instead"}
            </button>
          </>
        ) : view.showPayButton ? (
          <button type="button" className="shop-primary" onClick={payNow} disabled={isPaying}>
            <span>
              {isPaying ? "Opening secure Maya checkout" : `Pay ${peso(order.total_amount)} with Maya`}
              <small>Card, Maya wallet, QRPh or online banking</small>
            </span>
          </button>
        ) : null}

        {isConfirming ? <p className="shop-note">Confirming your payment with Maya. This usually takes a few seconds.</p> : null}
      </section>

      <section className="shop-order-panel">
        <p className="shop-kicker">Summary</p>
        <div className="shop-lines">
          {order.items.map((item) => (
            <article className="shop-line" key={item.id}>
              <div>
                <strong>{item.name}</strong>
                <span>
                  {item.caps} capsules - {peso(item.price)}
                </span>
              </div>
              <span>x{item.qty}</span>
              <b>{peso(item.price * item.qty)}</b>
            </article>
          ))}
          <div className="shop-total">
            <span>Subtotal</span>
            <strong>{peso(order.subtotal)}</strong>
          </div>
          <div className="shop-total">
            {/* The customer thinks in "Davao City", not in the internal rate zone. */}
            <span>Shipping {order.city ? `to ${order.city}` : ""}</span>
            <strong>{order.shipping_fee ? peso(order.shipping_fee) : order.shipping_region === "Free delivery" ? "Free" : "For review"}</strong>
          </div>
          <div className="shop-total grand">
            <span>Total</span>
            <strong>{peso(order.total_amount)}</strong>
          </div>
        </div>
      </section>
    </main>
  );
}

function OrderNav() {
  return (
    <nav className="shop-nav" aria-label="Shop header">
      <Link className="shop-brand" href="/">
        <Image src="/gutguard-logo.png" alt="GutGuard" width={34} height={40} priority />
        <span>GutGuard</span>
      </Link>
      <Link className="shop-nav-link" href="/shop">
        Back to shop
      </Link>
    </nav>
  );
}

function getView(order: PublicShopOrder, flag: ReturnFlag, isConfirming: boolean) {
  // Checked before `paid` and `cancelled`: a refund sets payment_status refunded while the
  // order status also moves to cancelled, and "cancelled" is the wrong story for a refund.
  if (order.payment_status === "refunded") {
    return {
      tone: "cancelled",
      kicker: "Refunded",
      headline: "This order was refunded.",
      body: "The payment has been returned to your original payment method. Refunds usually take a few banking days to appear.",
      showPayButton: false,
    };
  }

  // Authorised but not captured. Never offer to pay again - the money is already held.
  if (order.payment_status === "review") {
    return {
      tone: "pending",
      kicker: "Payment on hold",
      headline: "Your payment is being confirmed.",
      body: "The payment went through and is being verified. Nothing more is needed from you - we will email you once it clears and contact you using the details on your order.",
      showPayButton: false,
    };
  }

  if (order.payment_status === "paid") {
    return {
      tone: "paid",
      kicker: "Paid",
      headline: `Payment received, ${order.first_name}.`,
      body: "Our team will contact you using the details on your order to confirm delivery before it ships. Keep this page for your reference.",
      showPayButton: false,
    };
  }

  if (order.status === "cancelled") {
    return {
      tone: "cancelled",
      kicker: "Cancelled",
      headline: "This order was cancelled.",
      body: "The payment window expired or the order was cancelled. You can place a new order any time.",
      showPayButton: false,
    };
  }

  if (isConfirming) {
    return {
      tone: "pending",
      kicker: "Confirming",
      headline: "Checking your payment.",
      body: "Maya is confirming the transaction. This page updates on its own.",
      showPayButton: false,
    };
  }

  if (flag === "failure" || order.payment_status === "failed") {
    return {
      tone: "failed",
      kicker: "Payment failed",
      headline: "That payment did not go through.",
      body: "Nothing was charged and your order is still saved. Try again with the same or a different payment method.",
      showPayButton: true,
    };
  }

  if (flag === "cancel") {
    return {
      tone: "pending",
      kicker: "Cancelled at Maya",
      headline: "You stopped the payment.",
      body: "Your order is still saved and nothing was charged. Pay whenever you are ready.",
      showPayButton: true,
    };
  }

  return {
    tone: "pending",
    kicker: "Awaiting payment",
    headline: `Order ${order.order_code} is saved.`,
    body: "Complete payment to reserve your stock. We only ship after payment is confirmed.",
    showPayButton: true,
  };
}

function normalizeFlag(value: string | null): ReturnFlag {
  return value === "success" || value === "failure" || value === "cancel" ? value : null;
}

function formatDeliveryAddress(order: PublicShopOrder) {
  return [order.address, order.barangay, order.city, order.province, order.zip].filter(Boolean).join(", ");
}

function formatDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "--";
  return new Intl.DateTimeFormat("en-PH", { month: "short", day: "numeric", year: "numeric" }).format(date);
}
