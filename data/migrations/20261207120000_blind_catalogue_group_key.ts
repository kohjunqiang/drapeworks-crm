import { sql, type Kysely } from "kysely";

// Blind catalogue groups are a selection/catalogue identity independent of
// curtain_series, which remains the pricing/vendor entity. Nullable so the
// migration can roll out before the explicit catalogue refresh assigns keys;
// pre-refresh rows keep their legacy physical-series grouping in application
// code. No CHECK constraint: the keyspace is manifest-owned and historical
// keys must remain readable after future catalogue refreshes.
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("curtain_types")
    .addColumn("catalogue_group_key", "text")
    .execute();

  await sql`
    create index curtain_types_catalogue_group_key_idx
      on public.curtain_types (catalogue_group_key)
      where catalogue_group_key is not null
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop index if exists public.curtain_types_catalogue_group_key_idx`.execute(db);
  await db.schema
    .alterTable("curtain_types")
    .dropColumn("catalogue_group_key")
    .execute();
}
