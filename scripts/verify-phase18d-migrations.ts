// Phase 18D rollback-only migration rehearsal. Operator tool, never imported by the app.
//
//   node --import tsx scripts/verify-phase18d-migrations.ts --db-url postgresql://127.0.0.1:55439/drapeworks_priority_local
//   node --import tsx scripts/verify-phase18d-migrations.ts --production
//
// The target comes ONLY from --db-url <url> or --production (DATABASE_URL).
// There is no positional or fallback form: a mistaken invocation must never
// silently use production. Every gate runs inside one transaction that always
// rolls back, so the rehearsal leaves the target exactly as it found it.
import "dotenv/config";

import { Kysely, PostgresDialect, sql } from "kysely";
import { Pool } from "pg";

import {
  down as leadsContractExpandDown,
  up as leadsContractExpandUp,
} from "../data/migrations/20261215120000_leads_contract_expand";
import {
  down as leadsContractDropDown,
  up as leadsContractDropUp,
} from "../data/migrations/20261215140000_leads_contract_drop";

const USAGE = `Usage:
  node --import tsx scripts/verify-phase18d-migrations.ts --db-url <url>
  node --import tsx scripts/verify-phase18d-migrations.ts --production`;

// The eight leads columns Phase 18D retires. The customer is the identity and
// order_quotations / lead_legacy_quotes hold the quote facts.
const RETIRED_COLUMNS = [
  "name",
  "mobile",
  "telegram_chat_id",
  "latest_quote_cents",
  "quotation_sent_at",
  "quotation_breakdown",
  "quote_valid_days",
  "latest_quote_note",
] as const;
type RetiredColumn = (typeof RETIRED_COLUMNS)[number];
const RETIRED_COLUMN_SET: ReadonlySet<string> = new Set(RETIRED_COLUMNS);

// Only these two were NOT NULL before the expand; the other six were already
// nullable and defaultless, and the expand must leave them that way.
const RELAXED_COLUMNS: ReadonlySet<RetiredColumn> = new Set(["name", "quote_valid_days"]);

const QUOTE_VALID_DAYS_CHECK = "leads_quote_valid_days_check";
const ORIGINAL_QUOTE_VALID_DAYS_DEFAULT = "7";
const FIXTURE_PREFIX = "VERIFY-18D";
const GENERATED_PRIORITY_COLUMNS = ["commercial_value_score", "priority_score", "priority_class"] as const;

interface ColumnState {
  defaultValue: string | null;
  nullable: boolean;
}

interface FixtureCustomer {
  id: string;
  name: string;
}

interface RequiredColumn {
  column_name: string;
  data_type: string;
  udt_name: string;
  udt_schema: string;
}

type RetiredRow = Record<RetiredColumn, unknown>;

interface Context {
  fixtureCustomer: FixtureCustomer | null;
  leadCountBefore: number | null;
  retiredHashesBefore: Map<string, string> | null;
  generatedExpressionsBefore: Map<string, string | null> | null;
}

