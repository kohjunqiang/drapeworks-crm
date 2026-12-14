// Phase 18 repair step 6 (18C): copy each deposited order's deposit, and the
// old completion checkbox's balance, into public.order_payments. No Zoho calls.
// Wired into scripts/phase18-repair.ts; never imported by the app.
//
// Scope: orders with is_draft = false at deposit_received or later. Per order:
//   1. Zoho ledger payment linked, no deposit row, deposit > 0 → deposit/zoho.
//   2. No ledger payment, no deposit row, deposit > 0 → deposit/crm_recorded.
//   3. Deposit S$0 and no ledger payment → information line only.
//   4. Deposit above the order total → manual information line; no balance.
//   5. Completed with the old checkbox note, no legacy_checkbox/admin_settlement
//      row → balance/legacy_checkbox for basis − paid (when > 0).
//   6. Completed without the note, no such row, outstanding > 0 → decision row
//      (leave-outstanding by default, or settle → balance/admin_settlement).
// "Has a deposit row" and "has a legacy_checkbox/admin_settlement row" count
// rows in ANY state, voided included: a re-run never recreates something an
// admin voided. The pure classifier is unit-tested in
// src/lib/payments/phase18-repair-step6.test.ts.

import { createHash } from "node:crypto";

import { sql, type Transaction } from "kysely";

import type { DB } from "../src/lib/db/schema";
import { toSgDate, type SgDate } from "../src/lib/leads/sg-date";

type Trx = Transaction<DB>;

export const STEP6_STATUSES = [
  "deposit_received",
  "po_ready",
  "sent_to_vendor",
  "sent_logistic",
  "shipping_sg",
  "delivered_checked",
  "fulfilment",
  "installation_completed",
  "completed",
] as const;

export const CHECKBOX_NOTE = "Confirmed remaining balance received in full.";
export const ZOHO_DEPOSIT_NOTE = "Copied from the invoice ledger (Phase 18 repair step 6)";
export const CRM_DEPOSIT_NOTE = "Recorded in the CRM before Phase 18 (repair step 6)";
export const CHECKBOX_BALANCE_NOTE = "Ticked as received at completion (old checkbox)";
export const SETTLEMENT_NOTE = "Settled in repair step 6: no balance confirmation was recorded at completion";

export type Step6Choice = "leave-outstanding" | "settle";
export const STEP6_CHOICES: readonly Step6Choice[] = ["leave-outstanding", "settle"];

export type Step6Decided = { kind: "apply"; choice: Step6Choice } | { kind: "skip"; reason: string };
export type Step6Decide = (
  rowId: string,
  fingerprint: string,
  defaultChoice: Step6Choice,
  allowed: readonly Step6Choice[],
) => Step6Decided;

/** One existing order_payments row of the order, in any state. */
export type Step6ExistingPayment = {
  kind: string;
  source: string;
  state: string;
  amountCents: number;
  voided: boolean;
};

/** Everything the classifier needs about one in-scope order. */
export type Step6OrderFacts = {
  orderId: string;
  displayId: string;
  status: string;
  quotedCents: number;
  depositCents: number;
  /** Ledger invoice total, only when the ledger invoice is linked (order_money rule). */
  invoicedCents: number | null;
  ledgerPaymentId: string | null;
  ledgerPaymentNumber: string | null;
  /** null when the order has no ledger row. */
  ledgerPaymentState: string | null;
  ledgerUpdatedAt: Date | null;
  /** Earliest deposit_received event of the current deposit stint. */
  depositStintAt: Date | null;
  /** Latest deposit_received event. */
  depositLatestAt: Date | null;
  orderCreatedAt: Date;
  orderUpdatedAt: Date;
  /** First completed event of the current completed stint (load-completed-at.ts). */
  completedAt: Date | null;
  /** First line of that event's note. */
  completedNoteFirstLine: string | null;
  payments: Step6ExistingPayment[];
};

export type PlannedInsert = {
  orderId: string;
  displayId: string;
  kind: "deposit" | "balance";
  source: "zoho" | "crm_recorded" | "legacy_checkbox" | "admin_settlement";
  amountCents: number;
  receivedOn: SgDate;
  reference: string | null;
  zohoPaymentId: string | null;
  zohoPaymentNumber: string | null;
  note: string;
};

