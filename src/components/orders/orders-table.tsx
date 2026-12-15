import Link from "next/link";
import type { ReactNode } from "react";

import type { FulfilmentStatus, LeadContactChannel } from "@/lib/db/schema";
import { formatSGD, formatSgd } from "@/lib/money";
import { primaryOrderIdentifier } from "@/lib/orders/reference";
import {
  type ShipmentCategory,
} from "@/lib/logistics/shipments";

import { ContactChannelIcon } from "./contact-channel-icon";
import { StatusBadge } from "./status-badge";
import { DeleteOrderDialog } from "./delete-order-dialog";
import { DeclineQuoteDialog } from "./decline-quote-dialog";
import { OrderShipmentItems } from "./order-shipment-items";
import {
  OrderSelectCheckbox,
  SelectPageCheckbox,
} from "./order-select-controls";

export function orderHref(order: Pick<OrderRow, "id" | "outstandingCents">): string {
  return `/orders/${order.id}${order.outstandingCents !== undefined ? "#order-money" : ""}`;
}

export type OrderRow = {
  id: string;
  display_id: string;
  order_reference: string | null;
  customer_name: string;
  contact_channel?: LeadContactChannel | null;
  development: string | null;
  move_in_date: Date | string | null;
  installation_date: Date | string | null;
  current_status: FulfilmentStatus;
  price_quoted_cents: number;
  outstandingCents?: number;
  paymentUnconfirmed?: boolean;
  consultant_name: string | null;
  product_line: "curtain" | "mesh";
  shipments: Array<{
    category: ShipmentCategory;
    label: string;
    notNeeded?: boolean;
    freightNumber: string | null;
    batchStartedAt: string | null;
    arrivedCheckedAt: string | null;
  }>;
  hasFreightComponents: boolean;
  // True when the calculator has drifted from the locked quote — a nudge to
  // re-quote on the order detail page.
  isStale?: boolean;
  // Quiet "Payment received / PO sent N days ago" label — independent
  // metadata: its own column on desktop, under the status badge on mobile.
  statusCounter?: string | null;
  // Phase 18 quote rows (Quotes / Declined tabs).
  declined?: boolean;
  /** Saved as a draft: "Quote — not submitted". */
  notSubmitted?: boolean;
  /** N5: "Declined 10 Dec 2026 · Competitor" on the Declined tab. */
  declinedLabel?: string;
  quoteSent?: string;
  validUntil?: string | null;
  expired?: boolean;
  canDecline?: boolean;
  /** Phase 18 D5: Extend the quote's expiry (owner/admin; no linked or in-flight invoice). */
  canExtend?: boolean;
};

/** Which /orders tab the rows belong to (Phase 18 UI item 2). */
export type OrdersVariant = "orders" | "quotes" | "declined";

type Props = {
  orders: OrderRow[];
  variant?: OrdersVariant;
  canDelete?: boolean;
  canSelect?: boolean;
  sort?: "identifier" | "status";
  direction?: "asc" | "desc";
  sortHrefs?: { identifier: string; status: string };
  emptyMessage?: ReactNode;
};

export function formatValidUntil(o: Pick<OrderRow, "validUntil">): string {
  return o.validUntil ? formatDate(`${o.validUntil}T00:00:00`) : "—";
}

// Phase 18 D5 / UI 12: Extend opens the quotation with Valid until focused.
export function ExtendQuoteLink({ orderId }: { orderId: string }) {
  return (
    <Link href={`/orders/${orderId}?focus=expiry`}
      className="inline-flex min-h-11 items-center px-2 text-xs font-medium text-teal-700 hover:text-teal-900 sm:min-h-0 sm:py-1">
      Extend
    </Link>
  );
}

export function ExpiredChip() {
  return (
    <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-700">
      Expired
    </span>
  );
}

export function productLineLabel(line: "curtain" | "mesh"): string {
  return line === "mesh" ? "Mesh" : "Curtains & Blinds";
}

