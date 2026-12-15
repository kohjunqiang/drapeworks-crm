import "server-only";

import { sql, type Kysely, type Transaction } from "kysely";

import { db } from "@/lib/db/kysely";
import type { DB } from "@/lib/db/schema";
import { todayInSingapore } from "@/lib/leads/sg-date";
import { UserFacingError } from "@/lib/user-facing-error";
import {
  findZohoPaymentsByReference,
  getZohoCustomerPayment,
  listZohoInvoicePayments,
  type ZohoCustomerPayment,
} from "@/lib/zoho/books";

import {
  allocationFor,
  cents,
  insertPaymentStatusNote,
  invoiceMismatchError,
  isInFlightUniqueViolation,
  LEGACY_ORDER_PAYMENT_ERROR,
  loadLedgerRow,
  lockOrder,
  lockOrderForPayment,
  lockPaymentRow,
  orderPaymentStageReady,
  ORDER_PAYMENT_STAGE_ERROR,
  paymentAmountMatches,
  paymentYoungerThanTwoMinutes,
  PAYMENT_IN_FLIGHT_ERROR,
  ZOHO_LEDGER_NOT_READY_ERROR,
  PAYMENT_NOT_FOUND_ERROR,
  type LedgerLockRow,
  type OrderLockRow,
  type PaymentRow,
} from "./balance";
import { loadIsLegacyOrder } from "./legacy";
import { formatSgd, inFlightRow, loadOrderMoney, type OrderPaymentRow } from "./money";

export const NO_ZOHO_INVOICE_ERROR = "This order has no Zoho invoice.";
export const ONE_DEPOSIT_ERROR = "This order already has a deposit on record.";
export const VOID_LINKED_MESSAGE = "Voided in the CRM only. Reverse the payment in Zoho Books if it was recorded there.";
export const VOID_TOO_SOON_ERROR = "This payment is still being recorded. Wait a moment and try again.";
export const VOID_ZOHO_UNAVAILABLE_ERROR = "Zoho Books is unavailable, so this entry can't be voided safely. Try again later.";
export const LINKED_INSTEAD_MESSAGE = "Zoho Books has this payment, so it was linked instead of voided.";

const ZOHO_CHECK_UNAVAILABLE_ERROR = "Zoho Books is unavailable. Try again later.";
const ALREADY_KNOWN_ERROR = "This Zoho payment is already recorded in the CRM.";
const CLAIMED_REFERENCE_ERROR = "This Zoho payment belongs to a CRM payment claim. Use Check again instead.";
const NOT_ALLOCATED_ERROR = "This Zoho payment is not allocated to this order's invoice.";
const CUSTOMER_MISMATCH_ERROR = "This Zoho payment belongs to a different customer.";
const ZOHO_PAYMENT_DATE_MISSING_ERROR = "Zoho Books did not return a date for this payment.";
const ZOHO_PAYMENT_AMOUNT_MISSING_ERROR = "Zoho Books did not return the amount applied to this invoice.";
const NO_LINKED_INVOICE_TO_CHECK_ERROR = "This payment has no linked Zoho invoice to check.";
const MULTIPLE_REFERENCE_MATCHES_ERROR = "Zoho Books shows more than one payment with this reference. Reconcile it in Zoho Books.";
const PAYMENT_CHANGED_ERROR = "This payment changed while Zoho was checked. Refresh before trying again.";
const ZOHO_PAYMENT_UNVERIFIED_ERROR = "A Zoho payment could not be verified. Reconcile existing payments before continuing.";

function adoptOverpayError(outstandingCents: number): string {
  return `This Zoho payment is more than the ${formatSgd(outstandingCents)} still owed. Fix it in Zoho Books first.`;
}

const RESTORE_OVERPAY_ERROR = "Restoring this would take payments above the price. Void the other payment first.";

export type UnknownZohoPayment = {
  id: string;
  number: string | null;
  date: string | null;
  amountCents: number;
  mode: string | null;
  reference: string | null;
};

export type ListUnknownZohoPaymentsResult =
  | { ok: true; orderId: string; payments: UnknownZohoPayment[] }
  | { ok: false; error: string; orderId?: string };

export type AdoptZohoPaymentInput = {
  orderId: string;
  paymentId: string;
  kind: "balance" | "other" | "deposit";
};

export type AdoptZohoPaymentResult =
  | { ok: true; orderId: string; paymentId: string; zohoPaymentId: string; amountCents: number }
  | { ok: false; error: string; orderId?: string; paymentId?: string };