export type Step6Row = {
  rowId: string;
  orderId: string;
  displayId: string;
  recommendation: "leave-outstanding";
  fingerprint: string;
  description: string;
  outstandingCents: number;
  settle: PlannedInsert;
};

export type DepositDateSource = "stint" | "latest-event" | "ledger" | "order-created";

export type Step6OrderPlan = {
  displayId: string;
  inserts: PlannedInsert[];
  row: Step6Row | null;
  info: string[];
  zeroDeposit: boolean;
  depositAlreadyRecorded: boolean;
  checkboxAlreadyRecorded: boolean;
  depositDateSource: DepositDateSource | null;
};

export type Step6Context = {
  /** Every non-null order_payments.reference (any order, any state). */
  takenReferences: ReadonlySet<string>;
  /** Every non-null order_payments.zoho_payment_id (any order, any state). */
  takenZohoPaymentIds: ReadonlySet<string>;
};

// ---------------------------------------------------------------- formatting

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2026-12-03" → "3 Dec 2026". */
export function formatDayMonthYear(date: SgDate): string {
  const [year, month, day] = date.split("-").map(Number);
  return `${day} ${MONTHS[month - 1]} ${year}`;
}

/** Integer cents → "S$2,400" / "S$2,400.50" (no locale data needed). */
export function formatSgd(cents: number): string {
  const negative = cents < 0;
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = abs % 100;
  return `${negative ? "-" : ""}S$${whole}${fraction === 0 ? "" : `.${fraction.toString().padStart(2, "0")}`}`;
}

export function fingerprintOf(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 16);
}

export function describeStep6Row(input: { displayId: string; completedOn: SgDate | null; outstandingCents: number }): string {
  const completed = input.completedOn ? `completed ${formatDayMonthYear(input.completedOn)}` : "completed (date not on record)";
  return `${input.displayId} ${completed}, no balance confirmation, outstanding ${formatSgd(input.outstandingCents)} → leave outstanding (shows in the admin Outstanding list) / record settlement`;
}

// ---------------------------------------------------------------- pure rules

/**
 * Deposit date: start of the current deposit stint, else the latest
 * deposit_received event, else the ledger's last update, else (orders with no
 * status history at all) the order's creation date.
 */
export function resolveDepositDate(facts: Pick<Step6OrderFacts, "depositStintAt" | "depositLatestAt" | "ledgerUpdatedAt" | "orderCreatedAt">): { date: SgDate; source: DepositDateSource } {
  if (facts.depositStintAt) return { date: toSgDate(facts.depositStintAt), source: "stint" };
  if (facts.depositLatestAt) return { date: toSgDate(facts.depositLatestAt), source: "latest-event" };
  if (facts.ledgerUpdatedAt) return { date: toSgDate(facts.ledgerUpdatedAt), source: "ledger" };
  return { date: toSgDate(facts.orderCreatedAt), source: "order-created" };
}

function livePaidCents(payments: readonly Step6ExistingPayment[]): number {
  return payments
    .filter((payment) => !payment.voided && payment.state === "linked")
    .reduce((sum, payment) => sum + payment.amountCents, 0);
}

