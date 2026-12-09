// Server-only Maya Checkout client. Never import this from a "use client" module.
// Docs: https://developers.maya.ph/reference/accept-one-time-payment-using-maya-checkout

const DEFAULT_BASE_URL = "https://pg-sandbox.paymaya.com";

export const mayaBaseUrl = process.env.MAYA_API_BASE ?? DEFAULT_BASE_URL;
export const isMayaConfigured = Boolean(process.env.MAYA_PUBLIC_KEY && process.env.MAYA_SECRET_KEY);

export type MayaAmount = { value: string; currency: "PHP" };

export type MayaAddress = {
  line1?: string;
  line2?: string;
  city?: string;
  state?: string;
  zipCode?: string;
  /** ISO 3166 alpha-2. Required by the Kount address spec. */
  countryCode: string;
};

export type MayaCheckoutRequest = {
  totalAmount: {
    value: string;
    currency: "PHP";
    details?: { subtotal?: string; shippingFee?: string };
  };
  // Kount Buyer spec (required when the merchant has fraud protection enabled).
  // Under Basic Buyer every field here is optional, so this shape satisfies both.
  buyer?: {
    firstName: string;
    lastName: string;
    middleName?: string;
    contact: { phone?: string; email?: string };
    billingAddress: MayaAddress;
    shippingAddress: MayaAddress & {
      firstName?: string;
      lastName?: string;
      phone?: string;
      email?: string;
      shippingType?: "ST" | "SD";
    };
  };
  items?: Array<{
    name: string;
    quantity: string;
    code?: string;
    amount: MayaAmount;
    totalAmount: MayaAmount;
  }>;
  redirectUrl: { success: string; failure: string; cancel: string };
  requestReferenceNumber: string;
  metadata?: Record<string, unknown>;
};

export type MayaCheckoutResponse = { checkoutId: string; redirectUrl: string };

/** Maya's payment lifecycle statuses. PAYMENT_SUCCESS is the only terminal "money moved" state. */
export type MayaPaymentStatus =
  | "PENDING_TOKEN"
  | "PENDING_PAYMENT"
  | "FOR_AUTHENTICATION"
  | "AUTHENTICATING"
  | "AUTH_SUCCESS"
  | "AUTH_FAILED"
  | "AUTHORIZED"
  | "PAYMENT_SUCCESS"
  | "PAYMENT_FAILED"
  | "PAYMENT_EXPIRED"
  | "PAYMENT_CANCELLED"
  | "VOIDED"
  | "REFUNDED";

export type MayaPayment = {
  id: string;
  status: MayaPaymentStatus | string;
  paymentStatus?: MayaPaymentStatus | string;
  requestReferenceNumber?: string;
  receiptNumber?: string;
  amount?: string | number;
  currency?: string;
  fundSource?: { type?: string; description?: string };
  receipt?: { transactionId?: string; receiptNo?: string };
};

/** Amounts are PHP with 2 decimals; Maya rejects floats formatted any other way. */
export function toMayaAmount(value: number): string {
  return value.toFixed(2);
}

export class MayaApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "MayaApiError";
    this.status = status;
  }
}

function basicAuth(key: string) {
  // Trimmed: a key pasted into Vercel with a trailing space or newline is a 401 from Maya.
  return `Basic ${Buffer.from(`${key.trim()}:`).toString("base64")}`;
}

async function mayaFetch(path: string, key: string, init?: RequestInit) {
  const response = await fetch(`${mayaBaseUrl}${path}`, {
    ...init,
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      authorization: basicAuth(key),
      ...init?.headers,
    },
    cache: "no-store",
  });

  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      (body && typeof body === "object" && "message" in body && String((body as { message: unknown }).message)) ||
      `Maya request failed (${response.status})`;
    throw new MayaApiError(message, response.status);
  }

  return body;
}

/** Create Checkout uses the PUBLIC key. Returns the Maya-hosted page to redirect to. */
export async function createMayaCheckout(payload: MayaCheckoutRequest): Promise<MayaCheckoutResponse> {
  const publicKey = process.env.MAYA_PUBLIC_KEY;
  if (!publicKey) throw new Error("MAYA_PUBLIC_KEY is not set.");

  const body = (await mayaFetch("/checkout/v1/checkouts", publicKey, {
    method: "POST",
    body: JSON.stringify(payload),
  })) as MayaCheckoutResponse;

  if (!body?.checkoutId || !body?.redirectUrl) throw new Error("Maya did not return complete checkout details.");
  return body;
}

/**
 * Retrieve Payment uses the SECRET key. The webhook handler calls this instead of
 * trusting the posted body, so a spoofed webhook cannot mark an order paid.
 */