export type PaymentAdjustmentResult =
  | { ok: true; orderId: string; paymentId: string; message: string }
  | { ok: false; error: string; orderId?: string; paymentId?: string };

export type RecordSettlementResult =
  | { ok: true; orderId: string; paymentId: string; amountCents: number; message: string }
  | { ok: false; error: string; orderId?: string; paymentId?: string };

type PaymentStateRow = Pick<PaymentRow, "kind" | "state" | "voided_at"> & {
  source?: string | null;
  amount_cents?: number;
  reference?: string | null;
  zoho_payment_id?: string | null;
};

type LedgerInvoice = {
  invoice_id: string;
  invoice_number: string | null;
  customer_id: string;
};

type PaymentTransaction = Transaction<DB>;
type PaymentExecutor = Kysely<DB> | Transaction<DB>;

function isDepositUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: string; constraint?: string; message?: string };
  return candidate.code === "23505" && (
    candidate.constraint === "order_payments_one_deposit"
    || candidate.message?.includes("order_payments_one_deposit") === true
  );
}

function isZohoPaymentUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: string; constraint?: string; message?: string };
  return candidate.code === "23505" && (
    candidate.constraint === "order_payments_zoho_payment_id_key"
    || candidate.message?.includes("order_payments_zoho_payment_id") === true
  );
}

function uniqueViolationMessage(error: unknown): string | null {
  if (isInFlightUniqueViolation(error)) return PAYMENT_IN_FLIGHT_ERROR;
  if (isDepositUniqueViolation(error)) return ONE_DEPOSIT_ERROR;
  if (isZohoPaymentUniqueViolation(error)) return ALREADY_KNOWN_ERROR;
  return null;
}

function zohoErrorMessage(error: unknown, fallback: string): string {
  return error instanceof UserFacingError ? error.message : fallback;
}

function paymentNumber(payment: ZohoCustomerPayment): string {
  return payment.payment_number ?? payment.payment_id;
}

function isClaimedBalanceReference(reference: string | null | undefined): boolean {
  return typeof reference === "string" && /-BAL-\d+$/.test(reference);
}

function claimedBalanceReferences(rows: readonly Pick<OrderPaymentRow, "reference" | "voided_at">[]): Set<string> {
  return new Set(
    rows
      .filter((row) => row.voided_at === null)
      .map((row) => row.reference)
      .filter((reference): reference is string => isClaimedBalanceReference(reference)),
  );
}

function liveRow<T extends PaymentStateRow>(rows: readonly T[], predicate: (row: T) => boolean): T | undefined {
  return rows.find((row) => row.voided_at === null && row.state !== "released" && predicate(row));
}

async function voidPaymentRow(
  trx: PaymentTransaction,
  input: { paymentId: string; actorId: string; reason: string },
): Promise<boolean> {
  const updated = await sql<{ id: string }>`
    update public.order_payments
    set voided_at = now(), voided_by = ${input.actorId}::uuid, void_reason = ${input.reason}, updated_at = now()
    where id = ${input.paymentId}::uuid and voided_at is null
    returning id
  `.execute(trx);
  return Boolean(updated.rows[0]);
}

async function insertPaymentRow(
  trx: PaymentTransaction,
  input: {
    orderId: string;
    kind: "deposit" | "balance" | "other";
    amountCents: number;
    receivedOn: string;
    source: "zoho" | "admin_settlement";
    zohoPaymentId?: string | null;
    zohoPaymentNumber?: string | null;
    note?: string | null;
    actorId: string;
  },
): Promise<string> {
  const inserted = await sql<{ id: string }>`
    insert into public.order_payments(
      order_id, kind, amount_cents, received_on, source, state, reference,
      zoho_payment_id, zoho_payment_number, note, recorded_by
    ) values (
      ${input.orderId}::uuid, ${input.kind}, ${input.amountCents}, ${input.receivedOn}::date,
      ${input.source}, 'linked', null, ${input.zohoPaymentId ?? null}, ${input.zohoPaymentNumber ?? null},
      ${input.note ?? null}, ${input.actorId}::uuid
    )
    returning id
  `.execute(trx);
  const id = inserted.rows[0]?.id;
  if (!id) throw new Error("The payment row was not inserted");
  return id;
}

