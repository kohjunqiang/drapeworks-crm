// Phase 18C rollback-only migration rehearsal. Operator tool, never imported by the app.
//
//   node --import tsx scripts/verify-phase18c-migrations.ts --db-url postgresql://127.0.0.1:55439/drapeworks_priority_local
//   node --import tsx scripts/verify-phase18c-migrations.ts --production
//
// The target comes ONLY from --db-url <url> or --production (DATABASE_URL).
// There is no positional or fallback form: a mistaken invocation must never
// silently use production.
import "dotenv/config";

import { Kysely, PostgresDialect, sql } from "kysely";
import { Pool } from "pg";

import {
  down as orderPaymentsDown,
  up as orderPaymentsUp,
} from "../data/migrations/20261214120000_order_payments";
import {
  down as orderPaymentsEnforceDown,
  up as orderPaymentsEnforceUp,
} from "../data/migrations/20261215100000_order_payments_enforce";

const USAGE = `Usage:
  node --import tsx scripts/verify-phase18c-migrations.ts --db-url <url>
  node --import tsx scripts/verify-phase18c-migrations.ts --production`;

interface MoneyRow {
  basis_cents: number;
  in_flight: boolean;
  invoice_mismatch: boolean;
  invoice_number: string | null;
  invoiced_cents: number | null;
  order_id: string;
  outstanding_cents: number;
  paid_cents: number;
  quoted_cents: number;
  zoho_invoice_ready: boolean;
}

interface OrderRow {
  deposit_cents: number;
  id: string;
  price_quoted_cents: number;
}

let currentGate = "setup";

function parseArgs(argv: string[]): string {
  const isDbUrlForm = argv.length === 2 && argv[0] === "--db-url" && argv[1] !== "" && !argv[1].startsWith("--");
  const isProductionForm = argv.length === 1 && argv[0] === "--production" && Boolean(process.env.DATABASE_URL);
  if (!isDbUrlForm && !isProductionForm) {
    console.error(USAGE);
    process.exit(2);
  }

  const dbUrl = isDbUrlForm ? argv[1] : process.env.DATABASE_URL;
  if (!dbUrl) {
    console.error(USAGE);
    process.exit(2);
  }

  try {
    new URL(dbUrl);
    return dbUrl;
  } catch {
    console.error(USAGE);
    process.exit(2);
  }
}

