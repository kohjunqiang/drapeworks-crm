import "server-only";

import { randomUUID } from "node:crypto";

import { sql, type Transaction } from "kysely";

import { db } from "@/lib/db/kysely";
import type { DB, FulfilmentStatus } from "@/lib/db/schema";
import { depositPaymentInFlight } from "@/lib/invoices/payment-guard";
import { statusIndex } from "@/lib/status-flow";
import { UserFacingError } from "@/lib/user-facing-error";
import {
  assertZohoCustomerPaymentsReady,
  createZohoCustomerPayment,
  findZohoPaymentsByReference,
  getZohoDepositPaymentConfig,
  getZohoInvoice,
  listZohoInvoicePayments,
  ZohoRequestRejectedError,
  type ZohoCustomerPayment,
} from "@/lib/zoho/books";
import { assertZohoConnectionWritable } from "@/lib/zoho/connection";

import { loadIsLegacyOrder } from "./legacy";
import {
  formatSgd,
  inFlightRow,
  loadOrderMoney,
  missingDepositRow,
} from "./money";

export const PAYMENT_IN_FLIGHT_ERROR =
  "Another payment is being recorded for this order. Refresh.";
export const LEGACY_ORDER_PAYMENT_ERROR =
  "Payments for this order are handled the old way. Use the tick box at completion.";
export const MISSING_DEPOSIT_ERROR =
  "This order has no deposit on record. Undo the void or ask for help.";
export const ZOHO_UNAVAILABLE_ERROR =
  "Zoho Books is unavailable. Nothing was recorded.";
export const UNCERTAIN_PAYMENT_ERROR =
  "We couldn't confirm that Zoho saved this payment. Press Check again — it won't create a second payment.";
export const RECHECK_NONE_ERROR =
  "Zoho Books doesn't show this payment. If it isn't there, void this entry and record the balance again.";

export const ORDER_PAYMENT_STAGE_ERROR = "This order is not ready for a balance payment.";
export const PAYMENT_NOT_FOUND_ERROR = "Payment not found.";
export const CLAIM_CHANGED_BEFORE_SEND_ERROR = "This payment changed before anything was sent to Zoho. Refresh.";
export const SUBMISSION_PAYLOAD_MISMATCH_ERROR =
  "These details differ from the receipt already submitted. Refresh and review the existing payment before recording another one.";
export const SUBMISSION_VOIDED_ERROR =
  "This receipt submission was voided. Start a new receipt only if recording it again is intentional.";
export const SUBMISSION_PENDING_ERROR =
  "This receipt is already being recorded. Refresh — no second payment will be created.";
export const SUBMISSION_CONFLICT_ERROR =
  "This receipt was already submitted. Refresh before recording it again.";
const RECHECK_TOO_SOON_ERROR = "This payment was just recorded. Wait two minutes before checking again.";
const RECHECK_UNAVAILABLE_ERROR = "Zoho Books is unavailable. Try Check again later.";
export const ZOHO_LEDGER_NOT_READY_ERROR = "An earlier Zoho invoice operation must be reconciled before recording a balance.";
const ZOHO_CUSTOMER_MISSING_ERROR = "The linked Zoho customer is missing. Reconcile the invoice before recording a balance.";

export type RecordBalancePaymentInput = {
  orderId: string;
  amountCents: number;
  receivedOn: string;
  note?: string;
  submissionKey: string;
};

export type RecordBalancePaymentResult =
  | { ok: true; orderId: string; paymentId: string; reference: string | null; source: "zoho" | "crm_recorded" }
  | {
      ok: false;
      error: string;
      orderId?: string;
      paymentId?: string;
      state?: "released" | "uncertain" | "pending";
      submissionConflict?: boolean;
    };

export type RecheckPaymentResult =
  | { ok: true; orderId: string; paymentId: string; zohoPaymentId: string }
  | { ok: false; error: string; orderId?: string; paymentId?: string };

export type OrderLockRow = {
  id: string;
  display_id: string;
  current_status: FulfilmentStatus;
  stage: string;
  deposit_cents: number;
  is_draft: boolean;
};