function ledgerInvoiceFromRow(ledger: LedgerLockRow | undefined | null): LedgerInvoice | null {
  if (!ledger?.invoice_id || ledger.invoice_state !== "linked" || !ledger.customer_id) return null;
  return {
    invoice_id: ledger.invoice_id,
    invoice_number: ledger.invoice_number,
    customer_id: ledger.customer_id,
  };
}

async function linkedLedgerInvoice(
  trx: PaymentTransaction,
  orderId: string,
): Promise<LedgerInvoice | null> {
  return ledgerInvoiceFromRow(await loadLedgerRow(trx, orderId));
}

async function readOrderRow(orderId: string): Promise<OrderLockRow | undefined> {
  const result = await sql<OrderLockRow>`
    select id, display_id, current_status, stage, deposit_cents, is_draft
    from public.orders
    where id = ${orderId}::uuid
  `.execute(db);
  return result.rows[0];
}

async function readLedgerRow(orderId: string): Promise<LedgerLockRow | undefined> {
  const result = await sql<LedgerLockRow>`
    select order_id, invoice_id, invoice_number, invoice_state, customer_id, legacy_unresolved, claim_token, claim_kind
    from public.order_invoice_ledger
    where order_id = ${orderId}::uuid
  `.execute(db);
  return result.rows[0];
}

async function readPaymentRow(paymentId: string): Promise<PaymentRow | undefined> {
  const result = await sql<PaymentRow>`
    select id, order_id, kind, amount_cents, state, claim_token, reference, received_on::text as received_on,
           note, submission_key, created_at, updated_at, voided_at
    from public.order_payments
    where id = ${paymentId}::uuid
  `.execute(db);
  return result.rows[0];
}

async function globallyKnownZohoPaymentIds(
  executor: PaymentExecutor,
  paymentIds: readonly string[],
): Promise<Set<string>> {
  if (!paymentIds.length) return new Set();
  const rows = await sql<{ zoho_payment_id: string }>`
    select zoho_payment_id
    from public.order_payments
    where zoho_payment_id = any(${[...paymentIds]}::text[])
  `.execute(executor);
  return new Set(rows.rows.map((row) => row.zoho_payment_id));
}

function allocationCents(payment: ZohoCustomerPayment, invoiceId: string): number {
  return cents(allocationFor(payment, invoiceId)?.amount_applied);
}

function validateZohoPaymentForInvoice(
  payment: ZohoCustomerPayment,
  ledger: LedgerInvoice,
  expectedPaymentId: string,
): { error: string } | { amountCents: number; receivedOn: string } {
  if (payment.payment_id !== expectedPaymentId || !Array.isArray(payment.invoices)) {
    return { error: ZOHO_PAYMENT_UNVERIFIED_ERROR };
  }
  if (!payment.customer_id || payment.customer_id !== ledger.customer_id) {
    return { error: CUSTOMER_MISMATCH_ERROR };
  }
  const allocation = allocationFor(payment, ledger.invoice_id);
  if (!allocation) return { error: NOT_ALLOCATED_ERROR };
  const amountCents = cents(allocation.amount_applied);
  if (!Number.isFinite(amountCents) || amountCents <= 0) {
    return { error: ZOHO_PAYMENT_AMOUNT_MISSING_ERROR };
  }
  if (!payment.date) return { error: ZOHO_PAYMENT_DATE_MISSING_ERROR };
  return { amountCents, receivedOn: payment.date };
}

function toUnknownZohoPayment(payment: ZohoCustomerPayment, invoiceId: string): UnknownZohoPayment {
  return {
    id: payment.payment_id,
    number: payment.payment_number ?? null,
    date: payment.date ?? null,
    amountCents: allocationCents(payment, invoiceId),
    mode: payment.payment_mode ?? null,
    reference: payment.reference_number ?? null,
  };
}

