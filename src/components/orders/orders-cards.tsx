import { OrderShipmentItems } from "./order-shipment-items";
import Link from "next/link";
import type { ReactNode } from "react";

import { formatSGD, formatSgd } from "@/lib/money";
import { primaryOrderIdentifier } from "@/lib/orders/reference";

import { ExpiredChip, ExtendQuoteLink, formatValidUntil, orderHref, productLineLabel, type OrdersVariant } from "./orders-table";
import { DeclineQuoteDialog } from "./decline-quote-dialog";

import { ContactChannelIcon } from "./contact-channel-icon";
import { StatusBadge } from "./status-badge";
import type { OrderRow } from "./orders-table";
import { DeleteOrderDialog } from "./delete-order-dialog";
import { OrderSelectCheckbox, SelectPageRow } from "./order-select-controls";

type Props = {
  orders: OrderRow[];
  variant?: OrdersVariant;
  canDelete?: boolean;
  canSelect?: boolean;
  emptyMessage?: ReactNode;
};

const SG_DATE = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit",
  month: "short",
  year: "numeric",
});

function formatDate(d: Date | string | null): string {
  if (!d) return "—";
  return SG_DATE.format(new Date(d));
}

export function OrdersCards({ orders, variant = "orders", canDelete = false, canSelect = false, emptyMessage }: Props) {
  const fulfilment = variant === "orders";
  return (
    <div className="md:hidden space-y-3">
      {canSelect && <SelectPageRow />}
      {orders.map((o) => (
        <article key={o.id} className="rounded-lg border border-slate-200 bg-white p-4">
          <div className="flex items-start gap-1">
            {/* 44px target deliberately outside the card link — tapping it must
                never navigate. */}
            {canSelect && (
              <OrderSelectCheckbox
                order={{
                  id: o.id,
                  label: primaryOrderIdentifier(o.order_reference, o.display_id),
                }}
              />
            )}
          <Link href={orderHref(o)} className="block min-w-0 flex-1 active:bg-slate-50">
          <div className="flex items-start justify-between gap-2 mb-2">
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-1.5 font-semibold text-slate-900">
                <span className="min-w-0 truncate">{o.customer_name}</span>
                <ContactChannelIcon channel={o.contact_channel} />
              </div>
              <div className="text-xs text-slate-500 mt-0.5">
                {[o.development, primaryOrderIdentifier(o.order_reference, o.display_id)]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
            </div>
            <div className="flex flex-col items-end font-semibold text-slate-900 text-sm">
              <div className="flex items-center gap-1.5">
                {o.isStale && (
                  <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-700">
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
            </div>
          </div>
          <div className="flex items-center justify-between gap-2 mt-3">
            <div>
              <StatusBadge status={o.current_status} declined={o.declined} notSubmitted={o.notSubmitted} />
              {fulfilment && o.statusCounter && (
                <div className="mt-1 text-xs text-slate-600">
                  {o.statusCounter}
                </div>
              )}
            </div>
            <div className="text-xs text-slate-500">
              Move-in {formatDate(o.move_in_date)}
            </div>
          </div>
          <div className="text-xs text-slate-500 mt-2">
            Product: {productLineLabel(o.product_line)}
          </div>
          {variant === "quotes" && (
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-500">
              <span>{o.quoteSent ?? "Not sent"}</span>
              <span className="inline-flex items-center gap-1.5">Valid until {formatValidUntil(o)}{o.expired && <ExpiredChip />}</span>
            </div>
          )}
          {variant === "declined" && o.declinedLabel && (
            <div className="mt-2 text-xs text-slate-500">{o.declinedLabel}</div>
          )}
          </Link>
          </div>
          {fulfilment && (o.shipments.length > 0 || o.hasFreightComponents) && (
            <div className="mt-2 space-y-1.5 text-xs">
              <div className="font-medium text-slate-600">Shippable items / freight</div>
              <OrderShipmentItems order={o} />
            </div>
          )}
          {fulfilment && (
            <div className="text-xs text-slate-500 mt-2">
              Installation: {formatDate(o.installation_date)}
            </div>
          )}
          {o.consultant_name && (
            <div className="text-xs text-slate-400 mt-2">
              {o.consultant_name}
            </div>
          )}
          {(canDelete || o.canDecline || o.canExtend) && (
            <div className="mt-3 flex min-h-11 items-center justify-end gap-2 border-t border-slate-100 pt-2">
              {o.canExtend && <ExtendQuoteLink orderId={o.id} />}
              {o.canDecline && (
                <DeclineQuoteDialog quotes={[{ id: o.id, displayId: o.display_id }]} variant="row" />
              )}
              {canDelete && <DeleteOrderDialog
                orderId={o.id}
                orderIdentifier={primaryOrderIdentifier(
                  o.order_reference,
                  o.display_id,
                )}
                customerName={o.customer_name}
                compact
              />}
            </div>
          )}
        </article>
      ))}
      {orders.length === 0 && (
        <div className="text-center py-12 text-sm text-slate-500">
          {emptyMessage ?? `No ${variant === "quotes" ? "quotes" : variant === "declined" ? "declined quotes" : "orders"} match your filters.`}
        </div>
      )}
    </div>
  );
}
