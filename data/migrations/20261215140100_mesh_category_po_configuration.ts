import { sql, type Kysely } from "kysely";

type MeshCategoryPoSeed = {
  name: string;
  productLabel: string;
  modelCode: string;
  meshTypeCn: string;
  blindsCn: string;
  trackCn: string | null;
  doorCn: string | null;
  drillHoles: boolean;
  supportFrame: boolean;
  trackChoice: boolean;
  doorChoice: boolean;
  invert: boolean;
};

const meshCategoryPoSeeds: readonly MeshCategoryPoSeed[] = [
  {
    name: "AirGuard",
    productLabel: "AirGuard",
    modelCode: "YX25",
    meshTypeCn: "PET 宠物",
    blindsCn: "N/A",
    trackCn: "上下轨",
    doorCn: "N/A",
    drillHoles: true,
    supportFrame: true,
    trackChoice: false,
    doorChoice: false,
    invert: false,
  },
  {
    name: "HomeGuard",
    productLabel: "HomeGuard",
    modelCode: "纱门66",
    meshTypeCn: "PET 宠物",
    blindsCn: "N/A",
    trackCn: "上下轨",
    doorCn: "配纱门下轨",
    drillHoles: true,
    supportFrame: false,
    trackChoice: false,
    doorChoice: false,
    invert: false,
  },
  {
    name: "MaxGuard",
    productLabel: "MaxGuard",
    modelCode: "HM6812FW",
    meshTypeCn: "GDF强力丝",
    blindsCn: "N/A",
    trackCn: "窄边",
    doorCn: null,
    drillHoles: false,
    supportFrame: false,
    trackChoice: false,
    doorChoice: true,
    invert: false,
  },
  {
    name: "MaxGuard 2-in-1 MeshBlind",
    productLabel: "MaxGuard 2-in-1",
    modelCode: "HM7812FZ",
    meshTypeCn: "GDF强力丝",
    blindsCn: "TBD",
    trackCn: null,
    doorCn: null,
    drillHoles: false,
    supportFrame: false,
    trackChoice: true,
    doorChoice: true,
    invert: true,
  },
];

type MeshCategoryPoRow = {
  name: string;
  po_product_label: string | null;
  po_model_code: string | null;
  po_mesh_type_cn: string | null;
  po_blinds_cn: string | null;
  po_track_cn: string | null;
  po_door_cn: string | null;
  drill_holes: boolean;
  allows_support_frame: boolean;
  allows_track_choice: boolean;
  allows_door_choice: boolean;
  allows_invert: boolean;
};

const rowMatchesSeed = (
  row: MeshCategoryPoRow,
  seed: MeshCategoryPoSeed,
): boolean =>
  row.po_product_label === seed.productLabel &&
  row.po_model_code === seed.modelCode &&
  row.po_mesh_type_cn === seed.meshTypeCn &&
  row.po_blinds_cn === seed.blindsCn &&
  row.po_track_cn === seed.trackCn &&
  row.po_door_cn === seed.doorCn &&
  row.drill_holes === seed.drillHoles &&
  row.allows_support_frame === seed.supportFrame &&
  row.allows_track_choice === seed.trackChoice &&
  row.allows_door_choice === seed.doorChoice &&
  row.allows_invert === seed.invert;

const rowIsUnconfigured = (row: MeshCategoryPoRow): boolean =>
  row.po_product_label === null &&
  row.po_model_code === null &&
  row.po_mesh_type_cn === null &&
  row.po_blinds_cn === null &&
  row.po_track_cn === null &&
  row.po_door_cn === null &&
  row.drill_holes === false &&
  row.allows_support_frame === false &&
  row.allows_track_choice === false &&
  row.allows_door_choice === false &&
  row.allows_invert === false;