export async function listUnknownZohoPaymentsCore(
  orderId: string,
): Promise<ListUnknownZohoPaymentsResult> {
  const order = await readOrderRow(orderId);
  if (!order) return { ok: false, error: "Order not found.", orderId };
  if (await loadIsLegacyOrder(db, orderId)) return { ok: false, error: LEGACY_ORDER_PAYMENT_ERROR, orderId };
  if (!orderPaymentStageReady(order)) return { ok: false, error: ORDER_PAYMENT_STAGE_ERROR, orderId };

  const money = await loadOrderMoney(db, orderId);
  if (!money) return { ok: false, error: "Order payment details are unavailable. Refresh.", orderId };
  if (inFlightRow(money.payments) || money.inFlight) return { ok: false, error: PAYMENT_IN_FLIGHT_ERROR, orderId };

  const ledger = ledgerInvoiceFromRow(await readLedgerRow(orderId));
  if (!ledger) return { ok: false, error: NO_ZOHO_INVOICE_ERROR, orderId };

  let zohoPayments: ZohoCustomerPayment[];
  try {
    zohoPayments = await listZohoInvoicePayments(ledger.customer_id, ledger.invoice_id);
  } catch (error) {
    return { ok: false, error: zohoErrorMessage(error, ZOHO_CHECK_UNAVAILABLE_ERROR), orderId };
  }

  const knownIds = await globallyKnownZohoPaymentIds(db, zohoPayments.map((payment) => payment.payment_id));
  const claimedReferences = claimedBalanceReferences(money.payments);
  const payments = zohoPayments
    .filter((payment) => !knownIds.has(payment.payment_id))
    .filter((payment) => !payment.reference_number || !claimedReferences.has(payment.reference_number))
    .map((payment) => toUnknownZohoPayment(payment, ledger.invoice_id));
  return { ok: true, orderId, payments };
}

export async function adoptZohoPaymentCore(
  input: AdoptZohoPaymentInput,
  actorId: string,
): Promise<AdoptZohoPaymentResult> {
  try {
    const initialOrder = await readOrderRow(input.orderId);
    if (!initialOrder) return { ok: false, error: "Order not found.", orderId: input.orderId, paymentId: input.paymentId };
    if (await loadIsLegacyOrder(db, input.orderId)) {
      return { ok: false, error: LEGACY_ORDER_PAYMENT_ERROR, orderId: input.orderId, paymentId: input.paymentId };
    }
    if (!orderPaymentStageReady(initialOrder)) {
      return { ok: false, error: ORDER_PAYMENT_STAGE_ERROR, orderId: input.orderId, paymentId: input.paymentId };
    }

    const initialMoney = await loadOrderMoney(db, input.orderId);
    if (!initialMoney) return { ok: false, error: "Order payment details are unavailable. Refresh.", orderId: input.orderId, paymentId: input.paymentId };
    if (inFlightRow(initialMoney.payments) || initialMoney.inFlight) {
      return { ok: false, error: PAYMENT_IN_FLIGHT_ERROR, orderId: input.orderId, paymentId: input.paymentId };
    }

    const initialLedger = ledgerInvoiceFromRow(await readLedgerRow(input.orderId));
    if (!initialLedger) return { ok: false, error: NO_ZOHO_INVOICE_ERROR, orderId: input.orderId, paymentId: input.paymentId };

    let payment: ZohoCustomerPayment;
    try {
      payment = await getZohoCustomerPayment(input.paymentId);
    } catch (error) {
      return { ok: false, error: zohoErrorMessage(error, ZOHO_CHECK_UNAVAILABLE_ERROR), orderId: input.orderId, paymentId: input.paymentId };
    }
    const initialValidation = validateZohoPaymentForInvoice(payment, initialLedger, input.paymentId);
    if ("error" in initialValidation) {
      return { ok: false, error: initialValidation.error, orderId: input.orderId, paymentId: input.paymentId };
    }

    return await db.transaction().execute(async (trx): Promise<AdoptZohoPaymentResult> => {
      const order = await lockOrder(trx, input.orderId);
      if (!order) return { ok: false, error: "Order not found.", orderId: input.orderId, paymentId: input.paymentId };
      if (await loadIsLegacyOrder(trx, input.orderId)) {
        return { ok: false, error: LEGACY_ORDER_PAYMENT_ERROR, orderId: input.orderId, paymentId: input.paymentId };
      }
      if (!orderPaymentStageReady(order)) {
        return { ok: false, error: ORDER_PAYMENT_STAGE_ERROR, orderId: input.orderId, paymentId: input.paymentId };
      }

      const money = await loadOrderMoney(trx, input.orderId);
      if (!money) return { ok: false, error: "Order payment details are unavailable. Refresh.", orderId: input.orderId, paymentId: input.paymentId };
      if (inFlightRow(money.payments) || money.inFlight) {
        return { ok: false, error: PAYMENT_IN_FLIGHT_ERROR, orderId: input.orderId, paymentId: input.paymentId };
      }

      const ledger = await linkedLedgerInvoice(trx, input.orderId);
      if (!ledger) return { ok: false, error: NO_ZOHO_INVOICE_ERROR, orderId: input.orderId, paymentId: input.paymentId };
      const validated = validateZohoPaymentForInvoice(payment, ledger, input.paymentId);
      if ("error" in validated) {
        return { ok: false, error: validated.error, orderId: input.orderId, paymentId: input.paymentId };
      }
      const amountCents = validated.amountCents;

      const knownIds = await globallyKnownZohoPaymentIds(trx, [payment.payment_id]);
      if (knownIds.has(payment.payment_id)) {
        return { ok: false, error: ALREADY_KNOWN_ERROR, orderId: input.orderId, paymentId: input.paymentId };
      }
      const claimedReferences = claimedBalanceReferences(money.payments);
      if (payment.reference_number && claimedReferences.has(payment.reference_number)) {
        return { ok: false, error: CLAIMED_REFERENCE_ERROR, orderId: input.orderId, paymentId: input.paymentId };
      }

      let superseded: OrderPaymentRow | undefined;
      if (input.kind === "deposit") {
        if (order.deposit_cents <= 0) {
          return { ok: false, error: "This order has no deposit to adopt.", orderId: input.orderId, paymentId: input.paymentId };
        }
        if (liveRow(money.payments, (row) => row.kind === "deposit" && row.source === "zoho")) {
          return { ok: false, error: ONE_DEPOSIT_ERROR, orderId: input.orderId, paymentId: input.paymentId };
        }
        superseded = liveRow(money.payments, (row) => row.kind === "deposit" && row.source === "crm_recorded");
      } else if (input.kind === "balance") {
        superseded = liveRow(money.payments, (row) => row.kind === "balance" && row.source === "legacy_checkbox");
      }

      if ((input.kind === "balance" || input.kind === "other") && amountCents > money.outstandingCents + (superseded?.amount_cents ?? 0)) {
        return { ok: false, error: adoptOverpayError(money.outstandingCents + (superseded?.amount_cents ?? 0)), orderId: input.orderId, paymentId: input.paymentId };
      }

      const number = paymentNumber(payment);
      if (superseded) {
        const reason = `Superseded by adopted Zoho payment ${number}`;
        if (!await voidPaymentRow(trx, { paymentId: superseded.id, actorId, reason })) {
          return { ok: false, error: PAYMENT_CHANGED_ERROR, orderId: input.orderId, paymentId: input.paymentId };
        }
      }

      const insertedId = await insertPaymentRow(trx, {
        orderId: input.orderId,
        kind: input.kind,
        amountCents,
        receivedOn: validated.receivedOn,
        source: "zoho",
        zohoPaymentId: payment.payment_id,
        zohoPaymentNumber: payment.payment_number ?? null,
        actorId,
      });
      const kindLabel = input.kind === "balance" ? "balance" : input.kind === "deposit" ? "deposit" : "other payment";
      await insertPaymentStatusNote(trx, {
        orderId: input.orderId,
        status: order.current_status,
        actorId,
        note: `[PAYMENT] Zoho payment ${number} adopted as ${kindLabel} (${formatSgd(amountCents)})`,
      });
      return { ok: true, orderId: input.orderId, paymentId: insertedId, zohoPaymentId: payment.payment_id, amountCents };
    });
  } catch (error) {
    const uniqueMessage = uniqueViolationMessage(error);
    if (uniqueMessage) return { ok: false, error: uniqueMessage, orderId: input.orderId, paymentId: input.paymentId };
    throw error;
  }
}

