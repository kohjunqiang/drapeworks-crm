import { sql, type Kysely } from "kysely";

// Mesh draw rules move off the one global double-draw uplift and onto each
// category: its own customer surcharge, width limits, over-limit behaviour,
// and whether it can be used for a sliding door or an L shape. Existing panels
// are grandfathered so the five already-saved over-width AirGuard panels can be
// re-saved unchanged, while any edit to their shape brings them under the new
// rules.
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("mesh_categories")
    .addColumn("double_draw_surcharge_bps", "integer", (column) =>
      column.notNull().defaultTo(0),
    )
    .addColumn("single_draw_max_cm", "integer")
    .addColumn("double_draw_max_cm", "integer")
    .addColumn("over_limit_action", "text", (column) =>
      column.notNull().defaultTo("block"),
    )
    .addColumn("allows_sliding_door", "boolean", (column) =>
      column.notNull().defaultTo(true),
    )
    .addColumn("allows_l_shape", "boolean", (column) =>
      column.notNull().defaultTo(true),
    )
    .execute();

  await sql`
    alter table public.mesh_categories
      add constraint mesh_categories_double_draw_surcharge_bps_range
      check (double_draw_surcharge_bps between 0 and 100000)
  `.execute(db);
  await sql`
    alter table public.mesh_categories
      add constraint mesh_categories_single_draw_max_cm_positive
      check (single_draw_max_cm is null or single_draw_max_cm > 0)
  `.execute(db);
  await sql`
    alter table public.mesh_categories
      add constraint mesh_categories_double_draw_max_cm_positive
      check (double_draw_max_cm is null or double_draw_max_cm > 0)
  `.execute(db);
  await sql`
    alter table public.mesh_categories
      add constraint mesh_categories_over_limit_action_valid
      check (over_limit_action in ('block', 'warn'))
  `.execute(db);
  await sql`
    alter table public.mesh_categories
      add constraint mesh_categories_double_draw_max_gte_single
      check (
        double_draw_max_cm is null
        or single_draw_max_cm is null
        or double_draw_max_cm >= single_draw_max_cm
      )
  `.execute(db);

  // Move the uplift to the categories that already carry it. The global column
  // stays in place for the old deploy, but new code must never read it again.
  await sql`
    update public.mesh_categories
    set double_draw_surcharge_bps = (
      select mesh_double_draw_uplift_bps
      from public.pricing_assumptions
      where singleton = true
    )
    where double_draw_uplift
  `.execute(db);

  const surchargeAudit = await sql<{
    homeguard_bps: number | null;
    maxguard_bps: number | null;
    other_nonzero: number;
  }>`
    select
      max(double_draw_surcharge_bps) filter (where name = 'HomeGuard') as homeguard_bps,
      max(double_draw_surcharge_bps) filter (where name = 'MaxGuard') as maxguard_bps,
      count(*) filter (where name not in ('HomeGuard', 'MaxGuard') and double_draw_surcharge_bps <> 0)::int as other_nonzero
    from public.mesh_categories
  `.execute(db);
  const audit = surchargeAudit.rows[0];
  if (
    audit?.homeguard_bps !== 6000 ||
    audit?.maxguard_bps !== 6000 ||
    audit.other_nonzero !== 0
  ) {
    throw new Error(
      `Mesh surcharge backfill mismatch: HomeGuard=${String(audit?.homeguard_bps)}, MaxGuard=${String(audit?.maxguard_bps)}, other non-zero rows=${String(audit?.other_nonzero)}`,
    );
  }

  // mesh_categories_name_unique on lower(name) already makes these exact names
  // unique. Treat anything else as a rollout-stopper: a missed or duplicated
  // category must not silently deploy the wrong commercial rules.
  const updateNamed = async (
    name: string,
    values: {
      single: number | null;
      double: number | null;
      action: "block" | "warn";
      slidingDoor: boolean;
      lShape: boolean;
    },
  ) => {
    const result = await sql`
      update public.mesh_categories
      set
        single_draw_max_cm = ${values.single},
        double_draw_max_cm = ${values.double},
        over_limit_action = ${values.action},
        allows_sliding_door = ${values.slidingDoor},
        allows_l_shape = ${values.lShape}
      where name = ${name}
    `.execute(db);
    if (Number(result.numAffectedRows ?? 0) !== 1) {
      throw new Error(
        `Expected to update exactly one mesh category named ${name}; matched ${Number(result.numAffectedRows ?? 0)} rows`,
      );
    }
  };

  await updateNamed("AirGuard", {
    single: 150,
    double: 300,
    action: "block",
    slidingDoor: false,
    lShape: false,
  });
  await updateNamed("HomeGuard", {
    single: 300,
    double: 600,
    action: "block",
    slidingDoor: true,
    lShape: true,
  });
  await updateNamed("MaxGuard", {
    single: 300,
    double: 600,
    action: "warn",
    slidingDoor: true,
    lShape: true,
  });

  await db.schema
    .alterTable("mesh_panels")
    .addColumn("opening_type", "text", (column) =>
      column.notNull().defaultTo("window"),
    )
    .addColumn("is_l_shape", "boolean", (column) =>
      column.notNull().defaultTo(false),
    )
    .addColumn("draw_rules_exempt", "boolean", (column) =>
      column.notNull().defaultTo(false),
    )
    .execute();

  await sql`
    alter table public.mesh_panels
      add constraint mesh_panels_opening_type_valid
      check (opening_type in ('window', 'sliding_door'))
  `.execute(db);

  // Every row that existed before the rule rollout is grandfathered once. New
  // rows keep the false default, and editing a grandfathered panel's shape is
  // what removes the exemption in the order-save action.
  await sql`
    update public.mesh_panels
    set draw_rules_exempt = true
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table public.mesh_panels
      drop constraint if exists mesh_panels_opening_type_valid
  `.execute(db);
  await sql`
    alter table public.mesh_categories
      drop constraint if exists mesh_categories_double_draw_surcharge_bps_range,
      drop constraint if exists mesh_categories_single_draw_max_cm_positive,
      drop constraint if exists mesh_categories_double_draw_max_cm_positive,
      drop constraint if exists mesh_categories_over_limit_action_valid,
      drop constraint if exists mesh_categories_double_draw_max_gte_single
  `.execute(db);

  await db.schema
    .alterTable("mesh_panels")
    .dropColumn("draw_rules_exempt")
    .dropColumn("is_l_shape")
    .dropColumn("opening_type")
    .execute();

  await db.schema
    .alterTable("mesh_categories")
    .dropColumn("allows_l_shape")
    .dropColumn("allows_sliding_door")
    .dropColumn("over_limit_action")
    .dropColumn("double_draw_max_cm")
    .dropColumn("single_draw_max_cm")
    .dropColumn("double_draw_surcharge_bps")
    .execute();
}
