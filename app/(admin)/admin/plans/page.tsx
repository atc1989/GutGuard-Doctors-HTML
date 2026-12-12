"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import type { ColumnDef } from "@tanstack/react-table";
import { RefreshCw } from "lucide-react";
import { Alert, FilterTabs, PageBody, Section, StatusDot } from "@/components/admin/blocks";
import { CellStack, DataTable } from "@/components/admin/data-table/data-table";
import { RowActions } from "@/components/admin/data-table/row-actions";
import { ConfirmDialog, EditSheet, Field } from "@/components/admin/form";
import { Button } from "@/components/admin/ui/button";
import { Input } from "@/components/admin/ui/input";

// Gutguard Daily subscribers. Shows names, mobiles and addresses: admin area only, never logged.

type Plan = {
  id: string;
  email: string;
  productName: string;
  price: number;
  status: "active" | "cancelled";
  startedOn: string;
  nextDue: string | null;
  firstName: string;
  lastName: string;
  mobile: string;
  address: string;
  barangay: string;
  city: string;
  province: string;
  zip: string;
  /** The saved card that pays the refills ("Visa ending 1234"), or "" when they are paid by link. */
  card: string;
};
type Delivery = Pick<Plan, "firstName" | "lastName" | "mobile" | "address" | "barangay" | "city" | "province" | "zip">;
type Tab = "active" | "cancelled" | "all";

const peso = (value: number) =>
  new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP", maximumFractionDigits: 0 }).format(value);
/** A YYYY-MM-DD day as "9 Dec 2026". */
const day = (value: string | null) =>
  value
    ? new Intl.DateTimeFormat("en-PH", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(`${value}T00:00:00Z`))
    : "—";
const fullName = (plan: Plan) => `${plan.firstName} ${plan.lastName}`.trim();

async function request<T>(url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Request failed.");
  return data as T;
}

const DELIVERY_FIELDS: { key: keyof Delivery; label: string; required?: boolean; half?: boolean }[] = [
  { key: "firstName", label: "First name", required: true, half: true },
  { key: "lastName", label: "Last name", required: true, half: true },
  { key: "mobile", label: "Mobile", required: true },
  { key: "address", label: "Address", required: true },
  { key: "barangay", label: "Barangay", half: true },
  { key: "city", label: "City", required: true, half: true },
  { key: "province", label: "Province", required: true, half: true },
  { key: "zip", label: "ZIP code", half: true },
];