export async function getMayaPayment(paymentId: string): Promise<MayaPayment> {
  const secretKey = process.env.MAYA_SECRET_KEY;
  if (!secretKey) throw new Error("MAYA_SECRET_KEY is not set.");

  return (await mayaFetch(`/payments/v1/payments/${encodeURIComponent(paymentId)}`, secretKey)) as MayaPayment;
}

/** Recovery when creation succeeded at Maya but the response or local save was lost. */
export async function getMayaPaymentsByReference(reference: string): Promise<MayaPayment[]> {
  const secretKey = process.env.MAYA_SECRET_KEY;
  if (!secretKey) throw new Error("MAYA_SECRET_KEY is not set.");
  const payments = await mayaFetch(`/payments/v1/payment-rrns/${encodeURIComponent(reference)}`, secretKey);
  if (!Array.isArray(payments)) throw new Error("Maya returned an invalid payment lookup.");
  return payments as MayaPayment[];
}

/*
 * Maya Vault (saved cards), for Gutguard Daily refills. All SECRET key. The card itself never
 * reaches us: the browser tokenizes it with the public key (Create Payment Token) and posts only
 * the token to /api/maya/vault.
 * Docs: https://developers.maya.ph/docs/maya-vault
 */

type Buyer = NonNullable<MayaCheckoutRequest["buyer"]>;
type Redirects = MayaCheckoutRequest["redirectUrl"];

export type MayaVaultCard = {
  cardTokenId: string;
  id: string;
  /** PREVERIFICATION until the buyer finishes verificationUrl (3DS and a small card check), then VERIFIED. */
  state: string;
  cardType?: string;
  maskedPan?: string;
  verificationUrl?: string;
};

/** A vaulted charge: a payment, plus a verificationUrl when Maya asks 3DS for it. */
export type MayaVaultPayment = MayaPayment & { verificationUrl?: string };

function secretKey() {
  const key = process.env.MAYA_SECRET_KEY;
  if (!key) throw new Error("MAYA_SECRET_KEY is not set.");
  return key;
}

const customerPath = (customerId: string) => `/payments/v1/customers/${encodeURIComponent(customerId)}`;
const cardPath = (customerId: string, cardToken: string) => `${customerPath(customerId)}/cards/${encodeURIComponent(cardToken)}`;

export async function createMayaCustomer(buyer: Buyer): Promise<{ id: string }> {
  return (await mayaFetch("/payments/v1/customers", secretKey(), { method: "POST", body: JSON.stringify(buyer) })) as { id: string };
}

export async function createMayaCard(
  customerId: string,
  paymentTokenId: string,
  redirectUrl: Redirects,
  requestReferenceNumber: string,
): Promise<MayaVaultCard> {
  return (await mayaFetch(`${customerPath(customerId)}/cards`, secretKey(), {
    method: "POST",
    body: JSON.stringify({ paymentTokenId, isDefault: true, redirectUrl, requestReferenceNumber }),
  })) as MayaVaultCard;
}

export async function getMayaCard(customerId: string, cardToken: string): Promise<MayaVaultCard> {
  return (await mayaFetch(cardPath(customerId, cardToken), secretKey())) as MayaVaultCard;
}

/** Removes the card from Maya's vault, so it can never be charged again. */
export async function deleteMayaCard(customerId: string, cardToken: string): Promise<void> {
  await mayaFetch(cardPath(customerId, cardToken), secretKey(), { method: "DELETE" });
}

/**
 * Create Customer Payment. Unlike Checkout, totalAmount is `{ amount }`, not `{ value }`
 * (sandbox refuses `{ value }` with "totalAmount.amount: A valid amount is required").
 * `items` is required by the Kount spec; Basic merchants accept it too.
 */
export async function chargeMayaCard(
  customerId: string,
  cardToken: string,
  payload: {
    amount: number;
    items: NonNullable<MayaCheckoutRequest["items"]>;
    redirectUrl: Redirects;
    requestReferenceNumber: string;
  },
): Promise<MayaVaultPayment> {
  const { amount, ...rest } = payload;
  return (await mayaFetch(`${cardPath(customerId, cardToken)}/payments`, secretKey(), {
    method: "POST",
    body: JSON.stringify({ totalAmount: { amount: Number(toMayaAmount(amount)), currency: "PHP" }, ...rest }),
  })) as MayaVaultPayment;
}

/**
 * Cancel Payment via ID: closes an unpaid payment or Checkout session, so it can no longer be
 * paid. Sandbox: an unopened checkout goes PENDING_TOKEN -> PAYMENT_CANCELLED.
 */
export async function cancelMayaPayment(paymentId: string): Promise<MayaPayment> {
  return (await mayaFetch(`/payments/v1/payments/${encodeURIComponent(paymentId)}/cancel`, secretKey(), {
    method: "POST",
    body: "{}",
  })) as MayaPayment;
}