export type LedgerLockRow = {
  order_id: string;
  invoice_id: string | null;
  invoice_number: string | null;
  invoice_state: string;
  customer_id: string | null;
  legacy_unresolved: boolean;
  claim_token: string | null;
  claim_kind: string | null;
};

export type PaymentRow = {
  id: string;
  order_id: string;
  kind: string;
  amount_cents: number;
  state: string;
  claim_token: string | null;
  reference: string | null;
  received_on: string;
  note: string | null;
  submission_key: string | null;
  created_at: Date | string;
  updated_at: Date | string;
  voided_at: Date | string | null;
};

type SubmissionRow = {
  id: string;
  order_id: string;
  kind: string;
  amount_cents: number;
  received_on: string;
  source: string;
  state: string;
  reference: string | null;
  note: string | null;
  submission_key: string | null;
  voided_at: Date | string | null;
};

type Preparation =
  | {
      kind: "refusal";
      error: string;
      paymentId?: string;
      state?: "released" | "uncertain" | "pending";
      submissionConflict?: boolean;
    }
  | { kind: "replay"; paymentId: string; reference: string | null; source: "zoho" | "crm_recorded" }
  | { kind: "crm"; paymentId: string }
  | {
      kind: "zoho";
      paymentId: string;
      claimToken: string;
      reference: string;
      invoiceId: string;
      customerId: string;
      knownZohoPaymentIds: string[];
    };

type SubmissionDecision =
  | Extract<Preparation, { kind: "refusal" | "replay" }>
  | { kind: "released"; row: SubmissionRow };

type RecheckPreparation =
  | { kind: "refusal"; error: string; orderId?: string }
  | {
      kind: "ready";
      orderId: string;
      payment: PaymentRow;
      invoiceId: string;
      customerId: string;
    };

export function invoiceMismatchError(invoicedCents: number, quotedCents: number): string {
  return `The Zoho invoice is ${formatSgd(invoicedCents)} but the order price is ${formatSgd(quotedCents)}. Make them match before recording a balance.`;
}

export function overpayError(outstandingCents: number): string {
  return `That is more than the ${formatSgd(outstandingCents)} still owed. Record ${formatSgd(outstandingCents)} and handle the extra in Zoho Books.`;
}

function paymentRecordedNote(amountCents: number, reference: string | null): string {
  return `[PAYMENT] Balance ${formatSgd(amountCents)} recorded (${reference ?? "CRM"})`;
}

export function cents(amount: unknown): number {
  const value = Number(amount);
  return Number.isFinite(value) ? Math.round(value * 100) : Number.NaN;
}

export function orderPaymentStageReady(order: Pick<OrderLockRow, "current_status" | "stage" | "is_draft">): boolean {
  return !order.is_draft && order.stage === "order" && statusIndex(order.current_status) >= statusIndex("deposit_received");
}

export function paymentYoungerThanTwoMinutes(timestamp: Date | string): boolean {
  const time = timestamp instanceof Date ? timestamp.getTime() : new Date(timestamp).getTime();
  return !Number.isFinite(time) || Date.now() - time < 2 * 60 * 1000;
}

export function isInFlightUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: string; constraint?: string; message?: string };
  return candidate.code === "23505" && (
    candidate.constraint === "order_payments_one_in_flight"
    || candidate.message?.includes("order_payments_one_in_flight") === true
  );
}

function isSubmissionKeyUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: string; constraint?: string; message?: string };
  return candidate.code === "23505" && (
    candidate.constraint === "order_payments_submission_key_unique"
    || candidate.message?.includes("order_payments_submission_key_unique") === true
  );
}

export function ledgerInvoiceOperationUnresolved(
  ledger: Pick<LedgerLockRow, "invoice_id" | "invoice_state" | "legacy_unresolved" | "claim_token" | "claim_kind"> | null | undefined,
): boolean {
  if (!ledger) return false;
  if (ledger.legacy_unresolved) return true;
  if (ledger.invoice_id && ledger.invoice_state !== "linked") return true;
  if (!ledger.invoice_id && ledger.invoice_state !== "idle") return true;
  return Boolean(ledger.claim_token && ledger.claim_kind !== "payment");
}