function paymentDescription(payment: PaymentRow): string {
  if (payment.reference) return payment.reference;
  if (payment.kind === "deposit") return "Deposit";
  if (payment.kind === "other") return "Other payment";
  return "Balance";
}

async function insertVoidNote(
  trx: PaymentTransaction,
  input: { orderId: string; actorId: string; payment: PaymentRow; reason: string },
): Promise<void> {
  const order = await lockOrder(trx, input.orderId);
  if (!order) return;
  await insertPaymentStatusNote(trx, {
    orderId: input.orderId,
    status: order.current_status,
    actorId: input.actorId,
    note: `[PAYMENT] ${paymentDescription(input.payment)} ${formatSgd(input.payment.amount_cents)} voided — ${input.reason}`,
  });
}

type VoidPreparation =
  | { kind: "refusal"; error: string; orderId?: string }
  | {
      kind: "ready";
      orderId: string;
      payment: PaymentRow;
      ledger: LedgerInvoice | null;
      matches: ZohoCustomerPayment[] | null;
    };

function voidStateError(payment: PaymentRow): string | null {
  if (payment.voided_at !== null) return "This payment has already been voided.";
  if (payment.state === "released") return "A payment that was not sent to Zoho cannot be voided.";
  if (payment.state === "linked") return null;
  if (!["pending", "uncertain"].includes(payment.state)) return "This payment cannot be voided.";
  if (payment.state === "pending" && paymentYoungerThanTwoMinutes(payment.updated_at)) return VOID_TOO_SOON_ERROR;
  if (!payment.claim_token || !payment.reference) return "This payment cannot be checked in Zoho Books.";
  return null;
}

