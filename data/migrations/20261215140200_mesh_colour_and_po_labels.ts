import { sql, type Kysely } from "kysely";

const meshColourLabels = [
  { name: "White", labelCn: "肌肤白 White" },
  { name: "Black", labelCn: "肌肤黑 Black" },
  { name: "Grey", labelCn: "金属灰 Grey" },
  { name: "Brown", labelCn: "金属咖啡 Bronze" },
] as const;

const meshPoLabels = [
  { key: "lock", labelCn: "双面锁，居中" },
  { key: "opening_double", labelCn: "对开 Double Draw" },
  { key: "opening_single_left", labelCn: "右锁 Single Left" },
  { key: "opening_single_right", labelCn: "左锁 Single Right" },
  { key: "window_inset_horizontal", labelCn: "框内 Inset Left/Right" },
  { key: "window_inset_vertical", labelCn: "框内 Inset Top/Bottom" },
  { key: "window_outset", labelCn: "框外 Outset" },
  { key: "track_narrow", labelCn: "窄边" },
  { key: "track_wide", labelCn: "宽边" },
  { key: "door_single", labelCn: "配纱窗底轨，单面" },
  { key: "door_double", labelCn: "配纱窗底轨，双面" },
  { key: "remarks_support_frame", labelCn: "带幅框" },
  { key: "remarks_no_support_frame", labelCn: "不带护栏" },
] as const;

type MeshColourLabelRow = {
  name: string;
  label_cn: string | null;
};

type MeshPoLabelRow = {
  key: string;
  label_cn: string;
};

// Phase 19 run 1 — Chinese colour wording and the fixed factory-facing label
// vocabulary. Label rows are questions with known answers, not user-generated
// content, so rollback may drop them only while they still match the seeds.
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("mesh_colours")
    .addColumn("label_cn", "text")
    .execute();

  let updatedColours = 0;
  const updateNamed = async (
    name: string,
    labelCn: string,
  ): Promise<void> => {
    const result = await sql`
      update public.mesh_colours
      set label_cn = ${labelCn}
      where name = ${name}
    `.execute(db);
    const affectedRows = Number(result.numAffectedRows ?? 0);
    if (affectedRows !== 1) {
      throw new Error(
        `Expected to update exactly one mesh colour named ${name}; matched ${affectedRows} rows`,
      );
    }
    updatedColours += affectedRows;
  };

  for (const colour of meshColourLabels) {
    await updateNamed(colour.name, colour.labelCn);
  }
  if (updatedColours !== meshColourLabels.length) {
    throw new Error(
      `Expected to label exactly four mesh colours; updated ${updatedColours} rows`,
    );
  }

  await db.schema
    .createTable("mesh_po_labels")
    .addColumn("key", "text", (column) => column.primaryKey())
    .addColumn("label_cn", "text", (column) => column.notNull())
    .addColumn("updated_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addCheckConstraint(
      "mesh_po_labels_key_known",
      sql`key in (
        'lock',
        'opening_double',
        'opening_single_left',
        'opening_single_right',
        'window_inset_horizontal',
        'window_inset_vertical',
        'window_outset',
        'track_narrow',
        'track_wide',
        'door_single',
        'door_double',
        'remarks_support_frame',
        'remarks_no_support_frame'
      )`,
    )
    .execute();

  await sql`
    insert into public.mesh_po_labels (key, label_cn) values
      ('lock', '双面锁，居中'),
      ('opening_double', '对开 Double Draw'),
      ('opening_single_left', '右锁 Single Left'),
      ('opening_single_right', '左锁 Single Right'),
      ('window_inset_horizontal', '框内 Inset Left/Right'),
      ('window_inset_vertical', '框内 Inset Top/Bottom'),
      ('window_outset', '框外 Outset'),
      ('track_narrow', '窄边'),
      ('track_wide', '宽边'),
      ('door_single', '配纱窗底轨，单面'),
      ('door_double', '配纱窗底轨，双面'),
      ('remarks_support_frame', '带幅框'),
      ('remarks_no_support_frame', '不带护栏')
  `.execute(db);

  await sql`
    create trigger mesh_po_labels_set_updated_at
      before update on public.mesh_po_labels
      for each row execute function public.set_updated_at()
  `.execute(db);

  await sql`alter table public.mesh_po_labels enable row level security`.execute(
    db,
  );
  await sql`
    create policy "mesh_po_labels_select_authenticated"
      on public.mesh_po_labels for select to authenticated using (true)
  `.execute(db);
  await sql`
    create policy "mesh_po_labels_insert_admin"
      on public.mesh_po_labels for insert to authenticated
      with check (public.is_admin())
  `.execute(db);
  await sql`
    create policy "mesh_po_labels_update_admin"
      on public.mesh_po_labels for update to authenticated
      using (public.is_admin()) with check (public.is_admin())
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    lock table public.mesh_colours, public.mesh_po_labels in access exclusive mode
  `.execute(db);

  const colourRows = await sql<MeshColourLabelRow>`
    select name, label_cn
    from public.mesh_colours
  `.execute(db);
  const editedColours = colourRows.rows.filter((row) => {
    const seed = meshColourLabels.find(
      (candidate) => candidate.name === row.name,
    );
    return seed
      ? row.label_cn !== seed.labelCn
      : row.label_cn !== null;
  });
  if (editedColours.length > 0) {
    throw new Error(
      `Refusing to drop edited mesh colour labels: ${editedColours
        .map((row) => row.name)
        .join(", ")}`,
    );
  }

  const labelRows = await sql<MeshPoLabelRow>`
    select key, label_cn
    from public.mesh_po_labels
  `.execute(db);
  const labelsMatchSeeds =
    labelRows.rows.length === meshPoLabels.length &&
    meshPoLabels.every((seed) => {
      const row = labelRows.rows.find((candidate) => candidate.key === seed.key);
      return row?.label_cn === seed.labelCn;
    });
  if (!labelsMatchSeeds) {
    throw new Error(
      "Refusing to drop mesh PO labels because the seeded labels have been edited",
    );
  }

  await db.schema.dropTable("mesh_po_labels").execute();
  await db.schema.alterTable("mesh_colours").dropColumn("label_cn").execute();
}