function readablePreCreateError(error: unknown): string {
  if (error instanceof UserFacingError) return error.message;
  if (error instanceof Error && error.message.startsWith("Zoho Books is not connected.")) return error.message;
  return ZOHO_UNAVAILABLE_ERROR;
}

export async function lockOrder(trx: Transaction<DB>, orderId: string): Promise<OrderLockRow | undefined> {
  const result = await sql<OrderLockRow>`
    select id, display_id, current_status, stage, deposit_cents, is_draft
    from public.orders
    where id = ${orderId}::uuid
    for update
  `.execute(trx);
  return result.rows[0];
}

export async function loadLedgerRow(trx: Transaction<DB>, orderId: string): Promise<LedgerLockRow | undefined> {
  const result = await sql<LedgerLockRow>`
    select order_id, invoice_id, invoice_number, invoice_state, customer_id, legacy_unresolved, claim_token, claim_kind
    from public.order_invoice_ledger
    where order_id = ${orderId}::uuid
    for update
  `.execute(trx);
  return result.rows[0];
}

async function lockSubmissionRow(trx: Transaction<DB>, submissionKey: string): Promise<SubmissionRow | undefined> {
  const result = await sql<SubmissionRow>`
    select id, order_id, kind, amount_cents, received_on::text as received_on,
           source, state, reference, note, submission_key, voided_at
    from public.order_payments
    where submission_key = ${submissionKey}::uuid
    for update
  `.execute(trx);
  return result.rows[0];
}

function submissionPayloadMatches(row: SubmissionRow, input: RecordBalancePaymentInput): boolean {
  return row.order_id === input.orderId
    && row.kind === "balance"
    && row.amount_cents === input.amountCents
    && row.received_on === input.receivedOn
    && (row.note ?? null) === (input.note ?? null);
}

function submissionDecision(row: SubmissionRow, input: RecordBalancePaymentInput): SubmissionDecision {
  if (!submissionPayloadMatches(row, input)) {
    return {
      kind: "refusal",
      error: SUBMISSION_PAYLOAD_MISMATCH_ERROR,
      paymentId: row.id,
      submissionConflict: true,
    };
  }
  if (row.voided_at !== null) {
    return {
      kind: "refusal",
      error: SUBMISSION_VOIDED_ERROR,
      paymentId: row.id,
      submissionConflict: true,
    };
  }
  if (row.state === "linked" && (row.source === "zoho" || row.source === "crm_recorded")) {
    return { kind: "replay", paymentId: row.id, reference: row.reference, source: row.source };
  }
  if (row.state === "pending") {
    return { kind: "refusal", error: SUBMISSION_PENDING_ERROR, paymentId: row.id, state: "pending" };
  }
  if (row.state === "uncertain") {
    return { kind: "refusal", error: UNCERTAIN_PAYMENT_ERROR, paymentId: row.id, state: "uncertain" };
  }
  if (row.state === "released") return { kind: "released", row };
  return {
    kind: "refusal",
    error: SUBMISSION_CONFLICT_ERROR,
    paymentId: row.id,
    submissionConflict: true,
  };
}

export async function insertPaymentStatusNote(
  trx: Transaction<DB>,
  input: { orderId: string; status: FulfilmentStatus; actorId: string; note: string },
): Promise<void> {
  await sql`
    insert into public.order_status_events(order_id, status, note, created_by)
    values (${input.orderId}::uuid, ${input.status}::public.fulfilment_status, ${input.note}, ${input.actorId}::uuid)
  `.execute(trx);
}

async function insertCrmBalance(
  trx: Transaction<DB>,
  input: RecordBalancePaymentInput,
  actorId: string,
  status: FulfilmentStatus,
): Promise<string> {
  const inserted = await sql<{ id: string }>`
    insert into public.order_payments(
      order_id, kind, amount_cents, received_on, source, state, reference, note, recorded_by, submission_key
    ) values (
      ${input.orderId}::uuid, 'balance', ${input.amountCents}, ${input.receivedOn}::date,
      'crm_recorded', 'linked', null, ${input.note ?? null}, ${actorId}::uuid, ${input.submissionKey}::uuid
    )
    returning id
  `.execute(trx);
  const paymentId = inserted.rows[0]?.id;
  if (!paymentId) throw new Error("The CRM balance payment row was not inserted");
  await insertPaymentStatusNote(trx, {
    orderId: input.orderId,
    status,
    actorId,
    note: paymentRecordedNote(input.amountCents, null),
  });
  return paymentId;
}

