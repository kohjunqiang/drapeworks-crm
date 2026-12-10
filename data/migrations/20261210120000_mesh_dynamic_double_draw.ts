import { sql, type Kysely } from "kysely";

// Mesh double-draw pricing becomes dynamic and per-window. Each category gets
// an explicit enable flag plus the two commercial knobs the calculation needs;
// zero values are valid inputs and must never be used as the off switch. Air
// freight also gains a separate mesh cap so large mesh jobs are not squeezed
// into the curtain parcel cap.
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("mesh_categories")
    .addColumn("double_draw_dynamic_enabled", "boolean", (column) =>
      column.notNull().defaultTo(false),
    )
    .addColumn("double_draw_min_surcharge_bps", "integer", (column) =>
      column.notNull().defaultTo(1000),
    )
    .addColumn("double_draw_margin_step_bps", "integer", (column) =>
      column.notNull().defaultTo(100),
    )
    .execute();

  await sql`
    alter table public.mesh_categories
      add constraint mesh_categories_double_draw_min_surcharge_bps_range
      check (double_draw_min_surcharge_bps between 0 and 100000)
  `.execute(db);
  await sql`
    alter table public.mesh_categories
      add constraint mesh_categories_double_draw_margin_step_bps_range
      check (double_draw_margin_step_bps between 0 and 5000)
  `.execute(db);

  // mesh_categories_name_unique on lower(name) already makes these names
  // unique case-insensitively. Still assert the row count: a missing category
  // is a rollout-stopper, not something the migration may silently skip.
  const enableDynamic = async (name: string) => {
    const result = await sql`
      update public.mesh_categories
      set
        double_draw_dynamic_enabled = true,
        double_draw_min_surcharge_bps = 1000,
        double_draw_margin_step_bps = 100
      where lower(name) = ${name.toLowerCase()}
    `.execute(db);
    if (Number(result.numAffectedRows ?? 0) !== 1) {
      throw new Error(
        `Expected to enable dynamic double draw on exactly one mesh category named ${name}; matched ${Number(result.numAffectedRows ?? 0)} rows`,
      );
    }
  };

  await enableDynamic("HomeGuard");
  await enableDynamic("MaxGuard");

  await db.schema
    .alterTable("pricing_assumptions")
    .addColumn("mesh_air_freight_cap_rmb_cents", "integer", (column) =>
      column.notNull().defaultTo(400000),
    )
    .execute();

  await sql`
    alter table public.pricing_assumptions
      add constraint pricing_assumptions_mesh_air_freight_cap_nonnegative
      check (mesh_air_freight_cap_rmb_cents >= 0)
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table public.pricing_assumptions
      drop constraint if exists pricing_assumptions_mesh_air_freight_cap_nonnegative
  `.execute(db);
  await sql`
    alter table public.mesh_categories
      drop constraint if exists mesh_categories_double_draw_min_surcharge_bps_range,
      drop constraint if exists mesh_categories_double_draw_margin_step_bps_range
  `.execute(db);

  await db.schema
    .alterTable("pricing_assumptions")
    .dropColumn("mesh_air_freight_cap_rmb_cents")
    .execute();

  await db.schema
    .alterTable("mesh_categories")
    .dropColumn("double_draw_margin_step_bps")
    .dropColumn("double_draw_min_surcharge_bps")
    .dropColumn("double_draw_dynamic_enabled")
    .execute();
}
