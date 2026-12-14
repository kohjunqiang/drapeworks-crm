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
}

async function verify(db: Kysely<unknown>): Promise<void> {
  currentGate = "migration-rehearsal";
  const existing = await sql<{ exists: boolean }>`
    select exists (
      select 1 from information_schema.tables
       where table_schema = 'public' and table_name = 'order_payments'
    ) as exists
  `.execute(db);
  if (existing.rows[0]?.exists) await orderPaymentsDown(db);
  await orderPaymentsUp(db);
  console.log("ok migration-rehearsal");

  currentGate = "objects";
  const objects = await sql<{
    amend_has_refusals: boolean;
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
      ) as amend_has_refusals
  `.execute(db);
  const objectRow = objects.rows[0];
  requireCondition(Boolean(objectRow?.table_exists), "public.order_payments is missing");
  requireCondition(objectRow.index_count === 3, "one or more order_payments indexes are missing");
  requireCondition(Boolean(objectRow.view_exists), "public.order_money is missing");
  requireCondition(Boolean(objectRow.validator_lacks_note), "validator still contains the balance-note shortcut");
  requireCondition(Boolean(objectRow.amend_has_refusals), "amend_order_payment lacks the new refusals");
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
  const fulfilmentOrders = await sql<{ id: string }>`
    select o.id
      from public.orders o
     where o.current_status = 'fulfilment'::public.fulfilment_status
     order by o.id
     limit 1
  `.execute(db);
  const fulfilmentOrder = fulfilmentOrders.rows[0];
  if (!fulfilmentOrder) {
    console.log("skip fulfilment-completion-guard");
  } else {
    await expectSqlViolation(
      db,
      "sp18c_fulfilment_completion",
      async () => {
        await sql`
          insert into public.order_status_events(order_id, status, note, created_by)
          values (
            ${fulfilmentOrder.id}::uuid,
            'completed'::public.fulfilment_status,
            'Confirmed remaining balance received in full.',
            ${admin.id}::uuid
          )
        `.execute(db);
      },
      "invalid status transition",
    );
    console.log("ok fulfilment-completion-guard");
  }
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