async function prepareVoidPayment(paymentId: string): Promise<VoidPreparation> {
  const payment = await readPaymentRow(paymentId);
  if (!payment) return { kind: "refusal", error: PAYMENT_NOT_FOUND_ERROR };
  if (await loadIsLegacyOrder(db, payment.order_id)) {
    return { kind: "refusal", error: LEGACY_ORDER_PAYMENT_ERROR, orderId: payment.order_id };
  }
  const stateError = voidStateError(payment);
  if (stateError) return { kind: "refusal", error: stateError, orderId: payment.order_id };
  if (payment.state === "linked") {
    return { kind: "ready", orderId: payment.order_id, payment, ledger: null, matches: null };
  }

  const ledger = ledgerInvoiceFromRow(await readLedgerRow(payment.order_id));
  if (!ledger) return { kind: "refusal", error: NO_LINKED_INVOICE_TO_CHECK_ERROR, orderId: payment.order_id };
  let matches: ZohoCustomerPayment[];
  try {
    matches = await findZohoPaymentsByReference(ledger.customer_id, ledger.invoice_id, payment.reference!);
  } catch (error) {
    return { kind: "refusal", error: zohoErrorMessage(error, VOID_ZOHO_UNAVAILABLE_ERROR), orderId: payment.order_id };
  }
  return { kind: "ready", orderId: payment.order_id, payment, ledger, matches };
}