// Phase 19 run 1 — factory-facing mesh wording and capability flags. Seeds are
// keyed by exact category name because these categories are admin-editable
// configuration rather than a hard-coded product enum. Inactive categories keep
// the unconfigured defaults.
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("mesh_categories")
    .addColumn("po_product_label", "text")
    .addColumn("po_model_code", "text")
    .addColumn("po_mesh_type_cn", "text")
    .addColumn("po_blinds_cn", "text")
    .addColumn("po_track_cn", "text")
    .addColumn("po_door_cn", "text")
    .addColumn("drill_holes", "boolean", (column) =>
      column.notNull().defaultTo(false),
    )
    .addColumn("allows_support_frame", "boolean", (column) =>
      column.notNull().defaultTo(false),
    )
    .addColumn("allows_track_choice", "boolean", (column) =>
      column.notNull().defaultTo(false),
    )
    .addColumn("allows_door_choice", "boolean", (column) =>
      column.notNull().defaultTo(false),
    )
    .addColumn("allows_invert", "boolean", (column) =>
      column.notNull().defaultTo(false),
    )
    .execute();

  await sql`
    alter table public.mesh_categories
      add constraint mesh_categories_track_source
      check (po_product_label is null or allows_track_choice = (po_track_cn is null))
  `.execute(db);
  await sql`
    alter table public.mesh_categories
      add constraint mesh_categories_door_source
      check (po_product_label is null or allows_door_choice = (po_door_cn is null))
  `.execute(db);
  await sql`
    alter table public.mesh_categories
      add constraint mesh_categories_frame_needs_drill
      check (not allows_support_frame or drill_holes)
  `.execute(db);

  let updatedRows = 0;
  const updateNamed = async (seed: MeshCategoryPoSeed): Promise<void> => {
    const result = await sql`
      update public.mesh_categories
      set
        po_product_label = ${seed.productLabel},
        po_model_code = ${seed.modelCode},
        po_mesh_type_cn = ${seed.meshTypeCn},
        po_blinds_cn = ${seed.blindsCn},
        po_track_cn = ${seed.trackCn},
        po_door_cn = ${seed.doorCn},
        drill_holes = ${seed.drillHoles},
        allows_support_frame = ${seed.supportFrame},
        allows_track_choice = ${seed.trackChoice},
        allows_door_choice = ${seed.doorChoice},
        allows_invert = ${seed.invert}
      where name = ${seed.name}
    `.execute(db);
    const affectedRows = Number(result.numAffectedRows ?? 0);
    if (affectedRows !== 1) {
      throw new Error(
        `Expected to update exactly one mesh category named ${seed.name}; matched ${affectedRows} rows`,
      );
    }
    updatedRows += affectedRows;
  };

  for (const seed of meshCategoryPoSeeds) {
    await updateNamed(seed);
  }
  if (updatedRows !== meshCategoryPoSeeds.length) {
    throw new Error(
      `Expected to configure exactly four mesh categories; updated ${updatedRows} rows`,
    );
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`lock table public.mesh_categories in access exclusive mode`.execute(
    db,
  );

  const rows = await sql<MeshCategoryPoRow>`
    select
      name,
      po_product_label,
      po_model_code,
      po_mesh_type_cn,
      po_blinds_cn,
      po_track_cn,
      po_door_cn,
      drill_holes,
      allows_support_frame,
      allows_track_choice,
      allows_door_choice,
      allows_invert
    from public.mesh_categories
  `.execute(db);

  const editedRows = rows.rows.filter((row) => {
    const seed = meshCategoryPoSeeds.find(
      (candidate) => candidate.name === row.name,
    );
    return seed ? !rowMatchesSeed(row, seed) : !rowIsUnconfigured(row);
  });
  if (editedRows.length > 0) {
    throw new Error(
      `Refusing to drop edited mesh PO category configuration: ${editedRows
        .map((row) => row.name)
        .join(", ")}`,
    );
  }

  await sql`
    alter table public.mesh_categories
      drop constraint if exists mesh_categories_track_source,
      drop constraint if exists mesh_categories_door_source,
      drop constraint if exists mesh_categories_frame_needs_drill
  `.execute(db);

  await db.schema
    .alterTable("mesh_categories")
    .dropColumn("allows_invert")
    .dropColumn("allows_door_choice")
    .dropColumn("allows_track_choice")
    .dropColumn("allows_support_frame")
    .dropColumn("drill_holes")
    .dropColumn("po_door_cn")
    .dropColumn("po_track_cn")
    .dropColumn("po_blinds_cn")
    .dropColumn("po_mesh_type_cn")
    .dropColumn("po_model_code")
    .dropColumn("po_product_label")
    .execute();
}