function requireCondition(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

async function expectSqlViolation(
  db: Kysely<unknown>,
  savepoint: string,
  run: () => Promise<void>,
  expectedMessage: string,
  expectedCode?: string,
): Promise<void> {
  await sql.raw(`savepoint ${savepoint}`).execute(db);
  let error: unknown;
  try {
    await run();
  } catch (caught) {
    error = caught;
  }

  await sql.raw(`rollback to savepoint ${savepoint}`).execute(db);
  if (!error) throw new Error(`expected violation containing: ${expectedMessage}`);

  const message = error instanceof Error ? error.message : String(error);
  if (!message.includes(expectedMessage)) {
    throw new Error(`expected violation containing ${JSON.stringify(expectedMessage)}, got ${JSON.stringify(message)}`);
  }
  if (expectedCode) {
    const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
    if (code !== expectedCode) {
      throw new Error(`expected SQLSTATE ${expectedCode}, got ${String(code)} (${JSON.stringify(message)})`);
    }
  }
}

const FLOW = [
  "order_recorded",
  "quotation_sent",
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
type Status = (typeof FLOW)[number];

const CHECKBOX_NOTE = "Confirmed remaining balance received in full.";
const fixtureUuid = (n: number) => `18c80000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const FIXTURE_CUSTOMER_ID = fixtureUuid(1);

function plusMinutes(iso: string, minutes: number): string {
  return new Date(Date.parse(iso) + minutes * 60_000).toISOString();
}

async function insertStatusEvent(
  db: Kysely<unknown>,
  input: {
    orderId: string;
    status: Status;
    note: string | null;
    createdBy: string;
    createdAt?: string;
  },
): Promise<void> {
  if (input.createdAt) {
    await sql`
      insert into public.order_status_events(order_id, status, note, created_by, created_at)
      values (
        ${input.orderId}::uuid,
        ${input.status}::public.fulfilment_status,
        ${input.note},
        ${input.createdBy}::uuid,
        ${input.createdAt}::timestamptz
      )
    `.execute(db);
    return;
  }
  await sql`
    insert into public.order_status_events(order_id, status, note, created_by)
    values (
      ${input.orderId}::uuid,
      ${input.status}::public.fulfilment_status,
      ${input.note},
      ${input.createdBy}::uuid
    )
  `.execute(db);
}

async function createFixtureOrderAt(
  db: Kysely<unknown>,
  input: {
    key: number;
    adminId: string;
    targetStatus: Status;
    timing: "legacy" | "nonlegacy";
    quotedCents: number;
    depositCents: number;
    label: string;
  },
): Promise<string> {
  const orderId = fixtureUuid(input.key);
  await sql`
    insert into public.customers(id, name)
    values (${FIXTURE_CUSTOMER_ID}::uuid, 'PAY18C-ENFORCE-QA fixture customer')
    on conflict (id) do nothing
  `.execute(db);
  await sql`
    insert into public.orders(
      id, customer_id, consultant_id, development, general_notes, is_draft,
      price_quoted_cents, deposit_cents, display_id, seq_year, seq_num
    ) values (
      ${orderId}::uuid, ${FIXTURE_CUSTOMER_ID}::uuid, ${input.adminId}::uuid,
      'PAY18C-ENFORCE-QA Residences', ${`PAY18C-ENFORCE-QA: ${input.label}`}, false,
      ${input.quotedCents}, ${input.depositCents}, '', 2099, ${input.key}
    )
  `.execute(db);

  const base = input.timing === "legacy"
    ? "2026-12-14T20:00:00+08:00"
    : "2026-12-15T08:00:00+08:00";
  const steps = FLOW.slice(0, FLOW.indexOf(input.targetStatus) + 1);
  for (const [index, status] of steps.entries()) {
    await insertStatusEvent(db, {
      orderId,
      status,
      note: "PAY18C-ENFORCE-QA",
      createdBy: input.adminId,
      createdAt: plusMinutes(base, index),
    });
  }
  return orderId;
}

async function insertLinkedPayment(
  db: Kysely<unknown>,
  input: {
    orderId: string;
    kind: "deposit" | "balance" | "other";
    amountCents: number;
    adminId: string;
  },
): Promise<string> {
  const rows = await sql<{ id: string }>`
    insert into public.order_payments(order_id, kind, amount_cents, received_on, source, state, recorded_by)
    values (
      ${input.orderId}::uuid,
      ${input.kind},
      ${input.amountCents},
      current_date,
      'crm_recorded',
      'linked',
      ${input.adminId}::uuid
    )
    returning id
  `.execute(db);
  const id = rows.rows[0]?.id;
  if (!id) throw new Error("linked payment insert returned no id");
  return id;
}

async function insertInFlightPayment(
  db: Kysely<unknown>,
  input: {
    orderId: string;
    state: "pending" | "uncertain";
    reference: string;
    adminId: string;
  },
): Promise<void> {
  await sql`
    insert into public.order_payments(
      order_id, kind, amount_cents, received_on, source, state,
      claim_token, reference, recorded_by
    ) values (
      ${input.orderId}::uuid,
      'other',
      1,
      current_date,
      'crm_recorded',
      ${input.state},
      gen_random_uuid(),
      ${input.reference},
      ${input.adminId}::uuid
    )
  `.execute(db);
}

async function verify(db: Kysely<unknown>): Promise<void> {
  currentGate = "enforce-preflight";
  const existing = await sql<{ exists: boolean }>`
    select exists (
      select 1 from information_schema.tables
       where table_schema = 'public' and table_name = 'order_payments'
    ) as exists
  `.execute(db);
  // Run the enforce preflight before the destructive base-migration rehearsal:
  // the rehearsal drops and recreates order_payments, while the real enforce
  // migration must judge the target's existing payment rows. Everything is
  // still inside the outer transaction and rolled back.
  if (!existing.rows[0]?.exists) await orderPaymentsUp(db);
  await orderPaymentsEnforceDown(db);
  await orderPaymentsEnforceUp(db);
  console.log("ok enforce-preflight");

  currentGate = "migration-rehearsal";
  await orderPaymentsDown(db);
  await orderPaymentsUp(db);
  console.log("ok migration-rehearsal");

  currentGate = "objects";
  const objects = await sql<{
    amend_has_refusals: boolean;
    before_insert_triggers: string[] | null;
    enforce_function_exists: boolean;
    enforce_trigger_exists: boolean;
    index_count: number;
    table_exists: boolean;
    validator_lacks_note: boolean;
    view_exists: boolean;
  }>`
    select
      exists (
        select 1
          from pg_catalog.pg_class c
          join pg_catalog.pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relname = 'order_payments' and c.relkind = 'r'
      ) as table_exists,
      (
        select count(*)::integer
          from pg_catalog.pg_indexes
         where schemaname = 'public'
           and tablename = 'order_payments'
           and indexname in ('order_payments_one_in_flight', 'order_payments_one_deposit', 'order_payments_order_idx')
      ) as index_count,
      exists (
        select 1
          from pg_catalog.pg_class c
          join pg_catalog.pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public' and c.relname = 'order_money' and c.relkind = 'v'
      ) as view_exists,
      exists (
        select 1
          from pg_catalog.pg_proc p
          join pg_catalog.pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public'
           and p.proname = 'validate_status_transition'
           and p.prosrc not like '%Confirmed remaining balance%'
      ) as validator_lacks_note,
      exists (
        select 1
          from pg_catalog.pg_proc p
          join pg_catalog.pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public'
           and p.proname = 'amend_order_payment'
           and p.prosrc like '%A payment is being recorded for this order. Finish it before changing the price.%'
           -- prosrc stores the body with the apostrophe doubled, so match a quote-free fragment.
           and p.prosrc like '%go below what has been paid (S$%'
           and p.prosrc like '%Correct it in Zoho Books%'
           and p.prosrc like '%Void the deposit instead of setting it to S$0.%'
      ) as amend_has_refusals,
      exists (
        select 1
          from pg_catalog.pg_proc p
          join pg_catalog.pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public'
           and p.proname = 'order_payments_guard_completion'
      ) as enforce_function_exists,
      exists (
        select 1
          from pg_catalog.pg_trigger t
          join pg_catalog.pg_class c on c.oid = t.tgrelid
          join pg_catalog.pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public'
           and c.relname = 'order_status_events'
           and t.tgname = 'order_payments_completion_guard'
           and not t.tgisinternal
      ) as enforce_trigger_exists,
      (
        select array_agg(t.tgname::text order by t.tgname)
          from pg_catalog.pg_trigger t
          join pg_catalog.pg_class c on c.oid = t.tgrelid
          join pg_catalog.pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public'
           and c.relname = 'order_status_events'
           and not t.tgisinternal
           and (t.tgtype::integer & 2) <> 0
           and (t.tgtype::integer & 4) <> 0
      ) as before_insert_triggers
  `.execute(db);
  const objectRow = objects.rows[0];
  requireCondition(Boolean(objectRow?.table_exists), "public.order_payments is missing");
  requireCondition(objectRow.index_count === 3, "one or more order_payments indexes are missing");
  requireCondition(Boolean(objectRow.view_exists), "public.order_money is missing");
  requireCondition(Boolean(objectRow.validator_lacks_note), "validator still contains the balance-note shortcut");
  requireCondition(Boolean(objectRow.amend_has_refusals), "amend_order_payment lacks the new refusals");
  requireCondition(Boolean(objectRow.enforce_function_exists), "order_payments_guard_completion is missing");
  requireCondition(Boolean(objectRow.enforce_trigger_exists), "order_payments_completion_guard is missing");
  requireCondition(
    objectRow.before_insert_triggers?.[0] === "order_payments_completion_guard",
    `order_payments_completion_guard is not the first BEFORE INSERT trigger: ${objectRow.before_insert_triggers?.join(", ") ?? "none"}`,
  );
  console.log("ok objects");

  currentGate = "old-code-compatibility";
  const deposited = await sql<{ id: string }>`
    select o.id
      from public.orders o
     where o.current_status >= 'deposit_received'::public.fulfilment_status
     order by o.id
     limit 1
  `.execute(db);
  const depositedOrder = deposited.rows[0];
  if (!depositedOrder) {
    console.log("skip old-code-compatibility");
  } else {
    const moneyRows = await sql<MoneyRow>`
      select * from public.order_money where order_id = ${depositedOrder.id}::uuid
    `.execute(db);
    const money = moneyRows.rows[0];
    requireCondition(Boolean(money), "order_money returned no row for an existing deposited order");
    requireCondition(money.paid_cents === 0, "order_money paid_cents is not zero before payments are recorded");
    requireCondition(
      money.outstanding_cents === money.basis_cents,
      "order_money outstanding_cents does not equal basis_cents before payments are recorded",
    );
    console.log("ok old-code-compatibility");
  }

  currentGate = "order-money-payment";
  const admins = await sql<{ id: string }>`
    select p.id
      from public.profiles p
     where p.role = 'admin' and p.is_active
     order by p.id
     limit 1
  `.execute(db);
  const admin = admins.rows[0];
  requireCondition(Boolean(admin), "no active admin profile is available for synthetic rows");

  const orders = await sql<OrderRow>`
    select o.id, o.price_quoted_cents, o.deposit_cents
      from public.orders o
     where o.price_quoted_cents > 0
     order by (o.current_status >= 'deposit_received'::public.fulfilment_status) desc, o.id
     limit 1
  `.execute(db);
  const order = orders.rows[0];
  requireCondition(Boolean(order), "no positively priced order is available for payment verification");

  await sql`
    insert into public.order_payments(order_id, kind, amount_cents, received_on, source, state, recorded_by)
    values (${order.id}::uuid, 'balance', 1, current_date, 'crm_recorded', 'linked', ${admin.id}::uuid)
  `.execute(db);
  const paidRows = await sql<MoneyRow>`
    select * from public.order_money where order_id = ${order.id}::uuid
  `.execute(db);
  requireCondition(paidRows.rows[0]?.paid_cents === 1, "order_money did not include the linked one-cent payment");
  console.log("ok order-money-payment");

  currentGate = "one-in-flight-index";
  await expectSqlViolation(
    db,
    "sp18c_one_in_flight",
    async () => {
      await sql`
        insert into public.order_payments(order_id, kind, amount_cents, received_on, source, state, claim_token, reference, recorded_by)
        values (${order.id}::uuid, 'balance', 1, current_date, 'crm_recorded', 'pending', gen_random_uuid(), 'phase18c-inflight-a', ${admin.id}::uuid)
      `.execute(db);
      await sql`
        insert into public.order_payments(order_id, kind, amount_cents, received_on, source, state, claim_token, reference, recorded_by)
        values (${order.id}::uuid, 'balance', 1, current_date, 'crm_recorded', 'uncertain', gen_random_uuid(), 'phase18c-inflight-b', ${admin.id}::uuid)
      `.execute(db);
    },
    "order_payments_one_in_flight",
  );
  console.log("ok one-in-flight-index");

  currentGate = "one-deposit-index";
  await expectSqlViolation(
    db,
    "sp18c_one_deposit",
    async () => {
      await sql`
        insert into public.order_payments(order_id, kind, amount_cents, received_on, source, state, recorded_by)
        values (${order.id}::uuid, 'deposit', 1, current_date, 'crm_recorded', 'linked', ${admin.id}::uuid)
      `.execute(db);
      await sql`
        insert into public.order_payments(order_id, kind, amount_cents, received_on, source, state, recorded_by)
        values (${order.id}::uuid, 'deposit', 1, current_date, 'crm_recorded', 'linked', ${admin.id}::uuid)
      `.execute(db);
    },
    "order_payments_one_deposit",
  );
  console.log("ok one-deposit-index");

  currentGate = "amend-refusal";
  await expectSqlViolation(
    db,
    "sp18c_amend_refusal",
    async () => {
      await sql`
        select public.amend_order_payment(${order.id}::uuid, 0, 0, ${admin.id}::uuid)
      `.execute(db);
    },
    "The price can't go below what has been paid (S$0.01).",
  );
  console.log("ok amend-refusal");

  currentGate = "fulfilment-completion-guard";
  const legacyFulfilmentOrder = await createFixtureOrderAt(db, {
    key: 205,
    adminId: admin.id,
    targetStatus: "fulfilment",
    timing: "legacy",
    quotedCents: 100_000,
    depositCents: 50_000,
    label: "legacy fulfilment validator fixture",
  });
  await expectSqlViolation(
    db,
    "sp18c_fulfilment_completion",
    async () => {
      await insertStatusEvent(db, {
        orderId: legacyFulfilmentOrder,
        status: "completed",
        note: CHECKBOX_NOTE,
        createdBy: admin.id,
      });
    },
    "invalid status transition",
  );
  console.log("ok fulfilment-completion-guard");

  currentGate = "completion-outstanding-refusal";
  const outstandingOrder = await createFixtureOrderAt(db, {
    key: 201,
    adminId: admin.id,
    targetStatus: "installation_completed",
    timing: "nonlegacy",
    quotedCents: 400_000,
    depositCents: 200_000,
    label: "non-legacy outstanding completion refusal",
  });
  await insertLinkedPayment(db, {
    orderId: outstandingOrder,
    kind: "deposit",
    amountCents: 200_000,
    adminId: admin.id,
  });
  await expectSqlViolation(
    db,
    "sp18c_completion_outstanding",
    async () => {
      await insertStatusEvent(db, {
        orderId: outstandingOrder,
        status: "completed",
        note: null,
        createdBy: admin.id,
      });
    },
    "payment_outstanding:",
    "P18CP",
  );
  console.log("ok completion-outstanding-refusal");

  currentGate = "completion-uncertain-refusal";
  const uncertainOrder = await createFixtureOrderAt(db, {
    key: 202,
    adminId: admin.id,
    targetStatus: "installation_completed",
    timing: "nonlegacy",
    quotedCents: 300_000,
    depositCents: 150_000,
    label: "non-legacy uncertain completion refusal",
  });
  await insertLinkedPayment(db, {
    orderId: uncertainOrder,
    kind: "balance",
    amountCents: 300_000,
    adminId: admin.id,
  });
  await insertInFlightPayment(db, {
    orderId: uncertainOrder,
    state: "uncertain",
    reference: "PAY18C-ENFORCE-QA-UNCERTAIN",
    adminId: admin.id,
  });
  const uncertainMoney = (await sql<{ outstanding_cents: number; in_flight: boolean }>`
    select outstanding_cents, in_flight from public.order_money where order_id = ${uncertainOrder}::uuid
  `.execute(db)).rows[0];
  requireCondition(uncertainMoney?.outstanding_cents === 0, "uncertain fixture must have zero outstanding");
  requireCondition(uncertainMoney?.in_flight === true, "uncertain fixture must be in flight");
  await expectSqlViolation(
    db,
    "sp18c_completion_uncertain",
    async () => {
      await insertStatusEvent(db, {
        orderId: uncertainOrder,
        status: "completed",
        note: null,
        createdBy: admin.id,
      });
    },
    "payment_outstanding:",
    "P18CP",
  );
  console.log("ok completion-uncertain-refusal");

  currentGate = "completion-zero-outstanding";
  const payableOrder = await createFixtureOrderAt(db, {
    key: 203,
    adminId: admin.id,
    targetStatus: "installation_completed",
    timing: "nonlegacy",
    quotedCents: 400_000,
    depositCents: 200_000,
    label: "non-legacy paid completion fixture",
  });
  const completedDepositPayment = await insertLinkedPayment(db, {
    orderId: payableOrder,
    kind: "deposit",
    amountCents: 200_000,
    adminId: admin.id,
  });
  const completedBalancePayment = await insertLinkedPayment(db, {
    orderId: payableOrder,
    kind: "balance",
    amountCents: 200_000,
    adminId: admin.id,
  });
  const payableMoney = (await sql<{ outstanding_cents: number; in_flight: boolean }>`
    select outstanding_cents, in_flight from public.order_money where order_id = ${payableOrder}::uuid
  `.execute(db)).rows[0];
  requireCondition(payableMoney?.outstanding_cents === 0, "paid fixture must have zero outstanding");
  requireCondition(payableMoney?.in_flight === false, "paid fixture must not be in flight");
  await insertStatusEvent(db, {
    orderId: payableOrder,
    status: "completed",
    note: null,
    createdBy: admin.id,
  });
  const completedStatus = (await sql<{ current_status: string }>`
    select current_status::text from public.orders where id = ${payableOrder}::uuid
  `.execute(db)).rows[0];
  requireCondition(completedStatus?.current_status === "completed", "zero-outstanding non-legacy order did not complete");

  await sql`
    update public.order_payments
       set voided_at = now(), voided_by = ${admin.id}::uuid, void_reason = 'PAY18C-ENFORCE-QA post-completion void'
     where id = ${completedDepositPayment}::uuid
  `.execute(db);
  const postVoidMoney = (await sql<{ outstanding_cents: number }>`
    select outstanding_cents from public.order_money where order_id = ${payableOrder}::uuid
  `.execute(db)).rows[0];
  requireCondition((postVoidMoney?.outstanding_cents ?? 0) > 0, "post-completion void did not create outstanding money");
  await insertStatusEvent(db, {
    orderId: payableOrder,
    status: "completed",
    note: "PAY18C-ENFORCE-QA same-status note after completion",
    createdBy: admin.id,
  });
  await sql`
    update public.order_payments
       set voided_at = now(), voided_by = ${admin.id}::uuid, void_reason = 'PAY18C-ENFORCE-QA second post-completion void'
     where id = ${completedBalancePayment}::uuid
  `.execute(db);
  console.log("ok completion-zero-outstanding-and-post-completion-actions");

  currentGate = "completion-legacy-checkbox";
  const legacyOrder = await createFixtureOrderAt(db, {
    key: 204,
    adminId: admin.id,
    targetStatus: "installation_completed",
    timing: "legacy",
    quotedCents: 350_000,
    depositCents: 100_000,
    label: "legacy tick-box completion fixture",
  });
  await insertStatusEvent(db, {
    orderId: legacyOrder,
    status: "completed",
    note: CHECKBOX_NOTE,
    createdBy: admin.id,
  });
  const legacyStatus = (await sql<{ current_status: string; payment_count: number }>`
    select o.current_status::text,
      (select count(*)::integer from public.order_payments op where op.order_id = o.id) as payment_count
      from public.orders o
     where o.id = ${legacyOrder}::uuid
  `.execute(db)).rows[0];
  requireCondition(legacyStatus?.current_status === "completed", "legacy order did not complete through the tick-box path");
  requireCondition(legacyStatus?.payment_count === 0, "legacy tick-box completion unexpectedly wrote payment rows");
  console.log("ok completion-legacy-checkbox");
}

async function main(): Promise<void> {
  const dbUrl = parseArgs(process.argv.slice(2));
  const host = new URL(dbUrl).hostname;
  const target = host === "127.0.0.1" || host.toLowerCase() === "localhost" ? "LOCAL" : "PRODUCTION";
  console.log(`Target: ${target} (${host})`);

  const db = new Kysely<unknown>({
    dialect: new PostgresDialect({
      pool: new Pool({ connectionString: dbUrl, max: 1 }),
    }),
  });

  let begun = false;
  try {
    await sql`begin`.execute(db);
    begun = true;
    await verify(db);
    await sql`rollback`.execute(db);
    begun = false;
    console.log("VERIFY OK (rolled back)");
  } finally {
    if (begun) {
      try {
        await sql`rollback`.execute(db);
      } catch {
        // The outer failure is the useful one; this only avoids leaking the transaction.
      }
    }
    await db.destroy();
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`fail ${currentGate}: ${message}`);
  process.exitCode = 1;
});
