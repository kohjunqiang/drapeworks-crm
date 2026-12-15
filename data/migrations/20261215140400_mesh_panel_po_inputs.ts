import { sql, type Kysely } from "kysely";

// Phase 19 run 1 — the eleven mesh-panel answers needed to manufacture a PO.
// Every column is nullable: null means not applicable or not yet chosen, and no
// existing panel is backfilled.
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("mesh_panels")
    .addColumn("top_track_install", "text")
    .addColumn("bottom_track_install", "text")
    .addColumn("top_track_concrete", "boolean")
    .addColumn("bottom_track_concrete", "boolean")
    .addColumn("has_support_frame", "boolean")
    .addColumn("frame_top_install", "text")
    .addColumn("frame_bottom_install", "text")
    .addColumn("frame_side_install", "text")
    .addColumn("track_width", "text")
    .addColumn("door_base", "text")
    .addColumn("is_inverted", "boolean")
    .execute();

  await sql`
    alter table public.mesh_panels
      add constraint mesh_panels_top_track_install_valid
      check (top_track_install in ('front', 'upward'))
  `.execute(db);
  await sql`
    alter table public.mesh_panels
      add constraint mesh_panels_bottom_track_install_valid
      check (bottom_track_install in ('front', 'downward'))
  `.execute(db);
  await sql`
    alter table public.mesh_panels
      add constraint mesh_panels_frame_top_install_valid
      check (frame_top_install in ('front', 'upward'))
  `.execute(db);
  await sql`
    alter table public.mesh_panels
      add constraint mesh_panels_frame_bottom_install_valid
      check (frame_bottom_install in ('front', 'downward'))
  `.execute(db);
  await sql`
    alter table public.mesh_panels
      add constraint mesh_panels_frame_side_install_valid
      check (frame_side_install in ('front', 'outward'))
  `.execute(db);
  await sql`
    alter table public.mesh_panels
      add constraint mesh_panels_track_width_valid
      check (track_width in ('narrow', 'wide'))
  `.execute(db);
  await sql`
    alter table public.mesh_panels
      add constraint mesh_panels_door_base_valid
      check (door_base in ('single', 'double'))
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`lock table public.mesh_panels in access exclusive mode`.execute(db);

  const inUse = await sql<{ in_use_count: number }>`
    select count(*) filter (
      where top_track_install is not null
        or bottom_track_install is not null
        or top_track_concrete is not null
        or bottom_track_concrete is not null
        or has_support_frame is not null
        or frame_top_install is not null
        or frame_bottom_install is not null
        or frame_side_install is not null
        or track_width is not null
        or door_base is not null
        or is_inverted is not null
    )::int as in_use_count
    from public.mesh_panels
  `.execute(db);
  const inUseCount = inUse.rows[0]?.in_use_count ?? 0;
  if (inUseCount !== 0) {
    throw new Error(
      `Refusing to drop mesh panel PO inputs because ${inUseCount} panels have answers`,
    );
  }

  await sql`
    alter table public.mesh_panels
      drop constraint if exists mesh_panels_top_track_install_valid,
      drop constraint if exists mesh_panels_bottom_track_install_valid,
      drop constraint if exists mesh_panels_frame_top_install_valid,
      drop constraint if exists mesh_panels_frame_bottom_install_valid,
      drop constraint if exists mesh_panels_frame_side_install_valid,
      drop constraint if exists mesh_panels_track_width_valid,
      drop constraint if exists mesh_panels_door_base_valid
  `.execute(db);

  await db.schema
    .alterTable("mesh_panels")
    .dropColumn("is_inverted")
    .dropColumn("door_base")
    .dropColumn("track_width")
    .dropColumn("frame_side_install")
    .dropColumn("frame_bottom_install")
    .dropColumn("frame_top_install")
    .dropColumn("has_support_frame")
    .dropColumn("bottom_track_concrete")
    .dropColumn("top_track_concrete")
    .dropColumn("bottom_track_install")
    .dropColumn("top_track_install")
    .execute();
}