export async function voidPaymentCore(
  input: { paymentId: string; reason: string },
  actorId: string,
): Promise<PaymentAdjustmentResult> {
  const preparation = await prepareVoidPayment(input.paymentId);
  if (preparation.kind === "refusal") {
    return { ok: false, error: preparation.error, orderId: preparation.orderId, paymentId: input.paymentId };
  }

  try {
    return await db.transaction().execute(async (trx): Promise<PaymentAdjustmentResult> => {
      const initial = await lockOrderForPayment(trx, input.paymentId);
      if (!initial) return { ok: false, error: PAYMENT_NOT_FOUND_ERROR, paymentId: input.paymentId };
      if (initial.order_id !== preparation.orderId) {
        return { ok: false, error: PAYMENT_CHANGED_ERROR, orderId: initial.order_id, paymentId: input.paymentId };
      }
      if (await loadIsLegacyOrder(trx, initial.order_id)) {
        return { ok: false, error: LEGACY_ORDER_PAYMENT_ERROR, orderId: initial.order_id, paymentId: input.paymentId };
      }
      const payment = await lockPaymentRow(trx, input.paymentId);
      if (!payment) return { ok: false, error: PAYMENT_NOT_FOUND_ERROR, orderId: initial.order_id, paymentId: input.paymentId };
      const stateError = voidStateError(payment);
      if (stateError) {
        return { ok: false, error: stateError, orderId: initial.order_id, paymentId: input.paymentId };
      }

      if (payment.state === "linked") {
        if (preparation.matches !== null) {
          return { ok: false, error: PAYMENT_CHANGED_ERROR, orderId: initial.order_id, paymentId: input.paymentId };
        }
        if (!await voidPaymentRow(trx, { paymentId: input.paymentId, actorId, reason: input.reason })) {
          return { ok: false, error: PAYMENT_CHANGED_ERROR, orderId: initial.order_id, paymentId: input.paymentId };
        }
        await insertVoidNote(trx, { orderId: initial.order_id, actorId, payment, reason: input.reason });
        return { ok: true, orderId: initial.order_id, paymentId: input.paymentId, message: VOID_LINKED_MESSAGE };
      }

      if (!preparation.matches || !preparation.ledger || payment.claim_token !== preparation.payment.claim_token || payment.reference !== preparation.payment.reference) {
        return { ok: false, error: PAYMENT_CHANGED_ERROR, orderId: initial.order_id, paymentId: input.paymentId };
      }
      const ledger = await linkedLedgerInvoice(trx, initial.order_id);
      if (!ledger) return { ok: false, error: NO_LINKED_INVOICE_TO_CHECK_ERROR, orderId: initial.order_id, paymentId: input.paymentId };
      if (ledger.invoice_id !== preparation.ledger.invoice_id || ledger.customer_id !== preparation.ledger.customer_id) {
        return { ok: false, error: PAYMENT_CHANGED_ERROR, orderId: initial.order_id, paymentId: input.paymentId };
      }

      const matches = preparation.matches;
      if (matches.length > 1) {
        return { ok: false, error: MULTIPLE_REFERENCE_MATCHES_ERROR, orderId: initial.order_id, paymentId: input.paymentId };
      }
      if (matches.length === 1 && !paymentAmountMatches(matches[0], ledger.invoice_id, payment.amount_cents)) {
        return {
          ok: false,
          error: "Zoho Books has this payment, but its amount does not match. Reconcile it in Zoho Books.",
          orderId: initial.order_id,
          paymentId: input.paymentId,
        };
      }
      const verified = matches.length === 1 ? matches[0] : null;

      if (verified) {
        const updated = await sql<{ id: string }>`
          update public.order_payments
          set state = 'linked', claim_token = null, zoho_payment_id = ${verified.payment_id},
              zoho_payment_number = ${verified.payment_number ?? null}, updated_at = now()
          where id = ${input.paymentId}::uuid
            and claim_token = ${payment.claim_token}::uuid
            and voided_at is null
            and state in ('pending', 'uncertain')
          returning id
        `.execute(trx);
        if (!updated.rows[0]) {
          return { ok: false, error: PAYMENT_CHANGED_ERROR, orderId: initial.order_id, paymentId: input.paymentId };
        }
        const order = await lockOrder(trx, initial.order_id);
        if (order) {
          await insertPaymentStatusNote(trx, {
            orderId: initial.order_id,
            status: order.current_status,
            actorId,
            note: `[PAYMENT] ${payment.reference} ${formatSgd(payment.amount_cents)} linked to Zoho payment ${paymentNumber(verified)} instead of voided`,
          });
        }
        return { ok: true, orderId: initial.order_id, paymentId: input.paymentId, message: LINKED_INSTEAD_MESSAGE };
      }

      if (!await voidPaymentRow(trx, { paymentId: input.paymentId, actorId, reason: input.reason })) {
        return { ok: false, error: PAYMENT_CHANGED_ERROR, orderId: initial.order_id, paymentId: input.paymentId };
      }
      await insertVoidNote(trx, { orderId: initial.order_id, actorId, payment, reason: input.reason });
      return { ok: true, orderId: initial.order_id, paymentId: input.paymentId, message: VOID_LINKED_MESSAGE };
    });
  } catch (error) {
    const uniqueMessage = uniqueViolationMessage(error);
    if (uniqueMessage) return { ok: false, error: uniqueMessage, paymentId: input.paymentId };
    throw error;
  }
}

export async function recordSettlementCore(
  input: { orderId: string; reason: string },
  actorId: string,
): Promise<RecordSettlementResult> {
  try {
    return await db.transaction().execute(async (trx): Promise<RecordSettlementResult> => {
      const order = await lockOrder(trx, input.orderId);
      if (!order) return { ok: false, error: "Order not found.", orderId: input.orderId };
      if (await loadIsLegacyOrder(trx, input.orderId)) return { ok: false, error: LEGACY_ORDER_PAYMENT_ERROR, orderId: input.orderId };
      if (!["installation_completed", "completed"].includes(order.current_status)) {
        return { ok: false, error: "A settlement can only be recorded after installation is completed.", orderId: input.orderId };
      }

      const money = await loadOrderMoney(trx, input.orderId);
      if (!money) return { ok: false, error: "Order payment details are unavailable. Refresh.", orderId: input.orderId };
      if (money.invoiceUnresolved) {
        return { ok: false, error: ZOHO_LEDGER_NOT_READY_ERROR, orderId: input.orderId };
      }
      if (money.invoiceMismatch) {
        return { ok: false, error: invoiceMismatchError(money.invoicedCents ?? 0, money.quotedCents), orderId: input.orderId };
      }
      if (inFlightRow(money.payments) || money.inFlight) return { ok: false, error: PAYMENT_IN_FLIGHT_ERROR, orderId: input.orderId };
      if (money.outstandingCents <= 0) {
        return { ok: false, error: "This order has no outstanding balance to settle.", orderId: input.orderId };
      }

      const paymentId = await insertPaymentRow(trx, {
        orderId: input.orderId,
        kind: "balance",
        amountCents: money.outstandingCents,
        receivedOn: todayInSingapore(),
        source: "admin_settlement",
        note: input.reason,
        actorId,
      });
      await insertPaymentStatusNote(trx, {
        orderId: input.orderId,
        status: order.current_status,
        actorId,
        note: `[PAYMENT] Balance ${formatSgd(money.outstandingCents)} settled by admin: ${input.reason}`,
      });
      return {
        ok: true,
        orderId: input.orderId,
        paymentId,
        amountCents: money.outstandingCents,
        message: "Settlement recorded in the CRM only.",
      };
    });
  } catch (error) {
    const uniqueMessage = uniqueViolationMessage(error);
    if (uniqueMessage) return { ok: false, error: uniqueMessage, orderId: input.orderId };
    throw error;
  }
}

