import { sql, type Kysely } from "kysely";

type DrillSettingsRow = {
  mesh_drill_edge_mm: number;
  mesh_drill_spacing_mm: number;
};

type InsetAllowanceRow = {
  product_line: string;
  mfg_inset_deduction_cm: number | null;
};

// Phase 19 run 1 — drill-hole spacing settings and the manufacturing inset
// deduction for mesh. The inset deduction is a length in centimetres and is
// separate from mesh_systems.inset_deduction_mm, which remains the form's track
// clearance calculation.
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("procurement_settings")
    .addColumn("mesh_drill_edge_mm", "integer", (column) =>
      column.notNull().defaultTo(300),
    )
    .addColumn("mesh_drill_spacing_mm", "integer", (column) =>
      column.notNull().defaultTo(600),
    )
    .execute();

  await sql`
    alter table public.procurement_settings
      add constraint procurement_settings_mesh_drill_edge_mm_positive
      check (mesh_drill_edge_mm > 0)
  `.execute(db);
  await sql`
    alter table public.procurement_settings
      add constraint procurement_settings_mesh_drill_spacing_mm_positive
      check (mesh_drill_spacing_mm > 0)
  `.execute(db);

  await db.schema
    .alterTable("manufacture_allowances")
    .addColumn("mfg_inset_deduction_cm", "double precision")
    .execute();

  const result = await sql`
    update public.manufacture_allowances
    set mfg_inset_deduction_cm = 1.5
    where product_line = 'mesh'
  `.execute(db);
  const affectedRows = Number(result.numAffectedRows ?? 0);
  if (affectedRows !== 1) {
    throw new Error(
      `Expected to update exactly one manufacture allowance for product_line mesh; matched ${affectedRows} rows`,
    );
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    lock table public.procurement_settings, public.manufacture_allowances in access exclusive mode
  `.execute(db);

  const settingsRows = await sql<DrillSettingsRow>`
    select mesh_drill_edge_mm, mesh_drill_spacing_mm
    from public.procurement_settings
  `.execute(db);
  const editedSettings = settingsRows.rows.filter(
    (row) =>
      row.mesh_drill_edge_mm !== 300 || row.mesh_drill_spacing_mm !== 600,
  );
  if (editedSettings.length > 0) {
    throw new Error(
      "Refusing to drop edited mesh drill settings in procurement_settings",
    );
  }

  const allowanceRows = await sql<InsetAllowanceRow>`
    select product_line, mfg_inset_deduction_cm
    from public.manufacture_allowances
  `.execute(db);
  const meshRow = allowanceRows.rows.find(
    (row) => row.product_line === "mesh",
  );
  const nonMeshConfiguredRows = allowanceRows.rows.filter(
    (row) =>
      row.product_line !== "mesh" && row.mfg_inset_deduction_cm !== null,
  );
  if (
    meshRow?.mfg_inset_deduction_cm !== 1.5 ||
    nonMeshConfiguredRows.length > 0
  ) {
    throw new Error(
      "Refusing to drop edited mesh inset manufacturing allowance settings",
    );
  }

  await sql`
    alter table public.procurement_settings
      drop constraint if exists procurement_settings_mesh_drill_edge_mm_positive,
      drop constraint if exists procurement_settings_mesh_drill_spacing_mm_positive
  `.execute(db);

  await db.schema
    .alterTable("manufacture_allowances")
    .dropColumn("mfg_inset_deduction_cm")
    .execute();

  await db.schema
    .alterTable("procurement_settings")
    .dropColumn("mesh_drill_spacing_mm")
    .dropColumn("mesh_drill_edge_mm")
    .execute();
}