async function insertZohoBalanceClaim(
  trx: Transaction<DB>,
  input: RecordBalancePaymentInput,
  actorId: string,
  displayId: string,
): Promise<{ paymentId: string; claimToken: string; reference: string }> {
  const count = await sql<{ count: number | string }>`
    select count(*)::integer as count
    from public.order_payments
    where order_id = ${input.orderId}::uuid
      and reference like '%-BAL-%'
  `.execute(trx);
  const next = Number(count.rows[0]?.count ?? 0) + 1;
  const reference = `CRM-${displayId}-BAL-${next}`;
  const claimToken = randomUUID();
  const inserted = await sql<{ id: string }>`
    insert into public.order_payments(
      order_id, kind, amount_cents, received_on, source, state, claim_token, reference, note, recorded_by, submission_key
    ) values (
      ${input.orderId}::uuid, 'balance', ${input.amountCents}, ${input.receivedOn}::date,
      'zoho', 'pending', ${claimToken}::uuid, ${reference}, ${input.note ?? null}, ${actorId}::uuid, ${input.submissionKey}::uuid
    )
    returning id
  `.execute(trx);
  const paymentId = inserted.rows[0]?.id;
  if (!paymentId) throw new Error("The Zoho balance payment claim was not inserted");
  return { paymentId, claimToken, reference };
}

async function reclaimReleasedSubmission(
  trx: Transaction<DB>,
  input: RecordBalancePaymentInput,
  row: SubmissionRow,
): Promise<{ paymentId: string; claimToken: string; reference: string }> {
  if (!row.reference) throw new UserFacingError(SUBMISSION_CONFLICT_ERROR);
  const claimToken = randomUUID();
  const updated = await sql<{ id: string }>`
    update public.order_payments
    set state = 'pending', claim_token = ${claimToken}::uuid, updated_at = now()
    where id = ${row.id}::uuid
      and submission_key = ${input.submissionKey}::uuid
      and order_id = ${input.orderId}::uuid
      and kind = 'balance'
      and amount_cents = ${input.amountCents}
      and received_on = ${input.receivedOn}::date
      and note is not distinct from ${input.note ?? null}
      and state = 'released'
      and voided_at is null
    returning id
  `.execute(trx);
  if (!updated.rows[0]) throw new UserFacingError(CLAIM_CHANGED_BEFORE_SEND_ERROR);
  return { paymentId: row.id, claimToken, reference: row.reference };
}

async function releaseClaim(paymentId: string, claimToken: string): Promise<void> {
  await sql`
    update public.order_payments
    set state = 'released', claim_token = null, updated_at = now()
    where id = ${paymentId}::uuid
      and claim_token = ${claimToken}::uuid
      and state = 'pending'
      and voided_at is null
  `.execute(db);
}

async function markClaimUncertain(paymentId: string, claimToken: string): Promise<void> {
  await sql`
    update public.order_payments
    set state = 'uncertain', updated_at = now()
    where id = ${paymentId}::uuid
      and claim_token = ${claimToken}::uuid
      and state = 'pending'
      and voided_at is null
  `.execute(db);
}

async function revalidateClaimForCreate(
  input: RecordBalancePaymentInput,
  paymentId: string,
  claimToken: string,
): Promise<boolean> {
  const updated = await sql<{ id: string }>`
    update public.order_payments
    set updated_at = now()
    where id = ${paymentId}::uuid
      and claim_token = ${claimToken}::uuid
      and submission_key = ${input.submissionKey}::uuid
      and order_id = ${input.orderId}::uuid
      and kind = 'balance'
      and amount_cents = ${input.amountCents}
      and received_on = ${input.receivedOn}::date
      and note is not distinct from ${input.note ?? null}
      and state = 'pending'
      and voided_at is null
    returning id
  `.execute(db);
  return Boolean(updated.rows[0]);
}

