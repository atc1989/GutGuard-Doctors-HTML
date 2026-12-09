export type FieldName =
  | "namePrefix"
  | "fullName"
  | "email"
  | "mobile"
  | "specialty"
  | "otherSpecialty"
  | "location"
  | "whereDidYouFindUs";

export type FormValues = Record<FieldName, string>;
export type FieldErrors = Partial<Record<FieldName, boolean>>;

export function normalizeMobile(value: string | undefined) {
  return (value ?? "").replace(/\s|-/g, "");
}

/**
 * Paying for someone else: "" when the recipient is usable, else what to tell the buyer.
 * Shared by the checkout form and /api/shop/orders so both refuse the same things.
 */
export function recipientProblem(recipient: { name?: unknown; mobile?: unknown } | null | undefined, payerMobile: string) {
  const name = typeof recipient?.name === "string" ? recipient.name.trim() : "";
  const mobile = normalizeMobile(typeof recipient?.mobile === "string" ? recipient.mobile : "");
  if (name.length < 2 || name.length > 160 || !/^09\d{9}$/.test(mobile)) return "Add their full name and 11-digit mobile number.";
  // The payer's number is where the checkout code goes; a "gift" to it is just an order for yourself.
  if (mobile === normalizeMobile(payerMobile)) return "This is your own number. Choose Me instead.";
  return "";
}

export function formatPrefixedName(prefix?: string | null, fullName?: string | null) {
  const name = (fullName ?? "").trim();
  if (!name) return "";
  return `${(prefix || "Dr.").trim()} ${name}`;
}

export function validateField(name: FieldName, value: string | undefined, optionalFields: FieldName[] = []) {
  const trimmed = (value ?? "").trim();

  // Where did you find us is optional everywhere.
  if (name === "whereDidYouFindUs" && !trimmed) return true;
  if (optionalFields.includes(name) && !trimmed) return true;
  if (!trimmed) return false;
  if (name === "email") return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed);
  if (name === "mobile") return /^(09|\+639)\d{9}$/.test(normalizeMobile(trimmed));

  return true;
}

export function validateForm(values: FormValues, optionalFields: FieldName[] = []) {
  return (Object.keys(values) as FieldName[]).reduce<FieldErrors>((errors, name) => {
    if (!validateField(name, values[name], optionalFields)) errors[name] = true;
    return errors;
  }, {});
}