/** Classify one in-scope order into planned inserts, an optional decision row and information lines. */
export function classifyStep6Order(facts: Step6OrderFacts, context: Step6Context): Step6OrderPlan {
  const inserts: PlannedInsert[] = [];
  const info: string[] = [];
  const id = facts.displayId;

  const hasDepositRow = facts.payments.some((payment) => payment.kind === "deposit");
  const hasReconstructedBalance = facts.payments.some((payment) =>
    payment.source === "legacy_checkbox" || payment.source === "admin_settlement");
  const ledgerLinked = facts.ledgerPaymentId !== null && facts.ledgerPaymentState === "linked";
  const ledgerInFlight = facts.ledgerPaymentState === "pending" || facts.ledgerPaymentState === "uncertain";
  const noLedgerPayment = facts.ledgerPaymentId === null && !ledgerInFlight;
  const basisCents = facts.invoicedCents ?? facts.quotedCents;

  let depositDateSource: DepositDateSource | null = null;
  let plannedDepositCents = 0;
  let zeroDeposit = false;

  if (!hasDepositRow) {
    if (facts.depositCents > 0 && ledgerLinked) {
      const zohoId = facts.ledgerPaymentId as string;
      if (context.takenZohoPaymentIds.has(zohoId)) {
        info.push(`${id}: manual: its Zoho deposit payment ${facts.ledgerPaymentNumber ?? zohoId} is already recorded on another payment row; deposit not copied`);
      } else {
        const deposit = resolveDepositDate(facts);
        depositDateSource = deposit.source;
        const reference = `CRM-${facts.displayId}-DEPOSIT`;
        inserts.push({
          orderId: facts.orderId,
          displayId: id,
          kind: "deposit",
          source: "zoho",
          amountCents: facts.depositCents,
          receivedOn: deposit.date,
          reference: context.takenReferences.has(reference) ? null : reference,
          zohoPaymentId: zohoId,
          zohoPaymentNumber: facts.ledgerPaymentNumber,
          note: ZOHO_DEPOSIT_NOTE,
        });
        plannedDepositCents = facts.depositCents;
      }
    } else if (facts.depositCents > 0 && noLedgerPayment) {
      const deposit = resolveDepositDate(facts);
      depositDateSource = deposit.source;
      inserts.push({
        orderId: facts.orderId,
        displayId: id,
        kind: "deposit",
        source: "crm_recorded",
        amountCents: facts.depositCents,
        receivedOn: deposit.date,
        reference: null,
        zohoPaymentId: null,
        zohoPaymentNumber: null,
        note: CRM_DEPOSIT_NOTE,
      });
      plannedDepositCents = facts.depositCents;
    } else if (facts.depositCents > 0) {
      info.push(`${id}: manual: the Zoho deposit payment is not settled in the invoice ledger (${facts.ledgerPaymentState ?? "no state"}); deposit not copied`);
    } else if (noLedgerPayment) {
      zeroDeposit = true;
      info.push(`${id}: no deposit recorded (S$0), nothing to copy`);
    } else {
      info.push(`${id}: manual: the invoice ledger has a Zoho deposit payment ${facts.ledgerPaymentNumber ?? facts.ledgerPaymentId ?? ""} but the order's deposit is S$0; nothing copied`);
    }
  }

  const paidCents = livePaidCents(facts.payments) + plannedDepositCents;
  const outstandingCents = basisCents - paidCents;
  const isCompleted = facts.status === "completed";
  const checkbox = facts.completedNoteFirstLine === CHECKBOX_NOTE;
  const completedOn = facts.completedAt ? toSgDate(facts.completedAt) : null;

  let row: Step6Row | null = null;
  if (facts.depositCents > basisCents) {
    info.push(`${id}: manual: deposit above the order total (deposit ${formatSgd(facts.depositCents)}, total ${formatSgd(basisCents)}); no balance recorded`);
  } else if (isCompleted && !hasReconstructedBalance) {
    if (checkbox) {
      if (outstandingCents > 0) {
        inserts.push({
          orderId: facts.orderId,
          displayId: id,
          kind: "balance",
          source: "legacy_checkbox",
          amountCents: outstandingCents,
          receivedOn: completedOn as SgDate,
          reference: null,
          zohoPaymentId: null,
          zohoPaymentNumber: null,
          note: CHECKBOX_BALANCE_NOTE,
        });
      }
    } else if (outstandingCents > 0) {
      row = {
        rowId: `step6:${facts.orderId}`,
        orderId: facts.orderId,
        displayId: id,
        recommendation: "leave-outstanding",
        fingerprint: fingerprintOf({
          orderId: facts.orderId,
          status: facts.status,
          price: facts.quotedCents,
          depositCents: facts.depositCents,
          basis: basisCents,
          paid: paidCents,
        }),
        description: describeStep6Row({ displayId: id, completedOn, outstandingCents }),
        outstandingCents,
        settle: {
          orderId: facts.orderId,
          displayId: id,
          kind: "balance",
          source: "admin_settlement",
          amountCents: outstandingCents,
          receivedOn: completedOn ?? toSgDate(facts.orderUpdatedAt),
          reference: null,
          zohoPaymentId: null,
          zohoPaymentNumber: null,
          note: SETTLEMENT_NOTE,
        },
      };
    }
  }

  if (facts.status === "installation_completed" && outstandingCents > 0) {
    info.push(`${id}: installation completed, ${formatSgd(outstandingCents)} outstanding; the balance is recorded in the app before completion`);
  }

  return {
    displayId: id,
    inserts,
    row,
    info,
    zeroDeposit,
    depositAlreadyRecorded: hasDepositRow,
    checkboxAlreadyRecorded: isCompleted && checkbox && hasReconstructedBalance,
    depositDateSource,
  };
}