async function linkClaimedPayment(input: {
  orderId: string;
  paymentId: string;
  claimToken: string;
  zohoPaymentId: string;
  zohoPaymentNumber: string | null;
  amountCents: number;
  reference: string;
  actorId: string;
}): Promise<boolean> {
  return db.transaction().execute(async (trx) => {
    const order = await lockOrder(trx, input.orderId);
    if (!order) return false;
    const updated = await sql<{ id: string }>`
      update public.order_payments
      set state = 'linked',
          claim_token = null,
          zoho_payment_id = ${input.zohoPaymentId},
          zoho_payment_number = ${input.zohoPaymentNumber},
          updated_at = now()
      where id = ${input.paymentId}::uuid
        and claim_token = ${input.claimToken}::uuid
        and state in ('pending', 'uncertain')
        and voided_at is null
      returning id
    `.execute(trx);
    if (!updated.rows[0]) return false;
    await insertPaymentStatusNote(trx, {
      orderId: input.orderId,
      status: order.current_status,
      actorId: input.actorId,
      note: paymentRecordedNote(input.amountCents, input.reference),
    });
    return true;
  });
}

export function allocationFor(payment: ZohoCustomerPayment, invoiceId: string) {
  return payment.invoices?.find((invoice) => invoice.invoice_id === invoiceId);
}

export function paymentAmountMatches(payment: ZohoCustomerPayment, invoiceId: string, amountCents: number): boolean {
  const allocation = allocationFor(payment, invoiceId);
  return cents(payment.amount) === amountCents && cents(allocation?.amount_applied) === amountCents;
}

async function verifiedPaymentByReference(
  customerId: string,
  invoiceId: string,
  reference: string,
  amountCents: number,
): Promise<ZohoCustomerPayment | null> {
  const matches = await findZohoPaymentsByReference(customerId, invoiceId, reference);
  if (matches.length !== 1) return null;
  return paymentAmountMatches(matches[0], invoiceId, amountCents) ? matches[0] : null;
}

function unknownPaymentError(payment: ZohoCustomerPayment, invoiceId: string): string {
  const allocation = allocationFor(payment, invoiceId);
  const amountCents = cents(allocation?.amount_applied ?? payment.amount ?? 0);
  const number = payment.payment_number ?? payment.payment_id;
  return `Zoho Books already has a payment on this invoice (${number}, ${formatSgd(amountCents)}) that isn't recorded here. Use Check Zoho to add it.`;
}

async function prepareBalancePayment(
  input: RecordBalancePaymentInput,
  actorId: string,
): Promise<Preparation> {
  return db.transaction().execute(async (trx): Promise<Preparation> => {
    const order = await lockOrder(trx, input.orderId);
    if (!order) return { kind: "refusal", error: "Order not found." };

    const existingRow = await lockSubmissionRow(trx, input.submissionKey);
    const existing = existingRow ? submissionDecision(existingRow, input) : null;
    if (existing && existing.kind !== "released") return existing;

    if (await loadIsLegacyOrder(trx, input.orderId)) return { kind: "refusal", error: LEGACY_ORDER_PAYMENT_ERROR };
    if (!orderPaymentStageReady(order)) {
      return { kind: "refusal", error: ORDER_PAYMENT_STAGE_ERROR };
    }

    const money = await loadOrderMoney(trx, input.orderId);
    if (!money) return { kind: "refusal", error: "Order payment details are unavailable. Refresh." };
    if (missingDepositRow(order.deposit_cents, money.payments)) return { kind: "refusal", error: MISSING_DEPOSIT_ERROR };
    if (money.invoiceMismatch) {
      return { kind: "refusal", error: invoiceMismatchError(money.invoicedCents ?? 0, money.quotedCents) };
    }
    if (input.amountCents > money.outstandingCents) {
      return { kind: "refusal", error: overpayError(money.outstandingCents) };
    }
    if (inFlightRow(money.payments)) return { kind: "refusal", error: PAYMENT_IN_FLIGHT_ERROR };
    if (await depositPaymentInFlight(trx, input.orderId)) {
      return { kind: "refusal", error: PAYMENT_IN_FLIGHT_ERROR };
    }

    const ledger = await loadLedgerRow(trx, input.orderId);
    if (ledgerInvoiceOperationUnresolved(ledger)) {
      return { kind: "refusal", error: ZOHO_LEDGER_NOT_READY_ERROR };
    }
    const linkedLedgerInvoice = Boolean(ledger?.invoice_id && ledger.invoice_state === "linked");
    if (!linkedLedgerInvoice) {
      if (existing) return { kind: "refusal", error: ZOHO_LEDGER_NOT_READY_ERROR, paymentId: existing.row.id };
      const paymentId = await insertCrmBalance(trx, input, actorId, order.current_status);
      return { kind: "crm", paymentId };
    }
    if (!money.zohoInvoiceReady) return { kind: "refusal", error: ZOHO_LEDGER_NOT_READY_ERROR };
    if (!ledger?.customer_id || !ledger.invoice_id) return { kind: "refusal", error: ZOHO_CUSTOMER_MISSING_ERROR };

    await assertZohoConnectionWritable(trx);
    const claim = existing
      ? await reclaimReleasedSubmission(trx, input, existing.row)
      : await insertZohoBalanceClaim(trx, input, actorId, order.display_id);
    return {
      kind: "zoho",
      ...claim,
      invoiceId: ledger.invoice_id,
      customerId: ledger.customer_id,
      knownZohoPaymentIds: money.payments
        .map((payment) => payment.zoho_payment_id)
        .filter((id): id is string => Boolean(id)),
    };
  });
}