export default function AdminPlansPage() {
  const [isLoading, setIsLoading] = useState(true);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [tab, setTab] = useState<Tab>("active");
  const [editing, setEditing] = useState<Plan | null>(null);
  const [draft, setDraft] = useState<Delivery | null>(null);
  // Separate from editing so the panel keeps its content while it slides out.
  const [panelOpen, setPanelOpen] = useState(false);
  const [cancelling, setCancelling] = useState<Plan | null>(null);
  const [removingCard, setRemovingCard] = useState<Plan | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function load() {
    setIsLoading(true);
    setError(null);
    try {
      setPlans((await request<{ plans: Plan[] }>("/api/admin/plans")).plans);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not load plans.");
    } finally {
      setIsLoading(false);
    }
  }

  // AdminShell only renders this page once the admin session is valid.
  useEffect(() => {
    load();
  }, []);

  const open = (plan: Plan) => {
    if (plan.status !== "active") return; // a cancelled plan ships nothing, so there is nothing to edit
    setEditing(plan);
    setDraft(plan);
    setPanelOpen(true);
    setError(null);
    setNotice(null);
  };

  async function saveDelivery(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editing || !draft) return;
    setIsSaving(true);
    setError(null);
    try {
      await request("/api/admin/plans", {
        action: "delivery",
        id: editing.id,
        ...Object.fromEntries(DELIVERY_FIELDS.map(({ key }) => [key, draft[key]])),
      });
      setPanelOpen(false);
      setNotice(`Delivery details saved for ${editing.email}.`);
      await load();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not save the delivery details.");
    } finally {
      setIsSaving(false);
    }
  }

  async function removeCard() {
    if (!removingCard) return;
    setIsSaving(true);
    setError(null);
    setNotice(null);
    try {
      await request("/api/admin/plans", { action: "removeCard", id: removingCard.id });
      setNotice(`Saved card removed for ${removingCard.email}. Their refills now come as a payment link.`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not remove the saved card.");
    } finally {
      setRemovingCard(null);
      setIsSaving(false);
      await load();
    }
  }

  async function cancel() {
    if (!cancelling) return;
    setIsSaving(true);
    setError(null);
    setNotice(null);
    try {
      await request("/api/admin/plans", { action: "cancel", id: cancelling.id });
      setNotice(`Plan cancelled for ${cancelling.email}.`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not cancel the plan.");
    } finally {
      setCancelling(null);
      setIsSaving(false);
      await load(); // also after a failure: "already cancelled" means the table is out of date
    }
  }

  const rows = useMemo(() => plans.filter((plan) => tab === "all" || plan.status === tab), [plans, tab]);
  const count = (status: Plan["status"]) => plans.filter((plan) => plan.status === status).length;

  const columns = useMemo<ColumnDef<Plan, unknown>[]>(
    () => [
      { id: "email", accessorKey: "email", meta: { label: "Email" } },
      { id: "goal", accessorKey: "productName", meta: { label: "Goal" } },
      {
        id: "status",
        accessorKey: "status",
        meta: { label: "Status" },
        cell: ({ row }) =>
          row.original.status === "active" ? <StatusDot tone="green">Active</StatusDot> : <StatusDot tone="gray">Cancelled</StatusDot>,
      },
      { id: "started", accessorKey: "startedOn", meta: { label: "Started" }, cell: ({ row }) => day(row.original.startedOn) },
      { id: "nextDue", accessorKey: "nextDue", meta: { label: "Next refill due" }, cell: ({ row }) => day(row.original.nextDue) },
      {
        id: "card",
        accessorKey: "card",
        meta: { label: "Refills paid by" },
        cell: ({ row }) => (row.original.status === "active" ? row.original.card || "Payment link" : "—"),
      },
      {
        id: "price",
        accessorKey: "price",
        meta: { label: "Price", align: "right" },
        cell: ({ row }) => <span className="tabular-nums">{peso(row.original.price)}</span>,
      },
      {
        id: "customer",
        accessorFn: fullName,
        meta: { label: "Customer" },
        cell: ({ row }) => <CellStack title={fullName(row.original) || "—"} sub={row.original.mobile || undefined} />,
      },
      {
        id: "actions",
        enableSorting: false,
        enableHiding: false,
        cell: ({ row }) =>
          row.original.status === "active" ? (
            <div className="flex justify-end">
              <RowActions
                label={`Actions for ${row.original.email}`}
                actions={[
                  { label: "Edit delivery details", onSelect: () => open(row.original) },
                  ...(row.original.card
                    ? [{ label: "Remove saved card", destructive: true, disabled: isSaving, onSelect: () => setRemovingCard(row.original) }]
                    : []),
                  { label: "Cancel plan", destructive: true, disabled: isSaving, onSelect: () => setCancelling(row.original) },
                ]}
              />
            </div>
          ) : null,
      },
    ],
    [isSaving],
  );

  return (
    <PageBody>
      {error && !panelOpen ? <Alert tone="error">{error}</Alert> : null}
      {notice ? <Alert>{notice}</Alert> : null}

      <Section
        actions={
          <div className="flex items-center gap-2">
            <FilterTabs
              label="Filter plans by status"
              value={tab}
              onChange={setTab}
              tabs={[
                { value: "active", label: "Active", count: count("active") },
                { value: "cancelled", label: "Cancelled", count: count("cancelled") },
                { value: "all", label: "All", count: plans.length },
              ]}
            />
            <Button variant="outline" size="icon-sm" onClick={load} disabled={isLoading} aria-label="Refresh plans" title="Refresh plans" className="rounded-lg shadow-none">
              <RefreshCw className={isLoading ? "animate-spin" : undefined} strokeWidth={1.5} />
            </Button>
          </div>
        }
      >
        <DataTable
          data={rows}
          columns={columns}
          loading={isLoading && plans.length === 0}
          searchText={(plan) => `${plan.email} ${fullName(plan)} ${plan.mobile} ${plan.productName}`}
          onRowClick={open}
          emptyText={plans.length === 0 ? "No plans yet" : `No ${tab} plans.`}
        />
      </Section>

      {editing && draft ? (
        <EditSheet
          open={panelOpen}
          onOpenChange={(isOpen) => !isOpen && setPanelOpen(false)}
          title="Delivery details"
          description={`${editing.email} · The next refill ships to these details.`}
          onSubmit={saveDelivery}
          footer={
            <>
              <Button type="button" variant="ghost" size="sm" onClick={() => setPanelOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" size="sm" disabled={isSaving}>
                {isSaving ? "Saving" : "Save"}
              </Button>
            </>
          }
        >
          {error ? <Alert tone="error">{error}</Alert> : null}
          <div className="grid grid-cols-2 gap-3">
            {DELIVERY_FIELDS.map(({ key, label, required, half }) => (
              <Field key={key} label={label} htmlFor={`plan-${key}`} className={half ? undefined : "col-span-2"}>
                <Input
                  id={`plan-${key}`}
                  value={draft[key]}
                  maxLength={200}
                  required={required}
                  onChange={(e) => setDraft((current) => (current ? { ...current, [key]: e.target.value } : current))}
                />
              </Field>
            ))}
          </div>
        </EditSheet>
      ) : null}

      <ConfirmDialog
        open={Boolean(cancelling)}
        onOpenChange={(isOpen) => !isOpen && setCancelling(null)}
        title={`Cancel the plan for ${cancelling?.email ?? ""}?`}
        description="No more refills will be created. An unpaid refill is cancelled; a paid one still ships. A saved card is removed and never charged again. The buyer gets an email. This can't be undone."
        confirmLabel="Cancel plan"
        destructive
        busy={isSaving}
        onConfirm={cancel}
      />
      <ConfirmDialog
        open={Boolean(removingCard)}
        onOpenChange={(isOpen) => !isOpen && setRemovingCard(null)}
        title={`Remove the saved card for ${removingCard?.email ?? ""}?`}
        description="The card is no longer charged for refills. The plan stays active and each refill is emailed as a payment link. The buyer is not emailed about this. This can't be undone."
        confirmLabel="Remove card"
        destructive
        busy={isSaving}
        onConfirm={removeCard}
      />
    </PageBody>
  );
}
