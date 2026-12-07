import type { FulfilmentStatus } from "@/lib/db/schema";

export type ConsultationProduct = "curtain" | "mesh";

export function consultationCustomerCookie(product: ConsultationProduct): string {
  return `drapeworks-consultation-customer-${product}`;
}

/**
 * Order statuses that still count as "awaiting deposit" when grouping repeat
 * customers and copying measurement templates. A customer with ANY order at
 * one of these statuses belongs under "Existing customers"; once every order
 * has reached deposit_received or later they belong under "Past customers"
 * instead. A positive deposit_cents is only the quoted amount, never proof of
 * receipt — status, not money, is the gate. Draft orders carry order_recorded,
 * so they qualify without a special case.
 *
 * The picker query uses these statuses only to split "Existing customers" from
 * "Past customers"; the measurement-template lookup uses them as a hard gate.
 * The selection cookie action accepts any customer with an order, and customer
 * prefill uses these statuses only to prefer an unpaid order's address before
 * falling back to the latest order overall.
 */
export const PRE_DEPOSIT_ORDER_STATUSES: readonly FulfilmentStatus[] = [
  "order_recorded",
  "quotation_sent",
];