async function writeZohoBalancePayment(
  input: RecordBalancePaymentInput,
  actorId: string,
  claim: Extract<Preparation, { kind: "zoho" }>,
): Promise<RecordBalancePaymentResult> {
  let createAttempted = false;
  let created: ZohoCustomerPayment | null = null;
  try {
    await assertZohoCustomerPaymentsReady();
    const invoice = await getZohoInvoice(claim.invoiceId);
    if (invoice.customer_id && invoice.customer_id !== claim.customerId) {
      throw new UserFacingError("The linked Zoho invoice belongs to a different customer. Reconcile it in Zoho Books.");
    }
    const invoiceBalanceCents = cents(invoice.balance);
    if (!Number.isFinite(invoiceBalanceCents)) {
      throw new Error("Zoho Books returned an invoice without a balance");
    }

    const invoicePayments = await listZohoInvoicePayments(claim.customerId, claim.invoiceId);
    const unknown = invoicePayments.find((payment) => !claim.knownZohoPaymentIds.includes(payment.payment_id));
    if (unknown) throw new UserFacingError(unknownPaymentError(unknown, claim.invoiceId));
    if (invoiceBalanceCents < input.amountCents) {
      throw new UserFacingError(`The Zoho invoice only has ${formatSgd(invoiceBalanceCents)} outstanding. Check Zoho Books before recording this balance.`);
    }

    const paymentConfig = getZohoDepositPaymentConfig();
    if (!await revalidateClaimForCreate(input, claim.paymentId, claim.claimToken)) {
      return {
        ok: false,
        error: CLAIM_CHANGED_BEFORE_SEND_ERROR,
        orderId: input.orderId,
        paymentId: claim.paymentId,
        state: "released",
      };
    }
    createAttempted = true;
    created = await createZohoCustomerPayment({
      customerId: claim.customerId,
      invoiceId: claim.invoiceId,
      amountCents: input.amountCents,
      date: input.receivedOn,
      referenceNumber: claim.reference,
      description: `Balance received for ${claim.reference}`,
      ...paymentConfig,
    });
  } catch (error) {
    if (createAttempted && !(error instanceof ZohoRequestRejectedError)) {
      await markClaimUncertain(claim.paymentId, claim.claimToken);
      return {
        ok: false,
        error: UNCERTAIN_PAYMENT_ERROR,
        orderId: input.orderId,
        paymentId: claim.paymentId,
        state: "uncertain",
      };
    }
    await releaseClaim(claim.paymentId, claim.claimToken);
    return {
      ok: false,
      error: readablePreCreateError(error),
      orderId: input.orderId,
      paymentId: claim.paymentId,
      state: "released",
    };
  }

  let verified: ZohoCustomerPayment | null = null;
  try {
    verified = await verifiedPaymentByReference(claim.customerId, claim.invoiceId, claim.reference, input.amountCents);
    if (!verified) throw new Error("Created balance payment could not be verified by reference");
  } catch {
    await markClaimUncertain(claim.paymentId, claim.claimToken);
    return {
      ok: false,
      error: UNCERTAIN_PAYMENT_ERROR,
      orderId: input.orderId,
      paymentId: claim.paymentId,
      state: "uncertain",
    };
  }

  let linked = false;
  try {
    linked = await linkClaimedPayment({
      orderId: input.orderId,
      paymentId: claim.paymentId,
      claimToken: claim.claimToken,
      zohoPaymentId: verified.payment_id,
      zohoPaymentNumber: verified.payment_number ?? created.payment_number ?? null,
      amountCents: input.amountCents,
      reference: claim.reference,
      actorId,
    });
  } catch {
    linked = false;
  }
  if (!linked) {
    await markClaimUncertain(claim.paymentId, claim.claimToken);
    return {
      ok: false,
      error: UNCERTAIN_PAYMENT_ERROR,
      orderId: input.orderId,
      paymentId: claim.paymentId,
      state: "uncertain",
    };
  }
  return {
    ok: true,
    orderId: input.orderId,
    paymentId: claim.paymentId,
    reference: claim.reference,
    source: "zoho",
  };
}

