import { sql, type Kysely } from "kysely";

// Singleton policy for customer-initiated installation scheduling. The CRM has
// no customer booking endpoint yet; this table persists only the global notice
// period so future customer checks and staff preview read one authoritative
// value. The default is two full calendar days.
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("installation_booking_settings")
    .addColumn("singleton", "boolean", (column) =>
      column.primaryKey().defaultTo(true),
    )
    .addColumn("customer_notice_days", "integer", (column) =>
      column.notNull().defaultTo(2),
    )
    .addColumn("version", "integer", (column) =>
      column.notNull().defaultTo(0),
    )
    .addColumn("updated_by", "uuid", (column) =>
      column.references("profiles.id").onDelete("set null"),
    )
    .addColumn("created_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addCheckConstraint(
      "installation_booking_settings_singleton",
      sql`singleton = true`,
    )
    .addCheckConstraint(
      "installation_booking_settings_notice_range",
      sql`customer_notice_days between 0 and 365`,
    )
    .addCheckConstraint(
      "installation_booking_settings_version_nonnegative",
      sql`version >= 0`,
    )
    .execute();

  await sql`
    create trigger installation_booking_settings_set_updated_at
      before update on public.installation_booking_settings
      for each row execute function public.set_updated_at()
  `.execute(db);

  await sql`
    insert into public.installation_booking_settings (
      singleton, customer_notice_days, version, updated_by
    ) values (true, 2, 0, null)
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("installation_booking_settings").execute();
}