interface Gate {
  name: string;
  run: (db: Kysely<unknown>, ctx: Context) => Promise<void>;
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

function requireCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// Runs `run` inside a savepoint that is always rolled back, so a gate's
// fixture rows and migration steps never leak into the next gate.
async function inRolledBackSavepoint<T>(
  db: Kysely<unknown>,
  savepoint: string,
  run: () => Promise<T>,
): Promise<T> {
  await sql.raw(`savepoint ${savepoint}`).execute(db);
  let result: T;
  try {
    result = await run();
  } catch (error) {
    try {
      await sql.raw(`rollback to savepoint ${savepoint}`).execute(db);
    } catch {
      // The gate failure is the useful error; the outer rollback still runs.
    }
    throw error;
  }
  await sql.raw(`rollback to savepoint ${savepoint}`).execute(db);
  return result;
}

async function readColumnStates(db: Kysely<unknown>): Promise<Map<string, ColumnState>> {
  const rows = (await sql<{ column_default: string | null; column_name: string; is_nullable: string }>`
    select column_name, is_nullable, column_default
      from information_schema.columns
     where table_schema = 'public'
       and table_name = 'leads'
       and column_name = any(${[...RETIRED_COLUMNS]}::text[])
  `.execute(db)).rows;
  return new Map(
    rows.map((row) => [row.column_name, { nullable: row.is_nullable === "YES", defaultValue: row.column_default }]),
  );
}

function columnState(states: Map<string, ColumnState>, column: RetiredColumn): ColumnState {
  const state = states.get(column);
  requireCondition(state, `leads.${column} is missing`);
  return state;
}

async function expectQuoteValidDaysCheck(db: Kysely<unknown>): Promise<void> {
  const row = (await sql<{ definition: string }>`
    select pg_get_constraintdef(oid) as definition
      from pg_constraint
     where conrelid = 'public.leads'::regclass
       and conname = ${QUOTE_VALID_DAYS_CHECK}
  `.execute(db)).rows[0];
  requireCondition(row, `${QUOTE_VALID_DAYS_CHECK} is missing`);
  requireCondition(
    row.definition.includes("quote_valid_days > 0"),
    `${QUOTE_VALID_DAYS_CHECK} changed: ${row.definition}`,
  );
}

// The expanded contract: new app code may omit any of the eight columns.
async function expectExpandedShape(db: Kysely<unknown>): Promise<void> {
  const states = await readColumnStates(db);
  for (const column of RETIRED_COLUMNS) {
    const state = columnState(states, column);
    requireCondition(state.nullable, `leads.${column} is still NOT NULL`);
    requireCondition(state.defaultValue === null, `leads.${column} still has default ${state.defaultValue}`);
  }
  await expectQuoteValidDaysCheck(db);
}

// The shape before the expand, which down() must restore exactly.
async function expectOriginalShape(db: Kysely<unknown>): Promise<void> {
  const states = await readColumnStates(db);
  const name = columnState(states, "name");
  requireCondition(!name.nullable, "leads.name is nullable; expected NOT NULL");
  requireCondition(name.defaultValue === null, `leads.name has default ${name.defaultValue}; expected none`);

  const quoteValidDays = columnState(states, "quote_valid_days");
  requireCondition(!quoteValidDays.nullable, "leads.quote_valid_days is nullable; expected NOT NULL");
  requireCondition(
    quoteValidDays.defaultValue === ORIGINAL_QUOTE_VALID_DAYS_DEFAULT,
    `leads.quote_valid_days default is ${String(quoteValidDays.defaultValue)}; expected ${ORIGINAL_QUOTE_VALID_DAYS_DEFAULT}`,
  );

  for (const column of RETIRED_COLUMNS) {
    if (RELAXED_COLUMNS.has(column)) continue;
    const state = columnState(states, column);
    requireCondition(state.nullable, `leads.${column} is NOT NULL; expected nullable`);
    requireCondition(state.defaultValue === null, `leads.${column} has default ${state.defaultValue}; expected none`);
  }
  await expectQuoteValidDaysCheck(db);
}

function describeShape(states: Map<string, ColumnState>): "original" | "expanded" {
  const name = columnState(states, "name");
  const quoteValidDays = columnState(states, "quote_valid_days");
  if (!name.nullable && !quoteValidDays.nullable && quoteValidDays.defaultValue === ORIGINAL_QUOTE_VALID_DAYS_DEFAULT) {
    return "original";
  }
  if (name.nullable && quoteValidDays.nullable && quoteValidDays.defaultValue === null) {
    return "expanded";
  }
  throw new Error(
    `leads is in neither the original nor the expanded shape (name nullable=${name.nullable}, ` +
      `quote_valid_days nullable=${quoteValidDays.nullable}, default=${String(quoteValidDays.defaultValue)})`,
  );
}

async function countLeads(db: Kysely<unknown>): Promise<number> {
  const row = (await sql<{ count: number }>`select count(*)::integer as count from public.leads`.execute(db)).rows[0];
  requireCondition(row, "could not count leads");
  return row.count;
}

// A customer with no live lead, so the fixture lead does not collide with
// leads_one_live_per_customer_idx. A non-empty name makes the down() backfill
// check meaningful.
async function findFixtureCustomer(db: Kysely<unknown>): Promise<FixtureCustomer> {
  const row = (await sql<FixtureCustomer>`
    select c.id::text as id, c.name
      from public.customers c
     where btrim(c.name) <> ''
       and not exists (
         select 1
           from public.leads l
          where l.customer_id = c.id
            and not l.is_archived
            and l.merged_into_lead_id is null
       )
     order by c.created_at, c.id
     limit 1
  `.execute(db)).rows[0];
  requireCondition(row, "no named customer without a live lead is available to host the fixture lead");
  return row;
}

function requireFixtureCustomer(ctx: Context): FixtureCustomer {
  requireCondition(ctx.fixtureCustomer, "fixture customer was not chosen by the before gate");
  return ctx.fixtureCustomer;
}

// Columns an insert must name: NOT NULL, no default, not generated or identity.
// Read at runtime so the fixture insert tracks the live schema, not a guess.
async function readRequiredInsertColumns(db: Kysely<unknown>): Promise<RequiredColumn[]> {
  return (await sql<RequiredColumn>`
    select column_name, data_type, udt_schema, udt_name
      from information_schema.columns
     where table_schema = 'public'
       and table_name = 'leads'
       and is_nullable = 'NO'
       and column_default is null
       and is_generated = 'NEVER'
       and is_identity = 'NO'
     order by ordinal_position
  `.execute(db)).rows;
}

async function enumFixtureLabel(db: Kysely<unknown>, schema: string, typeName: string): Promise<string | null> {
  const labels = (await sql<{ label: string }>`
    select e.enumlabel as label
      from pg_enum e
      join pg_type t on t.oid = e.enumtypid
      join pg_namespace n on n.oid = t.typnamespace
     where n.nspname = ${schema}
       and t.typname = ${typeName}
     order by e.enumsortorder
  `.execute(db)).rows.map((row) => row.label);
  if (labels.length === 0) return null;
  return labels.includes("Other") ? "Other" : labels[0];
}

// Inserts a lead for the fixture customer, naming otherwise only the columns
// the live schema requires. None of the eight retired columns may be among
// them once the expand is applied. customer_id is always set: every lead has
// one since Phase 18A, and down() backfills name from it, even on a database
// where the column's NOT NULL has drifted.
async function insertMinimalLead(db: Kysely<unknown>, customerId: string, label: string): Promise<string> {
  const required = await readRequiredInsertColumns(db);
  const columns: string[] = ["customer_id"];
  const values: unknown[] = [customerId];
  for (const column of required) {
    const name = column.column_name;
    if (name === "customer_id") continue;
    requireCondition(!RETIRED_COLUMN_SET.has(name), `leads.${name} is still required on insert`);

    let value: unknown;
    if (name === "lead_ref") {
      value = `${FIXTURE_PREFIX}-${label}-${Date.now()}`;
    } else if (column.data_type === "USER-DEFINED") {
      value = await enumFixtureLabel(db, column.udt_schema, column.udt_name);
    }
    requireCondition(
      value !== undefined && value !== null,
      `no fixture value for required column leads.${name} (${column.data_type} ${column.udt_name}); extend insertMinimalLead`,
    );
    columns.push(name);
    values.push(value);
  }

  const row = (await sql<{ id: string }>`
    insert into public.leads (${sql.join(columns.map((name) => sql.ref(name)))})
    values (${sql.join(values)})
    returning id::text as id
  `.execute(db)).rows[0];
  requireCondition(row, "fixture lead insert returned no row");
  return row.id;
}

async function readRetiredValues(db: Kysely<unknown>, leadId: string): Promise<RetiredRow> {
  const row = (await sql<RetiredRow>`
    select name, mobile, telegram_chat_id, latest_quote_cents, quotation_sent_at,
           quotation_breakdown, quote_valid_days, latest_quote_note
      from public.leads
     where id = ${leadId}::uuid
  `.execute(db)).rows[0];
  requireCondition(row, `fixture lead ${leadId} not found`);
  return row;
}

async function readLeadsColumnNames(db: Kysely<unknown>): Promise<Set<string>> {
  const rows = (await sql<{ column_name: string }>`
    select column_name
      from information_schema.columns
     where table_schema = 'public'
       and table_name = 'leads'
  `.execute(db)).rows;
  return new Set(rows.map((row) => row.column_name));
}

async function expectContractedShape(db: Kysely<unknown>): Promise<void> {
  const columns = await readLeadsColumnNames(db);
  for (const column of RETIRED_COLUMNS) {
    requireCondition(!columns.has(column), `leads.${column} still exists after contract up()`);
  }
  for (const column of GENERATED_PRIORITY_COLUMNS) {
    requireCondition(!columns.has(column), `leads.${column} still exists after contract up()`);
  }
  requireCondition(columns.has("readiness_score"), "leads.readiness_score was dropped");
  requireCondition(columns.has("engagement_quality_score"), "leads.engagement_quality_score was dropped");
}

async function readLeadRetiredHashes(db: Kysely<unknown>): Promise<Map<string, string>> {
  const rows = (await sql<{ lead_id: string; value_hash: string }>`
    select lead_row.id::text as lead_id,
           md5(jsonb_build_object(
             'name', lead_row.name,
             'mobile', lead_row.mobile,
             'telegram_chat_id', lead_row.telegram_chat_id,
             'latest_quote_cents', lead_row.latest_quote_cents,
             'quotation_sent_at', lead_row.quotation_sent_at,
             'quotation_breakdown', lead_row.quotation_breakdown,
             'quote_valid_days', lead_row.quote_valid_days,
             'latest_quote_note', lead_row.latest_quote_note
           )::text) as value_hash
      from public.leads lead_row
  `.execute(db)).rows;
  return new Map(rows.map((row) => [row.lead_id, row.value_hash]));
}

async function readArchiveRetiredHashes(db: Kysely<unknown>): Promise<Map<string, string>> {
  const rows = (await sql<{ lead_id: string; value_hash: string }>`
    select archive_row.lead_id::text as lead_id,
           md5(jsonb_build_object(
             'name', archive_row.name,
             'mobile', archive_row.mobile,
             'telegram_chat_id', archive_row.telegram_chat_id,
             'latest_quote_cents', archive_row.latest_quote_cents,
             'quotation_sent_at', archive_row.quotation_sent_at,
             'quotation_breakdown', archive_row.quotation_breakdown,
             'quote_valid_days', archive_row.quote_valid_days,
             'latest_quote_note', archive_row.latest_quote_note
           )::text) as value_hash
      from public.leads_legacy_archive archive_row
  `.execute(db)).rows;
  return new Map(rows.map((row) => [row.lead_id, row.value_hash]));
}

function expectSameHashes(expected: Map<string, string>, actual: Map<string, string>, label: string): void {
  requireCondition(
    expected.size === actual.size,
    `${label}: row count differs (${expected.size} expected, ${actual.size} actual)`,
  );
  let missing = 0;
  let changed = 0;
  for (const [leadId, expectedHash] of expected) {
    const actualHash = actual.get(leadId);
    if (actualHash === undefined) missing += 1;
    else if (actualHash !== expectedHash) changed += 1;
  }
  requireCondition(missing === 0 && changed === 0, `${label}: missing=${missing}, changed=${changed}`);
}

async function readGeneratedPriorityExpressions(db: Kysely<unknown>): Promise<Map<string, string | null>> {
  const rows = (await sql<{ column_name: string; expression: string | null }>`
    select attribute.attname as column_name,
           pg_get_expr(attribute_default.adbin, attribute_default.adrelid) as expression
      from pg_attrdef attribute_default
      join pg_attribute attribute
        on attribute.attrelid = attribute_default.adrelid
       and attribute.attnum = attribute_default.adnum
     where attribute_default.adrelid = 'public.leads'::regclass
       and attribute.attname in ('commercial_value_score', 'priority_score', 'priority_class')
  `.execute(db)).rows;
  return new Map(rows.map((row) => [row.column_name, row.expression]));
}

function requireGeneratedExpressions(
  expressions: Map<string, string | null>,
  label: string,
): asserts expressions is Map<string, string> {
  requireCondition(expressions.size === GENERATED_PRIORITY_COLUMNS.length, `${label}: generated column count is ${expressions.size}`);
  for (const column of GENERATED_PRIORITY_COLUMNS) {
    requireCondition(typeof expressions.get(column) === "string", `${label}: leads.${column} expression is missing`);
  }
}

async function countArchiveRows(db: Kysely<unknown>): Promise<number> {
  const row = (await sql<{ count: number }>`
    select count(*)::integer as count from public.leads_legacy_archive
  `.execute(db)).rows[0];
  requireCondition(row, "could not count leads_legacy_archive");
  return row.count;
}

async function expectArchiveSecurity(db: Kysely<unknown>): Promise<void> {
  const table = (await sql<{ relrowsecurity: boolean }>`
    select relrowsecurity
      from pg_class
     where oid = 'public.leads_legacy_archive'::regclass
  `.execute(db)).rows[0];
  requireCondition(table, "leads_legacy_archive is missing");
  requireCondition(table.relrowsecurity, "leads_legacy_archive does not have row level security enabled");

  const privilegeCount = (await sql<{ count: number }>`
    select count(*)::integer as count
      from pg_class class_row
      cross join lateral aclexplode(coalesce(class_row.relacl, '{}'::aclitem[])) acl
      join pg_roles grantee on grantee.oid = acl.grantee
     where class_row.oid = 'public.leads_legacy_archive'::regclass
       and grantee.rolname in ('anon', 'authenticated')
  `.execute(db)).rows[0];
  requireCondition(privilegeCount?.count === 0, `anon/authenticated archive privilege count is ${String(privilegeCount?.count)}`);
}

function requireRetiredHashesBefore(ctx: Context): Map<string, string> {
  requireCondition(ctx.retiredHashesBefore, "retired-column hashes were not captured before contract up()");
  return ctx.retiredHashesBefore;
}

function requireGeneratedExpressionsBefore(ctx: Context): Map<string, string | null> {
  requireCondition(ctx.generatedExpressionsBefore, "generated expressions were not captured before contract up()");
  return ctx.generatedExpressionsBefore;
}

const EXPAND_GATES: Gate[] = [
  {
    name: "before-retired-columns-present",
    async run(db, ctx) {
      const states = await readColumnStates(db);
      const missing = RETIRED_COLUMNS.filter((column) => !states.has(column));
      requireCondition(missing.length === 0, `missing leads columns: ${missing.join(", ")}`);
      const shape = describeShape(states);
      // down() backfills name from the customer, so it is only safe while
      // every lead has one.
      const orphans = (await sql<{ count: number }>`
        select count(*)::integer as count from public.leads where customer_id is null
      `.execute(db)).rows[0];
      requireCondition(orphans?.count === 0, `${String(orphans?.count)} leads have no customer_id`);
      ctx.leadCountBefore = await countLeads(db);
      ctx.fixtureCustomer = await findFixtureCustomer(db);
      console.log(`  leads: ${ctx.leadCountBefore}; starting shape: ${shape}`);
    },
  },
  {
    name: "expand-up-relaxes-name-and-quote-valid-days",
    async run(db, ctx) {
      const customer = requireFixtureCustomer(ctx);
      await leadsContractExpandUp(db);
      await expectExpandedShape(db);
      await inRolledBackSavepoint(db, "expand_up_insert", async () => {
        const leadId = await insertMinimalLead(db, customer.id, "EXPAND-UP");
        const values = await readRetiredValues(db, leadId);
        const written = RETIRED_COLUMNS.filter((column) => values[column] !== null);
        requireCondition(
          written.length === 0,
          `insert omitting the eight columns still wrote: ${written.join(", ")}`,
        );
      });
    },
  },
  {
    name: "expand-down-after-up-restores-not-null-and-default",
    async run(db) {
      await leadsContractExpandDown(db);
      await expectOriginalShape(db);
    },
  },
  {
    name: "expand-down-backfills-name-and-quote-valid-days",
    async run(db, ctx) {
      const customer = requireFixtureCustomer(ctx);
      await leadsContractExpandUp(db);
      await expectExpandedShape(db);
      await inRolledBackSavepoint(db, "expand_down_backfill", async () => {
        const leadId = await insertMinimalLead(db, customer.id, "DOWN-BACKFILL");
        const inserted = await readRetiredValues(db, leadId);
        requireCondition(inserted.name === null, "fixture lead name should start null");
        requireCondition(inserted.quote_valid_days === null, "fixture lead quote_valid_days should start null");

        await leadsContractExpandDown(db);
        const backfilled = await readRetiredValues(db, leadId);
        requireCondition(backfilled.name === customer.name, "down() did not backfill name from the customer");
        requireCondition(
          backfilled.quote_valid_days === 7,
          `down() set quote_valid_days to ${String(backfilled.quote_valid_days)}; expected 7`,
        );
        await expectOriginalShape(db);
      });
      // Rolling back to the savepoint leaves the expand applied, which is the
      // state the contract-migration gates start from.
      await expectExpandedShape(db);
    },
  },
];

const CONTRACT_GATES: Gate[] = [
  {
    name: "contract-up",
    async run(db, ctx) {
      ctx.retiredHashesBefore = await readLeadRetiredHashes(db);
      ctx.generatedExpressionsBefore = await readGeneratedPriorityExpressions(db);
      requireGeneratedExpressions(ctx.generatedExpressionsBefore, "before contract up()");

      await leadsContractDropUp(db);
      await expectContractedShape(db);

      requireCondition(ctx.leadCountBefore !== null, "lead count was not recorded by the before gate");
      const archiveCount = await countArchiveRows(db);
      requireCondition(
        archiveCount === ctx.leadCountBefore,
        `archive row count is ${archiveCount}; expected ${ctx.leadCountBefore}`,
      );
      await expectArchiveSecurity(db);
      console.log(`  archive rows: ${archiveCount}`);
    },
  },
  {
    name: "contract-archive-values",
    async run(db, ctx) {
      const before = requireRetiredHashesBefore(ctx);
      const archived = await readArchiveRetiredHashes(db);
      expectSameHashes(before, archived, "contract archive values");
      console.log(`  archive hashes compared: ${before.size}`);
    },
  },
  {
    name: "contract-down-restores",
    async run(db, ctx) {
      const beforeHashes = requireRetiredHashesBefore(ctx);
      const beforeExpressions = requireGeneratedExpressionsBefore(ctx);

      await leadsContractDropDown(db);
      await expectExpandedShape(db);
      expectSameHashes(beforeHashes, await readLeadRetiredHashes(db), "restored retired values");

      const restoredExpressions = await readGeneratedPriorityExpressions(db);
      requireGeneratedExpressions(restoredExpressions, "after contract down()");
      for (const column of GENERATED_PRIORITY_COLUMNS) {
        requireCondition(
          restoredExpressions.get(column) === beforeExpressions.get(column),
          `leads.${column} generation expression changed across contract down()`,
        );
      }
      await expectQuoteValidDaysCheck(db);
      console.log(`  restored hashes compared: ${beforeHashes.size}`);
    },
  },
  {
    name: "contract-up-again",
    async run(db, ctx) {
      const beforeHashes = requireRetiredHashesBefore(ctx);
      await leadsContractDropUp(db);
      await expectContractedShape(db);

      requireCondition(ctx.leadCountBefore !== null, "lead count was not recorded by the before gate");
      const archiveCount = await countArchiveRows(db);
      requireCondition(
        archiveCount === ctx.leadCountBefore,
        `archive row count after repeated up() is ${archiveCount}; expected ${ctx.leadCountBefore}`,
      );
      expectSameHashes(beforeHashes, await readArchiveRetiredHashes(db), "archive values after repeated up()");
      console.log(`  repeated-up archive rows: ${archiveCount}`);
    },
  },
  {
    name: "contract-preflight-refuses",
    async run(db) {
      await inRolledBackSavepoint(db, "contract_preflight_refuses", async () => {
        await leadsContractDropDown(db);
        await expectExpandedShape(db);
        await sql`create view public.verify_18d_preflight_refuses as select name from public.leads`.execute(db);
        await sql`savepoint contract_preflight_attempt`.execute(db);

        let refusal: string | null = null;
        try {
          await leadsContractDropUp(db);
        } catch (error) {
          refusal = error instanceof Error ? error.message : String(error);
        }
        requireCondition(refusal !== null, "contract up() did not refuse a view dependent on leads.name");
        await sql`rollback to savepoint contract_preflight_attempt`.execute(db);
        requireCondition(
          refusal.includes("verify_18d_preflight_refuses"),
          `preflight refusal did not name the dependent view: ${refusal}`,
        );
        requireCondition(refusal.includes("leads.name"), `preflight refusal did not name leads.name: ${refusal}`);
      });
    },
  },
  {
    name: "contract-delete-cascades",
    async run(db) {
      await inRolledBackSavepoint(db, "contract_delete_cascades", async () => {
        const candidate = (await sql<{ lead_id: string }>`
          select lead_row.id::text as lead_id
            from public.leads lead_row
            join public.leads_legacy_archive archive_row on archive_row.lead_id = lead_row.id
           where not exists (
             select 1
               from public.orders order_row
              where order_row.lead_id = lead_row.id
           )
             and not exists (
               select 1
                 from public.appointments appointment_row
                where appointment_row.lead_id = lead_row.id
             )
           order by lead_row.created_at desc, lead_row.id desc
           limit 1
        `.execute(db)).rows[0];

        if (!candidate) {
          console.log("  note: no lead without orders/appointments; cascade delete not exercised");
          return;
        }

        await sql`delete from public.leads where id = ${candidate.lead_id}::uuid`.execute(db);
        const remaining = (await sql<{ count: number }>`
          select count(*)::integer as count
            from public.leads_legacy_archive
           where lead_id = ${candidate.lead_id}::uuid
        `.execute(db)).rows[0];
        requireCondition(remaining?.count === 0, "archive row remained after deleting its lead");
        console.log("  cascade archive rows checked: 1");
      });
    },
  },
];

const CLOSING_GATES: Gate[] = [
  {
    name: "lead-count-unchanged",
    async run(db, ctx) {
      requireCondition(ctx.leadCountBefore !== null, "lead count was not recorded by the before gate");
      const after = await countLeads(db);
      requireCondition(after === ctx.leadCountBefore, `lead count changed: ${ctx.leadCountBefore} -> ${after}`);
    },
  },
];

const GATES: readonly Gate[] = [...EXPAND_GATES, ...CONTRACT_GATES, ...CLOSING_GATES];

async function verify(db: Kysely<unknown>): Promise<void> {
  const ctx: Context = {
    fixtureCustomer: null,
    leadCountBefore: null,
    retiredHashesBefore: null,
    generatedExpressionsBefore: null,
  };
  for (const gate of GATES) {
    currentGate = gate.name;
    await gate.run(db, ctx);
    console.log(`ok ${gate.name}`);
  }
}

async function main(): Promise<void> {
  const dbUrl = parseArgs(process.argv.slice(2));
  const host = new URL(dbUrl).hostname.toLowerCase();
  const target = host === "127.0.0.1" || host === "localhost" ? "LOCAL" : "PRODUCTION";
  console.log(`[target: ${target}]`);

  const db = new Kysely<unknown>({
    dialect: new PostgresDialect({
      pool: new Pool({ connectionString: dbUrl, max: 1 }),
    }),
  });

  let begun = false;
  try {
    await sql`begin`.execute(db);
    begun = true;
    await sql`set local lock_timeout = '2s'`.execute(db);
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
