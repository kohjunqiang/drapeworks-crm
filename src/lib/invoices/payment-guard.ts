import "server-only";

import type { Kysely, Transaction } from "kysely";

import type { DB } from "@/lib/db/schema";
import type { DB as InvoiceLedgerDB } from "@/lib/db/invoice-ledger-schema";

export const PAYMENT_IN_FLIGHT_MESSAGE = "A deposit payment for this order is still being recorded or is unconfirmed in Zoho Books. Open the invoice workspace and reconcile the payment first.";

type PaymentLedgerRow = {
  payment_state: string | null;
  claim_token: string | null;
  claim_kind: string | null;
};

export function paymentOperationInFlight(ledger: PaymentLedgerRow | null | undefined): boolean {
  return Boolean(
    ledger && (
      ["pending", "uncertain"].includes(ledger.payment_state ?? "") ||
      (ledger.claim_token && ledger.claim_kind === "payment")
    ),
  );
}

type LedgerDatabase = Pick<InvoiceLedgerDB, "order_invoice_ledger">;
type Connection = Kysely<DB> | Transaction<DB>;

export async function depositPaymentInFlight(trx: Connection, orderId: string): Promise<boolean> {
  const ledgerDb = trx as unknown as Kysely<LedgerDatabase>;
  const ledger = await ledgerDb
    .selectFrom("order_invoice_ledger")
    .select(["payment_state", "claim_token", "claim_kind"])
    .where("order_id", "=", orderId)
    .forUpdate()
    .executeTakeFirst();
  return paymentOperationInFlight(ledger);
}

/**
 * E-S4: whether the job was declined, read under its order row lock. A Zoho
 * invoice, update or deposit claim must re-check this inside the claiming
 * transaction — a decline committed after the workspace was loaded would
 * otherwise still reach Zoho.
 */
export async function jobDeclinedUnderLock(trx: Connection, orderId: string): Promise<boolean> {
  const job = await trx.selectFrom("orders").select("declined_at")
    .where("id", "=", orderId).forUpdate().executeTakeFirstOrThrow();
  return job.declined_at !== null;
}
