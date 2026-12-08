import { sql, type Kysely } from "kysely";

// Mesh customer pricing moves off the vendor's minimum area: a double draw on
// the categories that support it is instead charged as a percentage uplift on
// the measured area. The uplift is one editable assumption because it is a
// commercial lever, while the per-category switch keeps AirGuard and the 2-in-1
// products out of it. Vendor cost keeps using the existing per-leaf minimum —
// this migration only describes how the customer is charged.
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("pricing_assumptions")
    .addColumn("mesh_double_draw_uplift_bps", "integer", (column) =>
      column.notNull().defaultTo(6000),
    )
    .execute();

  await sql`
    alter table public.pricing_assumptions
      add constraint pricing_assumptions_mesh_double_draw_uplift_bps_range
      check (mesh_double_draw_uplift_bps between 0 and 100000)
  `.execute(db);

  await db.schema
    .alterTable("mesh_categories")
    .addColumn("double_draw_uplift", "boolean", (column) =>
      column.notNull().defaultTo(false),
    )
    .execute();

  // The two launch categories are part of the pricing decision, not seed data
  // an operator can repair later: if the catalogue does not contain exactly
  // these two verbatim names, the migration must fail rather than silently
  // rolling out a calculator that never uplifts a double draw.
  const flagged = await sql`
    update public.mesh_categories
    set double_draw_uplift = true
    where name in ('HomeGuard', 'MaxGuard')
  `.execute(db);

  if (Number(flagged.numAffectedRows ?? 0) !== 2) {
    throw new Error(
      `Expected to flag exactly HomeGuard and MaxGuard for the double-draw uplift; matched ${Number(
        flagged.numAffectedRows ?? 0,
      )} rows`,
    );
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("mesh_categories")
    .dropColumn("double_draw_uplift")
    .execute();
  await db.schema
    .alterTable("pricing_assumptions")
    .dropColumn("mesh_double_draw_uplift_bps")
    .execute();
}
