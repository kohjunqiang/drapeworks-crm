import "server-only";

import { sql, type Kysely, type Selectable, type Transaction } from "kysely";

import type { DB } from "@/lib/db/schema";
import type {
  DB as InvoiceLedgerDB,
  OrderMoney as OrderMoneyView,
  OrderPayments,
} from "@/lib/db/invoice-ledger-schema";
export { formatSgd } from "@/lib/money";

type LedgerDatabase = Pick<InvoiceLedgerDB, "order_money" | "order_payments">;
type Connection = Kysely<DB> | Transaction<DB>;

export type OrderPaymentRow = Selectable<OrderPayments>;

export type OrderMoneySummary = {
  orderId: string;
  quotedCents: number;
  invoicedCents: number | null;
  invoiceNumber: string | null;
  zohoInvoiceReady: boolean;
  basisCents: number;
  paidCents: number;
  outstandingCents: number;
  invoiceMismatch: boolean;
  inFlight: boolean;
  invoicePresent: boolean;
  invoiceUnresolved: boolean;
};

export type LoadedOrderMoney = OrderMoneySummary & {
  /** Every payment row of the order: live rows, then in-flight rows, then inactive rows; newest first within each group. */
  payments: OrderPaymentRow[];
};

type RawOrderMoneyRow = Omit<Selectable<OrderMoneyView>, "zoho_invoice_ready"> & {
  zoho_invoice_ready: boolean | null;
};

function ledgerDb(executor: Connection): Kysely<LedgerDatabase> {
  return executor as unknown as Kysely<LedgerDatabase>;
}

function moneySummary(row: RawOrderMoneyRow): OrderMoneySummary {
  return {
    orderId: row.order_id,
    quotedCents: row.quoted_cents,
    invoicedCents: row.invoiced_cents,
    invoiceNumber: row.invoice_number,
    zohoInvoiceReady: row.zoho_invoice_ready ?? false,
    basisCents: row.basis_cents,
    paidCents: row.paid_cents,
    outstandingCents: row.outstanding_cents,
    invoiceMismatch: row.invoice_mismatch,
    inFlight: row.in_flight,
    invoicePresent: row.invoice_present,
    invoiceUnresolved: row.invoice_unresolved,
  };
}

function paymentOrderQuery(db: Kysely<LedgerDatabase>, orderIds: readonly string[]) {
  return db
    .selectFrom("order_payments")
    .select([
      "id",
      "order_id",
      "kind",
      "amount_cents",
      "source",
      "state",
      "claim_token",
      "reference",
      "submission_key",
      "zoho_payment_id",
      "zoho_payment_number",
      "note",
      "recorded_by",
      "created_at",
      "updated_at",
      "voided_at",
      "voided_by",
      "void_reason",
    ])
    .select(sql<string>`received_on::text`.as("received_on"))
    .where("order_id", "in", orderIds)
    .orderBy(
      sql`case
        when voided_at is null and state = 'linked' then 0
        when voided_at is null and state in ('pending', 'uncertain') then 1
        else 2
      end`,
      "asc",
    )
    .orderBy("created_at", "desc")
    .orderBy("id", "desc");
}

export async function loadOrderMoneyMany(
  executor: Connection,
  orderIds: readonly string[],
): Promise<Map<string, LoadedOrderMoney>> {
  const ids = [...new Set(orderIds)];
  const result = new Map<string, LoadedOrderMoney>();
  if (!ids.length) return result;

  const db = ledgerDb(executor);
  const [moneyRows, paymentRows] = await Promise.all([
    db.selectFrom("order_money").selectAll().where("order_id", "in", ids).execute() as Promise<RawOrderMoneyRow[]>,
    paymentOrderQuery(db, ids).execute(),
  ]);

  for (const row of moneyRows) {
    result.set(row.order_id, { ...moneySummary(row), payments: [] });
  }
  for (const payment of paymentRows) {
    result.get(payment.order_id)?.payments.push(payment);
  }
  return result;
}

export async function loadOrderMoney(
  executor: Connection,
  orderId: string,
): Promise<LoadedOrderMoney | null> {
  return (await loadOrderMoneyMany(executor, [orderId])).get(orderId) ?? null;
}

type DepositRowLike = Pick<OrderPaymentRow, "kind" | "state" | "voided_at">;

/** The order's non-void, non-released deposit row, if one exists. */
export function liveDepositRow<T extends DepositRowLike>(rows: readonly T[]): T | undefined {
  return rows.find((row) => row.kind === "deposit" && row.voided_at === null && row.state !== "released");
}

/** Whether the order has ever had a deposit row, including voided and released rows (C4). */
export function hasAnyDepositRow(rows: readonly DepositRowLike[]): boolean {
  return rows.some((row) => row.kind === "deposit");
}

/** C4: a positive deposit with no deposit row in any state, voided included. */
export function missingDepositRow(depositCents: number, rows: readonly DepositRowLike[]): boolean {
  return depositCents > 0 && !hasAnyDepositRow(rows);
}

/** The order's payment row currently being recorded or awaiting confirmation. */
export function inFlightRow<T extends DepositRowLike>(rows: readonly T[]): T | undefined {
  return rows.find((row) => row.voided_at === null && ["pending", "uncertain"].includes(row.state));
}

