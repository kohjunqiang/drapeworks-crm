import "server-only";

import { sql, type Transaction } from "kysely";

import type { DB } from "@/lib/db/schema";
import { UserFacingError } from "@/lib/user-facing-error";

export const LEDGER_DEPOSIT_AMOUNT_WRITE_ERROR =
  "A deposit payment is still being confirmed in Zoho Books. Open the invoice workspace and reconcile it before changing the price or deposit.";
export const ORDER_PAYMENT_AMOUNT_WRITE_ERROR =
  "A payment is still being recorded for this order. Refresh and reconcile it before changing the price or deposit.";
export const PRICE_BELOW_PAID_AMOUNT_WRITE_ERROR =
  "The price can't go below what has been paid. Void or correct a payment first, or use Edit payment.";
export const ZOHO_DEPOSIT_AMOUNT_WRITE_ERROR =
  "This deposit is linked to a Zoho payment. Correct it in Zoho Books instead of editing the order directly.";
export const CRM_DEPOSIT_ZERO_AMOUNT_WRITE_ERROR =
  "Void the deposit instead of setting it to S$0.";
export const CRM_DEPOSIT_MISMATCH_AMOUNT_WRITE_ERROR =
  "This order has a live CRM deposit. Use Edit payment so the deposit receipt is corrected together with the order.";

type CurrentAmounts = {
  price_quoted_cents: number;
  deposit_cents: number;
};

export type NextOrderAmounts = {
  priceQuotedCents?: number;
  depositCents?: number;
};

/** Whether a write actually changes either commercial amount. Rewriting the same values is a non-price edit. */
export function orderAmountsChanged(current: CurrentAmounts, next: NextOrderAmounts): boolean {
  return (next.priceQuotedCents !== undefined && next.priceQuotedCents !== current.price_quoted_cents)
    || (next.depositCents !== undefined && next.depositCents !== current.deposit_cents);
}

export function orderAmountWriteRefusal(blocker: string): string {
  switch (blocker) {
    case "ledger_deposit": return LEDGER_DEPOSIT_AMOUNT_WRITE_ERROR;
    case "price_below_paid": return PRICE_BELOW_PAID_AMOUNT_WRITE_ERROR;
    case "zoho_deposit": return ZOHO_DEPOSIT_AMOUNT_WRITE_ERROR;
    case "crm_deposit_zero": return CRM_DEPOSIT_ZERO_AMOUNT_WRITE_ERROR;
    case "crm_deposit_mismatch": return CRM_DEPOSIT_MISMATCH_AMOUNT_WRITE_ERROR;
    default: return ORDER_PAYMENT_AMOUNT_WRITE_ERROR;
  }
}

/**
 * Lock the order before checking whether an amount write may proceed. Payment
 * claims take the same order lock before writing their ledger/payment row, so
 * either this check sees the committed claim or the claim sees the committed
 * amount change and fails its own freshness check. The database trigger is the
 * independent backstop for writes that do not use this helper.
 */
export async function assertOrderAmountWritesOpen(
  executor: Transaction<DB>,
  orderId: string,
  next: NextOrderAmounts,
): Promise<void> {
  const order = await executor
    .selectFrom("orders")
    .select(["price_quoted_cents", "deposit_cents"])
    .where("id", "=", orderId)
    .forUpdate()
    .executeTakeFirst();
  if (!order) throw new UserFacingError("Order not found");
  if (!orderAmountsChanged(order, next)) return;

  const nextPrice = next.priceQuotedCents ?? order.price_quoted_cents;
  const nextDeposit = next.depositCents ?? order.deposit_cents;
  const result = await sql<{ blocker: string | null }>`
    select public.order_amount_write_blocker(${orderId}::uuid, ${nextPrice}::integer, ${nextDeposit}::integer) as blocker
  `.execute(executor);
  const blocker = result.rows[0]?.blocker;
  if (blocker) throw new UserFacingError(orderAmountWriteRefusal(blocker));
}