export async function restoreVoidedPaymentCore(
  input: { paymentId: string; reason: string },
  actorId: string,
): Promise<PaymentAdjustmentResult> {
  try {
    return await db.transaction().execute(async (trx): Promise<PaymentAdjustmentResult> => {
      const initial = await lockOrderForPayment(trx, input.paymentId);
      if (!initial) return { ok: false, error: PAYMENT_NOT_FOUND_ERROR, paymentId: input.paymentId };
      if (await loadIsLegacyOrder(trx, initial.order_id)) {
        return { ok: false, error: LEGACY_ORDER_PAYMENT_ERROR, orderId: initial.order_id, paymentId: input.paymentId };
      }
      const order = await lockOrder(trx, initial.order_id);
      if (!order) return { ok: false, error: "Order not found.", orderId: initial.order_id, paymentId: input.paymentId };
      if (!orderPaymentStageReady(order)) {
        return { ok: false, error: ORDER_PAYMENT_STAGE_ERROR, orderId: initial.order_id, paymentId: input.paymentId };
      }
      const payment = await lockPaymentRow(trx, input.paymentId);
      if (!payment) return { ok: false, error: PAYMENT_NOT_FOUND_ERROR, orderId: initial.order_id, paymentId: input.paymentId };
      if (payment.voided_at === null) {
        return { ok: false, error: "Only a voided payment can be restored.", orderId: initial.order_id, paymentId: input.paymentId };
      }
      if (payment.state !== "linked") {
        return { ok: false, error: "Only a payment that was linked before it was voided can be restored.", orderId: initial.order_id, paymentId: input.paymentId };
      }

      const money = await loadOrderMoney(trx, initial.order_id);
      if (!money) return { ok: false, error: "Order payment details are unavailable. Refresh.", orderId: initial.order_id, paymentId: input.paymentId };
      if (inFlightRow(money.payments) || money.inFlight) {
        return { ok: false, error: PAYMENT_IN_FLIGHT_ERROR, orderId: initial.order_id, paymentId: input.paymentId };
      }
      if (payment.kind === "deposit" && liveRow(money.payments, (row) => row.kind === "deposit")) {
        return { ok: false, error: ONE_DEPOSIT_ERROR, orderId: initial.order_id, paymentId: input.paymentId };
      }
      if ((payment.kind === "balance" || payment.kind === "other") && payment.amount_cents > money.outstandingCents) {
        return { ok: false, error: RESTORE_OVERPAY_ERROR, orderId: initial.order_id, paymentId: input.paymentId };
      }

      const restored = await sql<{ id: string }>`
        update public.order_payments
        set voided_at = null, voided_by = null, void_reason = null, updated_at = now()
        where id = ${input.paymentId}::uuid and voided_at is not null and state = 'linked'
        returning id
      `.execute(trx);
      if (!restored.rows[0]) {
        return { ok: false, error: PAYMENT_CHANGED_ERROR, orderId: initial.order_id, paymentId: input.paymentId };
      }
      await insertPaymentStatusNote(trx, {
        orderId: initial.order_id,
        status: order.current_status,
        actorId,
        note: `[PAYMENT] ${paymentDescription(payment)} ${formatSgd(payment.amount_cents)} restored — ${input.reason}`,
      });
      return { ok: true, orderId: initial.order_id, paymentId: input.paymentId, message: "Payment restored." };
    });
  } catch (error) {
    const uniqueMessage = uniqueViolationMessage(error);
    if (uniqueMessage) return { ok: false, error: uniqueMessage, paymentId: input.paymentId };
    throw error;
  }
}