export async function recordBalancePaymentCore(
  input: RecordBalancePaymentInput,
  actorId: string,
): Promise<RecordBalancePaymentResult> {
  let preparation: Preparation;
  try {
    preparation = await prepareBalancePayment(input, actorId);
  } catch (error) {
    if (isInFlightUniqueViolation(error)) {
      return { ok: false, error: PAYMENT_IN_FLIGHT_ERROR, orderId: input.orderId };
    }
    if (isSubmissionKeyUniqueViolation(error)) {
      return { ok: false, error: SUBMISSION_CONFLICT_ERROR, orderId: input.orderId, submissionConflict: true };
    }
    if (error instanceof UserFacingError) return { ok: false, error: error.message, orderId: input.orderId };
    if (error instanceof Error && error.message.startsWith("Zoho Books is not connected.")) {
      return { ok: false, error: error.message, orderId: input.orderId };
    }
    throw error;
  }

  if (preparation.kind === "refusal") {
    return {
      ok: false,
      error: preparation.error,
      orderId: input.orderId,
      paymentId: preparation.paymentId,
      state: preparation.state,
      submissionConflict: preparation.submissionConflict,
    };
  }
  if (preparation.kind === "replay") {
    return {
      ok: true,
      orderId: input.orderId,
      paymentId: preparation.paymentId,
      reference: preparation.reference,
      source: preparation.source,
    };
  }
  if (preparation.kind === "crm") {
    return {
      ok: true,
      orderId: input.orderId,
      paymentId: preparation.paymentId,
      reference: null,
      source: "crm_recorded",
    };
  }
  return writeZohoBalancePayment(input, actorId, preparation);
}

export async function lockPaymentRow(trx: Transaction<DB>, paymentId: string): Promise<PaymentRow | undefined> {
  const result = await sql<PaymentRow>`
    select id, order_id, kind, amount_cents, state, claim_token, reference, received_on::text as received_on,
           note, submission_key, created_at, updated_at, voided_at
    from public.order_payments
    where id = ${paymentId}::uuid
    for update
  `.execute(trx);
  return result.rows[0];
}

export async function lockOrderForPayment(
  trx: Transaction<DB>,
  paymentId: string,
): Promise<(PaymentRow & { locked_order_id: string }) | undefined> {
  const result = await sql<PaymentRow & { locked_order_id: string }>`
    select
      o.id as locked_order_id,
      p.id, p.order_id, p.kind, p.amount_cents, p.state, p.claim_token, p.reference,
      p.received_on::text as received_on, p.note, p.submission_key, p.created_at, p.updated_at, p.voided_at
    from public.order_payments p
    join public.orders o on o.id = p.order_id
    where p.id = ${paymentId}::uuid
    for update of o
  `.execute(trx);
  return result.rows[0];
}

