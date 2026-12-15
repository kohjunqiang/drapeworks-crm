import { sql, type Kysely } from "kysely";

const meshBlindCategoryName = "MaxGuard 2-in-1 MeshBlind";

// Phase 19 — MaxGuard 2-in-1 MeshBlind panels choose one factory blind code.
// Existing panels stay null; the category flag records which catalogue line
// requires the choice while po_blinds_cn remains as originally seeded.
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("mesh_panels")
    .addColumn("blind_code", "text")
    .execute();

  await sql`
    alter table public.mesh_panels
      add constraint mesh_panels_blind_code_valid
      check (
        blind_code in (
          'NF-0107',
          'LV03-0107',
          'LV03-0101',
          'NF-0101',
          'NF-0105',
          'LV03-0105',
          'LV03-0404',
          'NF-0404'
        )
      )
  `.execute(db);

  await db.schema
    .alterTable("mesh_categories")
    .addColumn("po_requires_blind_choice", "boolean", (column) =>
      column.notNull().defaultTo(false),
    )
    .execute();

  const result = await sql`
    update public.mesh_categories
    set po_requires_blind_choice = true
    where name = ${meshBlindCategoryName}
  `.execute(db);
  const affectedRows = Number(result.numAffectedRows ?? 0);
  if (affectedRows !== 1) {
    throw new Error(
      `Expected to enable blind choice for exactly one mesh category named ${meshBlindCategoryName}; matched ${affectedRows} rows`,
    );
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    lock table public.mesh_categories, public.mesh_panels in access exclusive mode
  `.execute(db);

  const panelChoices = await sql<{ choice_count: number }>`
    select count(*) filter (where blind_code is not null)::int as choice_count
    from public.mesh_panels
  `.execute(db);
  const choiceCount = panelChoices.rows[0]?.choice_count ?? 0;
  if (choiceCount !== 0) {
    throw new Error(
      `Refusing to drop mesh panel blind choices because ${choiceCount} panels have a blind_code`,
    );
  }

  const categoryFlags = await sql<{
    target_count: number;
    target_enabled_count: number;
    enabled_count: number;
  }>`
    select
      count(*) filter (where name = ${meshBlindCategoryName})::int as target_count,
      count(*) filter (
        where name = ${meshBlindCategoryName} and po_requires_blind_choice
      )::int as target_enabled_count,
      count(*) filter (where po_requires_blind_choice)::int as enabled_count
    from public.mesh_categories
  `.execute(db);
  const flags = categoryFlags.rows[0];
  const targetCount = flags?.target_count ?? 0;
  const targetEnabledCount = flags?.target_enabled_count ?? 0;
  const enabledCount = flags?.enabled_count ?? 0;
  if (targetCount !== 1 || targetEnabledCount !== 1 || enabledCount !== 1) {
    throw new Error(
      `Refusing to drop mesh blind-choice configuration because the seeded flags changed: target rows ${targetCount}, enabled target rows ${targetEnabledCount}, enabled rows ${enabledCount}`,
    );
  }

  await sql`
    alter table public.mesh_panels
      drop constraint if exists mesh_panels_blind_code_valid
  `.execute(db);

  await db.schema
    .alterTable("mesh_panels")
    .dropColumn("blind_code")
    .execute();
  await db.schema
    .alterTable("mesh_categories")
    .dropColumn("po_requires_blind_choice")
    .execute();
}