export type Step6Plan = {
  inserts: PlannedInsert[];
  rows: Step6Row[];
  info: string[];
  header: string[];
  changes: number;
};

const HEADER_ID_LIMIT = 20;

function idList(ids: readonly string[]): string {
  if (ids.length === 0) return "";
  const shown = ids.slice(0, HEADER_ID_LIMIT).join(", ");
  return ` (${shown}${ids.length > HEADER_ID_LIMIT ? `, and ${ids.length - HEADER_ID_LIMIT} more` : ""})`;
}

/** Combine per-order plans into the step plan and its plain-words report summary (PM-S7). */
export function summarizeStep6(plans: readonly Step6OrderPlan[]): Step6Plan {
  const inserts = plans.flatMap((plan) => plan.inserts);
  const rows = plans.flatMap((plan) => (plan.row ? [plan.row] : []));
  const info = plans.flatMap((plan) => plan.info);
  const zeroIds = plans.filter((plan) => plan.zeroDeposit).map((plan) => plan.displayId);
  const createdDateIds = plans.filter((plan) => plan.depositDateSource === "order-created").map((plan) => plan.displayId);
  const count = (source: PlannedInsert["source"]) => inserts.filter((insert) => insert.source === source).length;
  const changes = inserts.length;
  const header = [
    `Deposits copied from Zoho records: ${count("zoho")}`,
    `Deposits recorded in the CRM only: ${count("crm_recorded")} (orders whose deposit is S$0 are counted separately below, not here)`,
    `Orders with no deposit (S$0), nothing to copy: ${zeroIds.length}${idList(zeroIds)}`,
    `Completed orders with the balance ticked at completion (old checkbox): ${count("legacy_checkbox")}`,
    `Completed orders with no balance confirmation: ${rows.length}${idList(rows.map((row) => row.displayId))}`,
    `Already on record, left as is: ${plans.filter((plan) => plan.depositAlreadyRecorded).length} deposits, ${plans.filter((plan) => plan.checkboxAlreadyRecorded).length} checkbox balances`,
    ...(createdDateIds.length > 0
      ? [`Deposits dated by the order's creation date (no status history and no ledger entry): ${createdDateIds.length}${idList(createdDateIds)}`]
      : []),
    `Planned changes: ${changes}`,
    "Leaving an order outstanding writes nothing; it shows in the admin Outstanding list. Settle records the outstanding amount as an admin settlement in the CRM only.",
  ];
  return { inserts, rows, info, header, changes };
}

// ---------------------------------------------------------------- database

type FactsRow = {
  order_id: string;
  display_id: string;
  status: string;
  price_quoted_cents: number;
  deposit_cents: number;
  order_created_at: Date;
  order_updated_at: Date;
  invoiced_cents: number | null;
  payment_id: string | null;
  payment_number: string | null;
  payment_state: string | null;
  ledger_updated_at: Date | null;
  deposit_stint_at: Date | null;
  deposit_latest_at: Date | null;
  completed_at: Date | null;
  completed_note_first_line: string | null;
};

type PaymentRow = {
  order_id: string;
  kind: string;
  source: string;
  state: string;
  amount_cents: number;
  voided: boolean;
  reference: string | null;
  zoho_payment_id: string | null;
};

const SCOPE_STATUSES = sql.join(STEP6_STATUSES.map((status) => sql.lit(status)));

