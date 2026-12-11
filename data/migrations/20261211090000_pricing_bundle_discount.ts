import { sql, type Kysely } from "kysely";

// Bundle is a second company-wide customer offer alongside Groupbuy. It starts
// at 20% and lives on the shared assumptions row so the calculator and the
// settings screen always read the same rate.
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("pricing_assumptions")
    .addColumn("bundle_discount_bps", "integer", (column) =>
      column.notNull().defaultTo(2000),
    )
    .execute();

  await sql`
    alter table public.pricing_assumptions
      add constraint pricing_assumptions_bundle_discount_bps_range
      check (bundle_discount_bps between 0 and 10000)
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table public.pricing_assumptions
      drop constraint if exists pricing_assumptions_bundle_discount_bps_range
  `.execute(db);

  await db.schema
    .alterTable("pricing_assumptions")
    .dropColumn("bundle_discount_bps")
    .execute();
}