async function prepareRecheck(paymentId: string): Promise<RecheckPreparation> {
  return db.transaction().execute(async (trx): Promise<RecheckPreparation> => {
    const initial = await lockOrderForPayment(trx, paymentId);
    if (!initial) return { kind: "refusal", error: PAYMENT_NOT_FOUND_ERROR };
    if (await loadIsLegacyOrder(trx, initial.order_id)) {
      return { kind: "refusal", error: LEGACY_ORDER_PAYMENT_ERROR, orderId: initial.order_id };
    }
    const payment = await lockPaymentRow(trx, paymentId);
    if (!payment) return { kind: "refusal", error: PAYMENT_NOT_FOUND_ERROR, orderId: initial.order_id };
    if (payment.voided_at !== null || !["pending", "uncertain"].includes(payment.state)) {
      return { kind: "refusal", error: "Only an unconfirmed payment can be checked again.", orderId: initial.order_id };
    }
    if (!payment.claim_token || !payment.reference) {
      return { kind: "refusal", error: "This payment cannot be checked in Zoho Books.", orderId: initial.order_id };
    }
    if (payment.state === "pending" && paymentYoungerThanTwoMinutes(payment.updated_at)) {
      return { kind: "refusal", error: RECHECK_TOO_SOON_ERROR, orderId: initial.order_id };
    }

    const ledger = await loadLedgerRow(trx, initial.order_id);
    if (!ledger?.invoice_id || ledger.invoice_state !== "linked" || !ledger.customer_id) {
      return { kind: "refusal", error: "This payment has no linked Zoho invoice to check.", orderId: initial.order_id };
    }
    return {
      kind: "ready",
      orderId: initial.order_id,
      payment,
      invoiceId: ledger.invoice_id,
      customerId: ledger.customer_id,
    };
  });
}

export async function recheckPaymentCore(
  paymentId: string,
  actorId: string,
): Promise<RecheckPaymentResult> {
  const preparation = await prepareRecheck(paymentId);
  if (preparation.kind === "refusal") {
    return { ok: false, error: preparation.error, orderId: preparation.orderId, paymentId };
  }

  let matches: ZohoCustomerPayment[];
  try {
    matches = await findZohoPaymentsByReference(
      preparation.customerId,
      preparation.invoiceId,
      preparation.payment.reference!,
    );
  } catch (error) {
    return {
      ok: false,
      error: error instanceof UserFacingError ? error.message : RECHECK_UNAVAILABLE_ERROR,
      orderId: preparation.orderId,
      paymentId,
    };
  }

  if (matches.length === 0) {
    return { ok: false, error: RECHECK_NONE_ERROR, orderId: preparation.orderId, paymentId };
  }
  if (matches.length !== 1) {
    return {
      ok: false,
      error: "Zoho Books shows more than one payment with this reference. Reconcile it in Zoho Books.",
      orderId: preparation.orderId,
      paymentId,
    };
  }
  const verified = matches[0];
  if (!paymentAmountMatches(verified, preparation.invoiceId, preparation.payment.amount_cents)) {
    return {
      ok: false,
      error: "Zoho Books has this payment, but its amount does not match. Reconcile it in Zoho Books.",
      orderId: preparation.orderId,
      paymentId,
    };
  }

  const linked = await linkClaimedPayment({
    orderId: preparation.orderId,
    paymentId,
    claimToken: preparation.payment.claim_token!,
    zohoPaymentId: verified.payment_id,
    zohoPaymentNumber: verified.payment_number ?? null,
    amountCents: preparation.payment.amount_cents,
    reference: preparation.payment.reference!,
    actorId,
  });
  if (!linked) {
    return {
      ok: false,
      error: "This payment changed while Zoho was checked. Refresh before checking again.",
      orderId: preparation.orderId,
      paymentId,
    };
  }
  return {
    ok: true,
    orderId: preparation.orderId,
    paymentId,
    zohoPaymentId: verified.payment_id,
  };
}
