import { sql, type Kysely } from "kysely";

// Defence in depth for the isolated reminder-work tables. Application writes
// must go through authorized Server Actions, so authenticated API roles receive
// SELECT only and no insert/update/delete policies at all. Operational rows
// also hide lead/appointment work from ops, matching the existing queue split.
// The app role currently bypasses RLS as table owner; these policies document
// and constrain any future direct data path rather than replacing action guards.
const CONFIG_TABLES = [
  "reminder_work_settings",
  "reminder_work_milestone_defs",
  "reminder_work_profile_responsibilities",
] as const;

const ENTITY_TABLES = [
  "reminder_work_streams",
  "reminder_work_task_states",
  "reminder_work_evidence",
] as const;

const ORDER_TABLES = [
  "reminder_work_order_deposit_dates",
  "reminder_work_shipment_departures",
] as const;

const ALL_TABLES = [
  ...CONFIG_TABLES,
  ...ENTITY_TABLES,
  ...ORDER_TABLES,
  "reminder_work_task_reads",
  "reminder_work_audit_events",
] as const;

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const table of ALL_TABLES) {
    await sql`alter table ${sql.table(table)} enable row level security`.execute(db);
    await sql`revoke all on ${sql.table(table)} from anon, authenticated`.execute(db);
    await sql`grant select on ${sql.table(table)} to authenticated`.execute(db);
  }

  for (const table of CONFIG_TABLES) {
    await sql`
      create policy ${sql.ref(`${table}_select_authenticated`)} on ${sql.table(table)}
        for select to authenticated using (true)
    `.execute(db);
  }

  for (const table of ENTITY_TABLES) {
    await sql`
      create policy ${sql.ref(`${table}_select_permitted`)} on ${sql.table(table)}
        for select to authenticated
        using (entity_kind = 'order' or not public.is_ops())
    `.execute(db);
  }

  for (const table of ORDER_TABLES) {
    await sql`
      create policy ${sql.ref(`${table}_select_authenticated`)} on ${sql.table(table)}
        for select to authenticated using (true)
    `.execute(db);
  }

  // Read receipts are personal. They are still insert/update/delete-free for
  // API roles: Server Actions write them after re-deriving the live task.
  await sql`
    create policy reminder_work_task_reads_select_own
      on public.reminder_work_task_reads
      for select to authenticated using (user_id = auth.uid())
  `.execute(db);

  // Audit is append-only and operational. Null entity keys are configuration
  // events visible to every signed-in user; lead/appointment events are hidden
  // from ops just like the work rows they describe.
  await sql`
    create policy reminder_work_audit_events_select_permitted
      on public.reminder_work_audit_events
      for select to authenticated
      using (entity_kind is null or entity_kind = 'order' or not public.is_ops())
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop policy reminder_work_audit_events_select_permitted on public.reminder_work_audit_events`.execute(db);
  await sql`drop policy reminder_work_task_reads_select_own on public.reminder_work_task_reads`.execute(db);

  for (const table of ORDER_TABLES) {
    await sql`drop policy ${sql.ref(`${table}_select_authenticated`)} on ${sql.table(table)}`.execute(db);
  }
  for (const table of ENTITY_TABLES) {
    await sql`drop policy ${sql.ref(`${table}_select_permitted`)} on ${sql.table(table)}`.execute(db);
  }
  for (const table of CONFIG_TABLES) {
    await sql`drop policy ${sql.ref(`${table}_select_authenticated`)} on ${sql.table(table)}`.execute(db);
  }

  for (const table of ALL_TABLES) {
    await sql`revoke select on ${sql.table(table)} from authenticated`.execute(db);
    await sql`alter table ${sql.table(table)} disable row level security`.execute(db);
  }
}
