import { sql, type Kysely } from "kysely";

// Scheduling state that cannot be derived safely: crew identity and PIN hashes,
// submitted shift availability, revocable portal links, server-issued portal
// sessions, and persistent exception queues. Portal secrets are stored only as
// hashes. Links and tasks are never hard-deleted in normal use; revocation and
// resolution preserve the operational history.
// Customer links and tasks follow their order through the existing confirmed
// admin deletion, just like its fulfilment history. Sessions follow their link.
export async function up(db: Kysely<unknown>): Promise<void> {
  await db.schema
    .createTable("installation_crews")
    .addColumn("id", "uuid", (column) =>
      column.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("name", "text", (column) => column.notNull())
    .addColumn("active", "boolean", (column) =>
      column.notNull().defaultTo(true),
    )
    .addColumn("pin_hashes", sql`text[]`, (column) =>
      column.notNull().defaultTo(sql`'{}'::text[]`),
    )
    .execute();

  await db.schema
    .createTable("installation_shifts")
    .addColumn("crew_id", "uuid", (column) =>
      column.notNull().references("installation_crews.id").onDelete("restrict"),
    )
    .addColumn("date", "date", (column) => column.notNull())
    .addColumn("session", "text", (column) => column.notNull())
    .addColumn("available", "boolean", (column) => column.notNull())
    .addColumn("updated_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addPrimaryKeyConstraint("installation_shifts_pkey", [
      "crew_id",
      "date",
      "session",
    ])
    .addCheckConstraint(
      "installation_shifts_session_known",
      sql`session in ('am', 'pm')`,
    )
    .execute();

  await sql`
    create trigger installation_shifts_set_updated_at
      before update on public.installation_shifts
      for each row execute function public.set_updated_at()
  `.execute(db);

  await db.schema
    .createTable("installation_links")
    .addColumn("id", "uuid", (column) =>
      column.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("kind", "text", (column) => column.notNull())
    .addColumn("crew_id", "uuid", (column) =>
      column.notNull().references("installation_crews.id").onDelete("restrict"),
    )
    .addColumn("order_id", "uuid", (column) =>
      column.references("orders.id").onDelete("cascade"),
    )
    .addColumn("token", "uuid", (column) =>
      column.notNull().unique().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("created_by", "uuid", (column) =>
      column.notNull().references("profiles.id").onDelete("restrict"),
    )
    .addColumn("created_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addColumn("expires_at", "timestamptz", (column) => column.notNull())
    .addColumn("revoked_at", "timestamptz")
    .addColumn("failed_attempts", "integer", (column) =>
      column.notNull().defaultTo(0),
    )
    .addColumn("locked_until", "timestamptz")
    .addCheckConstraint(
      "installation_links_kind_known",
      sql`kind in ('crew', 'customer')`,
    )
    .addCheckConstraint(
      "installation_links_kind_target_shape",
      sql`(kind = 'crew' and order_id is null) or (kind = 'customer' and order_id is not null)`,
    )
    .addCheckConstraint(
      "installation_links_failed_attempts_nonnegative",
      sql`failed_attempts >= 0`,
    )
    .execute();

  await sql`
    create unique index installation_links_one_active_crew_unique
      on public.installation_links (crew_id)
      where revoked_at is null and kind = 'crew';
    create unique index installation_links_one_active_customer_unique
      on public.installation_links (order_id)
      where revoked_at is null and kind = 'customer';
    create index installation_links_crew_idx
      on public.installation_links (crew_id);
    create index installation_links_order_idx
      on public.installation_links (order_id)
      where order_id is not null;
    create index installation_links_created_by_idx
      on public.installation_links (created_by);
    create index installation_links_active_expiry_idx
      on public.installation_links (expires_at)
      where revoked_at is null
  `.execute(db);

  await db.schema
    .createTable("installation_sessions")
    .addColumn("id", "uuid", (column) =>
      column.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("link_id", "uuid", (column) =>
      column.notNull().references("installation_links.id").onDelete("cascade"),
    )
    .addColumn("secret_hash", "text", (column) =>
      column.notNull().unique(),
    )
    .addColumn("identity_hash", "text", (column) => column.notNull())
    .addColumn("expires_at", "timestamptz", (column) => column.notNull())
    .execute();

  await sql`
    create index installation_sessions_link_idx
      on public.installation_sessions (link_id);
    create index installation_sessions_expiry_idx
      on public.installation_sessions (expires_at)
  `.execute(db);

  await db.schema
    .createTable("installation_tasks")
    .addColumn("id", "uuid", (column) =>
      column.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("order_id", "uuid", (column) =>
      column.notNull().references("orders.id").onDelete("cascade"),
    )
    .addColumn("kind", "text", (column) => column.notNull())
    .addColumn("owner", "text", (column) => column.notNull())
    .addColumn("note", "text", (column) => column.notNull().defaultTo(""))
    .addColumn("created_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addColumn("resolved_at", "timestamptz")
    .addColumn("resolved_by", "uuid", (column) =>
      column.references("profiles.id").onDelete("set null"),
    )
    .addCheckConstraint(
      "installation_tasks_kind_known",
      sql`kind in ('shortage', 'preferences', 'reschedule', 'hanging')`,
    )
    .addCheckConstraint(
      "installation_tasks_owner_known",
      sql`owner in ('ops', 'jason')`,
    )
    .execute();

  await sql`
    create unique index installation_tasks_one_unresolved_per_order_kind
      on public.installation_tasks (order_id, kind)
      where resolved_at is null;
    create index installation_tasks_open_owner_idx
      on public.installation_tasks (owner, created_at)
      where resolved_at is null;
    create index installation_tasks_resolved_by_idx
      on public.installation_tasks (resolved_by)
      where resolved_by is not null
  `.execute(db);

  await db.schema
    .alterTable("fulfilment_arrangements")
    .addColumn("installation_crew_id", "uuid", (column) =>
      column.references("installation_crews.id").onDelete("restrict"),
    )
    .execute();

  await sql`
    create index fulfilment_arrangements_installation_crew_idx
      on public.fulfilment_arrangements (installation_crew_id)
      where installation_crew_id is not null
  `.execute(db);

  await db.schema
    .alterTable("installation_booking_settings")
    .addColumn("shipping_days", "integer", (column) =>
      column.notNull().defaultTo(7),
    )
    .addColumn("window_days", "integer", (column) =>
      column.notNull().defaultTo(14),
    )
    .addColumn("afternoon_max_minutes", "integer", (column) =>
      column.notNull().defaultTo(120),
    )
    .addColumn("buffer_minutes", "integer", (column) =>
      column.notNull().defaultTo(60),
    )
    .addColumn("minimum_dates", "integer", (column) =>
      column.notNull().defaultTo(2),
    )
    .execute();

  await sql`
    alter table public.installation_booking_settings
      add constraint installation_booking_settings_shipping_days_range
      check (shipping_days between 0 and 90);
    alter table public.installation_booking_settings
      add constraint installation_booking_settings_window_days_range
      check (window_days between 2 and 60);
    alter table public.installation_booking_settings
      add constraint installation_booking_settings_afternoon_max_range
      check (afternoon_max_minutes between 1 and 480);
    alter table public.installation_booking_settings
      add constraint installation_booking_settings_buffer_minutes_range
      check (buffer_minutes between 0 and 240);
    alter table public.installation_booking_settings
      add constraint installation_booking_settings_minimum_dates_range
      check (minimum_dates between 2 and 14);
    alter table public.installation_booking_settings
      add constraint installation_booking_settings_minimum_within_window
      check (minimum_dates <= window_days)
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table public.installation_booking_settings
      drop constraint if exists installation_booking_settings_minimum_within_window;
    alter table public.installation_booking_settings
      drop constraint if exists installation_booking_settings_minimum_dates_range;
    alter table public.installation_booking_settings
      drop constraint if exists installation_booking_settings_buffer_minutes_range;
    alter table public.installation_booking_settings
      drop constraint if exists installation_booking_settings_afternoon_max_range;
    alter table public.installation_booking_settings
      drop constraint if exists installation_booking_settings_window_days_range;
    alter table public.installation_booking_settings
      drop constraint if exists installation_booking_settings_shipping_days_range
  `.execute(db);

  await db.schema
    .alterTable("installation_booking_settings")
    .dropColumn("shipping_days")
    .dropColumn("window_days")
    .dropColumn("afternoon_max_minutes")
    .dropColumn("buffer_minutes")
    .dropColumn("minimum_dates")
    .execute();

  await sql`
    drop index if exists public.fulfilment_arrangements_installation_crew_idx
  `.execute(db);
  await db.schema
    .alterTable("fulfilment_arrangements")
    .dropColumn("installation_crew_id")
    .execute();

  await db.schema.dropTable("installation_tasks").execute();
  await db.schema.dropTable("installation_sessions").execute();
  await db.schema.dropTable("installation_links").execute();
  await db.schema.dropTable("installation_shifts").execute();
  await db.schema.dropTable("installation_crews").execute();
}