async function loadStep6Facts(trx: Trx): Promise<{ facts: Step6OrderFacts[]; context: Step6Context }> {
  const orders = await sql<FactsRow>`
    select
      o.id as order_id,
      o.display_id,
      o.current_status::text as status,
      o.price_quoted_cents,
      o.deposit_cents,
      o.created_at as order_created_at,
      o.updated_at as order_updated_at,
      case when l.invoice_id is not null and l.invoice_state = 'linked'
        then (l.document->>'totalCents')::integer end as invoiced_cents,
      l.payment_id,
      l.payment_number,
      l.payment_state,
      l.updated_at as ledger_updated_at,
      (
        select min(e.created_at)
          from public.order_status_events e
         where e.order_id = o.id
           and e.status = 'deposit_received'
           and e.created_at > coalesce((
             select max(prior.created_at)
               from public.order_status_events prior
              where prior.order_id = o.id
                and prior.status::text in ('order_recorded', 'quotation_sent')
           ), '-infinity'::timestamptz)
      ) as deposit_stint_at,
      (
        select max(e.created_at)
          from public.order_status_events e
         where e.order_id = o.id and e.status = 'deposit_received'
      ) as deposit_latest_at,
      boundary.created_at as completed_at,
      boundary.note_first_line as completed_note_first_line
    from public.orders o
    left join public.order_invoice_ledger l on l.order_id = o.id
    left join lateral (
      select e.created_at, split_part(coalesce(e.note, ''), chr(10), 1) as note_first_line
        from public.order_status_events e
       where o.current_status = 'completed'
         and e.order_id = o.id
         and e.status = 'completed'
         and e.created_at > coalesce((
           select max(prior.created_at)
             from public.order_status_events prior
            where prior.order_id = o.id
              and prior.status <> 'completed'
         ), '-infinity'::timestamptz)
       order by e.created_at, e.id
       limit 1
    ) boundary on true
    where o.is_draft = false
      and o.current_status::text in (${SCOPE_STATUSES})
    order by o.display_id
  `.execute(trx);

  const payments = await sql<PaymentRow>`
    select op.order_id, op.kind, op.source, op.state, op.amount_cents,
           (op.voided_at is not null) as voided, op.reference, op.zoho_payment_id
      from public.order_payments op
  `.execute(trx);

  const byOrder = new Map<string, Step6ExistingPayment[]>();
  const takenReferences = new Set<string>();
  const takenZohoPaymentIds = new Set<string>();
  for (const payment of payments.rows) {
    const list = byOrder.get(payment.order_id) ?? [];
    list.push({
      kind: payment.kind,
      source: payment.source,
      state: payment.state,
      amountCents: payment.amount_cents,
      voided: payment.voided,
    });
    byOrder.set(payment.order_id, list);
    if (payment.reference) takenReferences.add(payment.reference);
    if (payment.zoho_payment_id) takenZohoPaymentIds.add(payment.zoho_payment_id);
  }

  const facts = orders.rows.map((row): Step6OrderFacts => ({
    orderId: row.order_id,
    displayId: row.display_id,
    status: row.status,
    quotedCents: row.price_quoted_cents,
    depositCents: row.deposit_cents,
    invoicedCents: row.invoiced_cents,
    ledgerPaymentId: row.payment_id,
    ledgerPaymentNumber: row.payment_number,
    ledgerPaymentState: row.payment_state,
    ledgerUpdatedAt: row.ledger_updated_at,
    depositStintAt: row.deposit_stint_at,
    depositLatestAt: row.deposit_latest_at,
    orderCreatedAt: row.order_created_at,
    orderUpdatedAt: row.order_updated_at,
    completedAt: row.completed_at,
    completedNoteFirstLine: row.completed_note_first_line,
    payments: byOrder.get(row.order_id) ?? [],
  }));
  return { facts, context: { takenReferences, takenZohoPaymentIds } };
}

export async function planStep6(trx: Trx): Promise<Step6Plan> {
  const { facts, context } = await loadStep6Facts(trx);
  return summarizeStep6(facts.map((order) => classifyStep6Order(order, context)));
}

