import { sql, type Kysely } from "kysely";

// Consultants need a calculator worksheet attached to an appointment without
// turning it into an order or quotation; this table stores that priced draft.
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("appointment_estimates")
    .addColumn("id", "uuid", (column) =>
      column.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("appointment_id", "uuid", (column) =>
      column.notNull().unique().references("appointments.id").onDelete("restrict"),
    )
    .addColumn("worksheet", "jsonb", (column) => column.notNull())
    .addColumn("calculated_price_cents", "integer", (column) => column.notNull())
    .addColumn("final_price_cents", "integer", (column) => column.notNull())
    .addColumn("net_cost_cents", "integer", (column) => column.notNull())
    .addColumn("margin_bps", "integer", (column) => column.notNull())
    .addColumn("revision", "integer", (column) => column.notNull().defaultTo(1))
    .addColumn("archived_at", "timestamptz")
    .addColumn("created_by", "uuid", (column) =>
      column.notNull().references("profiles.id"),
    )
    .addColumn("updated_by", "uuid", (column) =>
      column.notNull().references("profiles.id"),
    )
    .addColumn("created_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addCheckConstraint(
      "appointment_estimates_worksheet_object",
      sql`jsonb_typeof(worksheet) = 'object'`,
    )
    .addCheckConstraint(
      "appointment_estimates_calculated_nonnegative",
      sql`calculated_price_cents >= 0`,
    )
    .addCheckConstraint(
      "appointment_estimates_final_positive",
      sql`final_price_cents > 0`,
    )
    .addCheckConstraint(
      "appointment_estimates_net_cost_nonnegative",
      sql`net_cost_cents >= 0`,
    )
    .execute();

  await sql`
    create trigger appointment_estimates_set_updated_at
      before update on public.appointment_estimates
      for each row execute function public.set_updated_at()
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("appointment_estimates").execute();
}
