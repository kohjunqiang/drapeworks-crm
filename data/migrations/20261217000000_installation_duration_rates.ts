import { sql, type Kysely } from "kysely";

// Per-product installation duration rates. Capacity estimates need admin-editable
// minutes for each opening or mesh panel so scheduling can reflect the current
// crew workload without hard-coding catalogue assumptions.
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("installation_booking_settings")
    .addColumn("blind_minutes", "integer", (column) =>
      column.notNull().defaultTo(30),
    )
    .addColumn("single_minutes", "integer", (column) =>
      column.notNull().defaultTo(45),
    )
    .addColumn("double_minutes", "integer", (column) =>
      column.notNull().defaultTo(45),
    )
    .addColumn("mesh_minutes", "integer", (column) =>
      column.notNull().defaultTo(60),
    )
    .addColumn("track_only_minutes", "integer", (column) =>
      column.notNull().defaultTo(45),
    )
    .execute();

  await sql`
    alter table public.installation_booking_settings
      add constraint installation_booking_settings_blind_minutes_range
      check (blind_minutes between 15 and 480 and blind_minutes % 15 = 0);
    alter table public.installation_booking_settings
      add constraint installation_booking_settings_single_minutes_range
      check (single_minutes between 15 and 480 and single_minutes % 15 = 0);
    alter table public.installation_booking_settings
      add constraint installation_booking_settings_double_minutes_range
      check (double_minutes between 15 and 480 and double_minutes % 15 = 0);
    alter table public.installation_booking_settings
      add constraint installation_booking_settings_mesh_minutes_range
      check (mesh_minutes between 15 and 480 and mesh_minutes % 15 = 0);
    alter table public.installation_booking_settings
      add constraint installation_booking_settings_track_only_minutes_range
      check (track_only_minutes between 15 and 480 and track_only_minutes % 15 = 0)
  `.execute(db);

  // Keep the capacity reserved at booking time separate from the appointment
  // duration staff enter. Null retains the legacy rules for existing bookings.
  await db.schema
    .alterTable("fulfilment_arrangements")
    .addColumn("capacity_duration_mins", "integer")
    .execute();
  await db.schema
    .alterTable("fulfilment_arrangements")
    .addCheckConstraint(
      "fulfilment_arrangements_capacity_duration_mins_check",
      sql`capacity_duration_mins >= duration_mins`,
    )
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .alterTable("fulfilment_arrangements")
    .dropConstraint("fulfilment_arrangements_capacity_duration_mins_check")
    .execute();
  await db.schema
    .alterTable("fulfilment_arrangements")
    .dropColumn("capacity_duration_mins")
    .execute();

  await sql`
    alter table public.installation_booking_settings
      drop constraint if exists installation_booking_settings_track_only_minutes_range;
    alter table public.installation_booking_settings
      drop constraint if exists installation_booking_settings_mesh_minutes_range;
    alter table public.installation_booking_settings
      drop constraint if exists installation_booking_settings_double_minutes_range;
    alter table public.installation_booking_settings
      drop constraint if exists installation_booking_settings_single_minutes_range;
    alter table public.installation_booking_settings
      drop constraint if exists installation_booking_settings_blind_minutes_range
  `.execute(db);

  await db.schema
    .alterTable("installation_booking_settings")
    .dropColumn("blind_minutes")
    .dropColumn("single_minutes")
    .dropColumn("double_minutes")
    .dropColumn("mesh_minutes")
    .dropColumn("track_only_minutes")
    .execute();
}