async function insertPayment(trx: Trx, actorId: string, insert: PlannedInsert): Promise<void> {
  await sql`
    insert into public.order_payments(
      order_id, kind, amount_cents, received_on, source, state,
      reference, zoho_payment_id, zoho_payment_number, note, recorded_by
    ) values (
      ${insert.orderId}::uuid, ${insert.kind}, ${insert.amountCents}, ${insert.receivedOn}::date, ${insert.source}, 'linked',
      ${insert.reference}, ${insert.zohoPaymentId}, ${insert.zohoPaymentNumber}, ${insert.note}, ${actorId}::uuid
    )
  `.execute(trx);
}

export type Step6Outcome = {
  counts: { zohoDeposits: number; crmDeposits: number; checkboxBalances: number; settlements: number; leftOutstanding: number };
  changes: number;
  applied: number;
  skipped: { rowId: string; reason: string }[];
};

/**
 * Re-plans under the caller's table locks, writes every rule insert, then the
 * decision rows the report settles. Decision rows whose cell is missing,
 * undecided or stale are skipped (nothing written for them).
 */
export async function runStep6(trx: Trx, actorId: string, decide: Step6Decide): Promise<Step6Outcome> {
  const plan = await planStep6(trx);
  const counts = { zohoDeposits: 0, crmDeposits: 0, checkboxBalances: 0, settlements: 0, leftOutstanding: 0 };
  const skipped: { rowId: string; reason: string }[] = [];
  let applied = 0;

  // Deposits first: the checkbox balance amounts already assume them.
  const ordered = [...plan.inserts].sort((a, b) => Number(a.kind !== "deposit") - Number(b.kind !== "deposit"));
  for (const insert of ordered) {
    await insertPayment(trx, actorId, insert);
    applied += 1;
    if (insert.source === "zoho") counts.zohoDeposits += 1;
    else if (insert.source === "crm_recorded") counts.crmDeposits += 1;
    else if (insert.source === "legacy_checkbox") counts.checkboxBalances += 1;
  }

  for (const row of plan.rows) {
    const decided = decide(row.rowId, row.fingerprint, row.recommendation, STEP6_CHOICES);
    if (decided.kind === "skip") {
      skipped.push({ rowId: row.rowId, reason: decided.reason });
      continue;
    }
    if (decided.choice === "settle") {
      await insertPayment(trx, actorId, row.settle);
      applied += 1;
      counts.settlements += 1;
    } else {
      counts.leftOutstanding += 1;
    }
  }

  return { counts, changes: applied, applied, skipped };
}

export type Step6PostChecks = {
  deposited_orders_missing_deposit_row: number;
  checkbox_completed_orders_outstanding: number;
  payments_in_flight: number;
};

/** 18C post-checks; all must be 0 after step 6 executes. */
export async function postChecks18C(trx: Trx): Promise<Step6PostChecks> {
  const result = await sql<Step6PostChecks>`
    select
      (
        select count(*)::int
          from public.orders o
         where o.is_draft = false
           and o.current_status::text in (${SCOPE_STATUSES})
           and o.deposit_cents > 0
           and not exists (
             select 1 from public.order_payments op
              where op.order_id = o.id and op.kind = 'deposit'
           )
      ) as deposited_orders_missing_deposit_row,
      (
        select count(*)::int
          from public.orders o
          join public.order_money m on m.order_id = o.id
         where o.is_draft = false
           and o.current_status = 'completed'
           and m.outstanding_cents > 0
           and (
             select split_part(coalesce(e.note, ''), chr(10), 1)
               from public.order_status_events e
              where e.order_id = o.id
                and e.status = 'completed'
                and e.created_at > coalesce((
                  select max(prior.created_at)
                    from public.order_status_events prior
                   where prior.order_id = o.id
                     and prior.status <> 'completed'
                ), '-infinity'::timestamptz)
              order by e.created_at, e.id
              limit 1
           ) = ${CHECKBOX_NOTE}
      ) as checkbox_completed_orders_outstanding,
      (
        select count(*)::int
          from public.order_payments op
         where op.state in ('pending', 'uncertain') and op.voided_at is null
      ) as payments_in_flight
  `.execute(trx);
  const row = result.rows[0];
  return {
    deposited_orders_missing_deposit_row: row.deposited_orders_missing_deposit_row,
    checkbox_completed_orders_outstanding: row.checkbox_completed_orders_outstanding,
    payments_in_flight: row.payments_in_flight,
  };
}