const SG_DATE = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit",
  month: "short",
  year: "numeric",
});

function formatDate(d: Date | string | null): string {
  if (!d) return "—";
  return SG_DATE.format(new Date(d));
}

function SortableHeader({
  label,
  active,
  direction,
  href,
}: {
  label: string;
  active: boolean;
  direction: "asc" | "desc";
  href: string;
}) {
  return (
    <th
      className="px-4 py-3 text-left font-medium"
      aria-sort={active
        ? direction === "asc" ? "ascending" : "descending"
        : "none"}
    >
      <Link
        href={href}
        className="inline-flex items-center gap-1.5 rounded-sm hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
      >
        {label}
        <span aria-hidden="true" className={active ? "text-teal-700" : "text-slate-400"}>
          {active ? direction === "asc" ? "↑" : "↓" : "↕"}
        </span>
        <span className="sr-only">
          Sort {active && direction === "asc" ? "descending" : "ascending"}
        </span>
      </Link>
    </th>
  );
}

export function OrdersTable({
  orders,
  variant = "orders",
  canDelete = false,
  canSelect = false,
  sort,
  direction = "asc",
  sortHrefs = { identifier: "/orders?sort=identifier&dir=asc", status: "/orders?sort=status&dir=asc" },
  emptyMessage,
}: Props) {
  const fulfilment = variant === "orders";
  const quotes = variant === "quotes";
  const declinedTab = variant === "declined";
  const hasActions = canDelete || orders.some((o) => o.canDecline || o.canExtend);
  return (
    <div className="hidden overflow-x-auto rounded-lg border border-slate-200 bg-white md:block">
      <table className={`w-full ${fulfilment ? canSelect ? "min-w-[106rem]" : "min-w-[103rem]" : "min-w-[64rem]"} text-sm`}>
        <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
          <tr>
            {canSelect && (
              <th className="w-12 px-1 py-3" aria-label="Select orders for freight">
                <SelectPageCheckbox />
              </th>
            )}
            <SortableHeader
              label="Order / PO #"
              active={sort === "identifier"}
              direction={direction}
              href={sortHrefs.identifier}
            />
            <th className="text-left px-4 py-3 font-medium">Customer</th>
            <th className="text-left px-4 py-3 font-medium">Development</th>
            <th className="text-left px-4 py-3 font-medium">Product</th>
            {fulfilment && <th className="min-w-72 px-4 py-3 text-left font-medium">Shippable items / freight</th>}
            <th className="text-left px-4 py-3 font-medium">Move-in</th>
            {fulfilment && <th className="text-left px-4 py-3 font-medium">Installation date</th>}
            <SortableHeader
              label="Status"
              active={sort === "status"}
              direction={direction}
              href={sortHrefs.status}
            />
            {fulfilment && <th className="whitespace-nowrap text-left px-4 py-3 font-medium">Elapsed time</th>}
            {quotes && <th className="whitespace-nowrap text-left px-4 py-3 font-medium">Sent</th>}
            {quotes && <th className="whitespace-nowrap text-left px-4 py-3 font-medium">Valid until</th>}
            {declinedTab && <th className="whitespace-nowrap text-left px-4 py-3 font-medium">Declined</th>}
            <th className="text-right px-4 py-3 font-medium">Price</th>
            <th className="text-left px-4 py-3 font-medium">Consultant</th>
            {hasActions && <th className="text-right px-4 py-3 font-medium">Actions</th>}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {orders.map((o) => (
            <tr key={o.id} className="hover:bg-slate-50">
              {canSelect && (
                <td className="px-1 py-3 align-middle">
                  <OrderSelectCheckbox
                    order={{
                      id: o.id,
                      label: primaryOrderIdentifier(o.order_reference, o.display_id),
                    }}
                  />
                </td>
              )}
              <td className="px-4 py-3 font-mono text-xs text-slate-500">
                <Link
                  href={orderHref(o)}
                  className="block hover:text-teal-700"
                >
                  {primaryOrderIdentifier(o.order_reference, o.display_id)}
                </Link>
              </td>
              <td className="px-4 py-3 font-medium text-slate-900">
                <Link href={orderHref(o)} className="flex items-center gap-1.5">
                  <span>{o.customer_name}</span>
                  <ContactChannelIcon channel={o.contact_channel} />
                </Link>
              </td>
              <td className="px-4 py-3 text-slate-600">
                {o.development ?? "—"}
              </td>
              <td className="px-4 py-3 text-slate-600">
                {productLineLabel(o.product_line)}
              </td>
              {fulfilment && (
                <td className="px-4 py-3 text-slate-600">
                  <OrderShipmentItems order={o} />
                </td>
              )}
              <td className="px-4 py-3 text-slate-600">
                {formatDate(o.move_in_date)}
              </td>
              {fulfilment && (
                <td className="px-4 py-3 text-slate-600">
                  {formatDate(o.installation_date)}
                </td>
              )}
              <td className="whitespace-nowrap px-4 py-3">
                <StatusBadge status={o.current_status} declined={o.declined} notSubmitted={o.notSubmitted} />
              </td>
              {fulfilment && (
                <td className="whitespace-nowrap px-4 py-3 text-xs text-slate-600">
                  {o.statusCounter ?? "—"}
                </td>
              )}
              {quotes && (
                <td className="whitespace-nowrap px-4 py-3 text-xs text-slate-600">
                  {o.quoteSent ?? "—"}
                </td>
              )}
              {quotes && (
                <td className="whitespace-nowrap px-4 py-3 text-xs text-slate-600">
                  <span className="inline-flex items-center gap-1.5">
                    {formatValidUntil(o)}
                    {o.expired && <ExpiredChip />}
                  </span>
                </td>
              )}
              {declinedTab && (
                <td className="whitespace-nowrap px-4 py-3 text-xs text-slate-600">
                  {o.declinedLabel ?? "—"}
                </td>
              )}
              <td className="px-4 py-3 text-right font-medium">
                <div className="flex items-center justify-end gap-1.5">
                  {o.isStale && (
                    <span
                      title="Pricing changed since quoted — open to re-quote"
                      className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-700"
                    >
                      Stale
                    </span>
                  )}
                  {formatSGD(o.price_quoted_cents)}
                </div>
                {!o.paymentUnconfirmed && o.outstandingCents !== undefined && o.outstandingCents > 0 && (
                  <div className="mt-0.5 text-xs font-normal text-red-700">
                    {formatSgd(o.outstandingCents)} outstanding
                  </div>
                )}
                {o.paymentUnconfirmed && (
                  <div className="mt-0.5 text-xs font-normal text-amber-700">
                    Payment unconfirmed
                  </div>
                )}
              </td>
              <td className="px-4 py-3 text-slate-600">
                {o.consultant_name ?? "—"}
              </td>
              {hasActions && (
                <td className="px-2 py-3 text-right">
                  <span className="inline-flex items-center justify-end gap-1">
                    {o.canExtend && <ExtendQuoteLink orderId={o.id} />}
                    {o.canDecline && (
                      <DeclineQuoteDialog quotes={[{ id: o.id, displayId: o.display_id }]} variant="row" />
                    )}
                    {canDelete && (
                      <DeleteOrderDialog
                        orderId={o.id}
                        orderIdentifier={primaryOrderIdentifier(
                          o.order_reference,
                          o.display_id,
                        )}
                        customerName={o.customer_name}
                        compact
                      />
                    )}
                  </span>
                </td>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      {orders.length === 0 && (
        <div className="text-center py-12 text-sm text-slate-500">
          {emptyMessage ?? `No ${variant === "quotes" ? "quotes" : variant === "declined" ? "declined quotes" : "orders"} match your filters.`}
        </div>
      )}
    </div>
  );
}
