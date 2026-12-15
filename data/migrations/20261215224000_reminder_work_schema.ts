import { sql, type Kysely } from "kysely";

// Additive foundation for the opt-in replacement reminder queue. Live tasks
// remain derived from leads, appointments and orders; these tables own only
// shared state that cannot be recomputed safely: routing, task overrides,
// manual completion, daily reads, explicit evidence and actual source dates.
// Natural keys are entity + episode/cycle + milestone so a rescheduled date,
// owner change or daily repeat never creates a second task row.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create type public.reminder_work_stage as enum (
      'pre_appointment', 'post_appointment', 'post_sales'
    );
    create type public.reminder_work_responsibility as enum (
      'lead_intake', 'consultation_sales', 'vendor_management',
      'logistics', 'installation', 'final_collection'
    );
    create type public.reminder_work_entity_kind as enum (
      'lead', 'appointment', 'order'
    );
    create type public.reminder_work_milestone as enum (
      'lead_scheduled_action',
      'appointment_prepare',
      'appointment_followup',
      'deposit_po_handover',
      'vendor_send',
      'vendor_check',
      'shipping_arrangement',
      'shipping_handover',
      'arrival_inspection',
      'installation_booking',
      'final_collection'
    );
    create type public.reminder_work_assignment_mode as enum (
      'auto', 'manual', 'shared'
    );
    create type public.reminder_work_evidence_kind as enum (
      'followup_logged',
      'po_handed_over',
      'vendor_checked',
      'shipping_arranged',
      'shipping_handed_over',
      'manual_completion'
    );
    create type public.reminder_work_audit_event_kind as enum (
      'settings_changed',
      'responsibility_coverage_changed',
      'stream_assignment_changed',
      'task_assignment_changed',
      'task_claimed',
      'task_completion_changed',
      'evidence_recorded',
      'evidence_voided',
      'deposit_date_recorded',
      'shipment_departure_recorded'
    );
  `.execute(db);

  await db.schema
    .createTable("reminder_work_settings")
    .addColumn("singleton", "boolean", (column) =>
      column.primaryKey().defaultTo(true),
    )
    .addColumn("pilot_enabled", "boolean", (column) =>
      column.notNull().defaultTo(false),
    )
    .addColumn("escalation_recipient_profile_id", "uuid", (column) =>
      column.references("profiles.id").onDelete("set null"),
    )
    .addColumn("version", "integer", (column) =>
      column.notNull().defaultTo(0),
    )
    .addColumn("updated_by", "uuid", (column) =>
      column.references("profiles.id").onDelete("set null"),
    )
    .addColumn("created_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addCheckConstraint(
      "reminder_work_settings_singleton",
      sql`singleton = true`,
    )
    .addCheckConstraint("reminder_work_settings_version_nonnegative", sql`version >= 0`)
    .execute();

  await db.schema
    .createTable("reminder_work_milestone_defs")
    .addColumn("milestone", sql`public.reminder_work_milestone`, (column) =>
      column.primaryKey(),
    )
    .addColumn("stage", sql`public.reminder_work_stage`, (column) =>
      column.notNull(),
    )
    // Null means the generator routes dynamically (the lead rule changes
    // responsibility as the lead crosses the appointment boundary).
    .addColumn("responsibility", sql`public.reminder_work_responsibility`)
    .addColumn("label", "text", (column) => column.notNull())
    .addColumn("description", "text", (column) => column.notNull())
    .addColumn("offset_days", "integer")
    .addColumn("replacement_enabled", "boolean", (column) =>
      column.notNull().defaultTo(false),
    )
    .addColumn("legacy_rule_key", sql`public.reminder_rule_key`, (column) =>
      column.references("reminder_rules.key").onDelete("restrict"),
    )
    .addColumn("sort_position", "integer", (column) => column.notNull())
    .addColumn("updated_by", "uuid", (column) =>
      column.references("profiles.id").onDelete("set null"),
    )
    .addColumn("created_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addUniqueConstraint("reminder_work_milestone_defs_position_unique", [
      "sort_position",
    ])
    .execute();

  await db.schema
    .createTable("reminder_work_profile_responsibilities")
    .addColumn("id", "uuid", (column) =>
      column.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("profile_id", "uuid", (column) =>
      column.notNull().references("profiles.id").onDelete("cascade"),
    )
    .addColumn("responsibility", sql`public.reminder_work_responsibility`, (column) =>
      column.notNull(),
    )
    .addColumn("is_active", "boolean", (column) =>
      column.notNull().defaultTo(true),
    )
    .addColumn("created_by", "uuid", (column) =>
      column.references("profiles.id").onDelete("set null"),
    )
    .addColumn("deactivated_by", "uuid", (column) =>
      column.references("profiles.id").onDelete("set null"),
    )
    .addColumn("deactivated_at", "timestamptz")
    .addColumn("created_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addUniqueConstraint("reminder_work_profile_responsibility_unique", [
      "profile_id",
      "responsibility",
    ])
    .addCheckConstraint(
      "reminder_work_profile_responsibilities_deactivation",
      sql`(is_active and deactivated_at is null and deactivated_by is null) or (not is_active and deactivated_at is not null and deactivated_by is not null)`,
    )
    .execute();

  await db.schema
    .createTable("reminder_work_streams")
    .addColumn("id", "uuid", (column) =>
      column.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("entity_kind", sql`public.reminder_work_entity_kind`, (column) =>
      column.notNull(),
    )
    .addColumn("entity_id", "uuid", (column) => column.notNull())
    .addColumn("episode_key", "text", (column) => column.notNull())
    .addColumn("responsibility", sql`public.reminder_work_responsibility`, (column) =>
      column.notNull(),
    )
    .addColumn("assignment_mode", sql`public.reminder_work_assignment_mode`, (column) =>
      column.notNull().defaultTo("auto"),
    )
    .addColumn("assignee_profile_id", "uuid", (column) =>
      column.references("profiles.id").onDelete("set null"),
    )
    .addColumn("ownership_version", "integer", (column) =>
      column.notNull().defaultTo(0),
    )
    .addColumn("assigned_by", "uuid", (column) =>
      column.references("profiles.id").onDelete("set null"),
    )
    .addColumn("assigned_at", "timestamptz")
    .addColumn("created_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addUniqueConstraint("reminder_work_streams_natural_unique", [
      "entity_kind",
      "entity_id",
      "episode_key",
      "responsibility",
    ])
    .addCheckConstraint("reminder_work_streams_episode_nonempty", sql`length(btrim(episode_key)) > 0`)
    .addCheckConstraint("reminder_work_streams_version_nonnegative", sql`ownership_version >= 0`)
    .addCheckConstraint(
      "reminder_work_streams_assignment_consistent",
      sql`(assignment_mode = 'manual' and assignee_profile_id is not null) or (assignment_mode in ('auto', 'shared') and assignee_profile_id is null)`,
    )
    .execute();

  await db.schema
    .createTable("reminder_work_task_states")
    .addColumn("id", "uuid", (column) =>
      column.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("entity_kind", sql`public.reminder_work_entity_kind`, (column) =>
      column.notNull(),
    )
    .addColumn("entity_id", "uuid", (column) => column.notNull())
    .addColumn("episode_key", "text", (column) => column.notNull())
    .addColumn("milestone", sql`public.reminder_work_milestone`, (column) =>
      column.notNull(),
    )
    .addColumn("responsibility", sql`public.reminder_work_responsibility`, (column) =>
      column.notNull(),
    )
    .addColumn("assignment_mode", sql`public.reminder_work_assignment_mode`, (column) =>
      column.notNull().defaultTo("auto"),
    )
    .addColumn("assignee_profile_id", "uuid", (column) =>
      column.references("profiles.id").onDelete("set null"),
    )
    .addColumn("ownership_version", "integer", (column) =>
      column.notNull().defaultTo(0),
    )
    .addColumn("assigned_by", "uuid", (column) =>
      column.references("profiles.id").onDelete("set null"),
    )
    .addColumn("assigned_at", "timestamptz")
    .addColumn("manual_completed_at", "timestamptz")
    .addColumn("manual_completed_by", "uuid", (column) =>
      column.references("profiles.id").onDelete("set null"),
    )
    .addColumn("manual_completion_note", "text")
    .addColumn("created_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addUniqueConstraint("reminder_work_task_states_natural_unique", [
      "entity_kind",
      "entity_id",
      "episode_key",
      "milestone",
    ])
    .addCheckConstraint("reminder_work_task_states_episode_nonempty", sql`length(btrim(episode_key)) > 0`)
    .addCheckConstraint("reminder_work_task_states_version_nonnegative", sql`ownership_version >= 0`)
    .addCheckConstraint(
      "reminder_work_task_states_assignment_consistent",
      sql`(assignment_mode = 'manual' and assignee_profile_id is not null) or (assignment_mode in ('auto', 'shared') and assignee_profile_id is null)`,
    )
    .addCheckConstraint(
      "reminder_work_task_states_manual_completion_consistent",
      sql`(manual_completed_at is null and manual_completed_by is null) or (manual_completed_at is not null and manual_completed_by is not null)`,
    )
    .execute();

  await db.schema
    .createTable("reminder_work_task_reads")
    .addColumn("id", "uuid", (column) =>
      column.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("task_state_id", "uuid", (column) =>
      column.notNull().references("reminder_work_task_states.id").onDelete("cascade"),
    )
    .addColumn("user_id", "uuid", (column) =>
      column.notNull().references("profiles.id").onDelete("cascade"),
    )
    // Singapore calendar date of the refreshed daily alert this receipt clears.
    .addColumn("read_on", "date", (column) => column.notNull())
    .addColumn("read_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addUniqueConstraint("reminder_work_task_reads_daily_unique", [
      "task_state_id",
      "user_id",
      "read_on",
    ])
    .execute();

  await db.schema
    .createTable("reminder_work_evidence")
    .addColumn("id", "uuid", (column) =>
      column.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("entity_kind", sql`public.reminder_work_entity_kind`, (column) =>
      column.notNull(),
    )
    .addColumn("entity_id", "uuid", (column) => column.notNull())
    .addColumn("episode_key", "text", (column) => column.notNull())
    .addColumn("milestone", sql`public.reminder_work_milestone`, (column) =>
      column.notNull(),
    )
    .addColumn("evidence_kind", sql`public.reminder_work_evidence_kind`, (column) =>
      column.notNull(),
    )
    .addColumn("actor_id", "uuid", (column) =>
      column.notNull().references("profiles.id").onDelete("restrict"),
    )
    .addColumn("occurred_at", "timestamptz", (column) => column.notNull())
    .addColumn("outcome", "text")
    .addColumn("note", "text")
    .addColumn("handover_to_profile_id", "uuid", (column) =>
      column.references("profiles.id").onDelete("set null"),
    )
    .addColumn("handover_to_shared_queue", "boolean", (column) =>
      column.notNull().defaultTo(false),
    )
    .addColumn("voided_at", "timestamptz")
    .addColumn("voided_by", "uuid", (column) =>
      column.references("profiles.id").onDelete("set null"),
    )
    .addColumn("void_reason", "text")
    .addColumn("created_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addCheckConstraint("reminder_work_evidence_episode_nonempty", sql`length(btrim(episode_key)) > 0`)
    .addCheckConstraint(
      "reminder_work_evidence_handover_target",
      sql`handover_to_profile_id is null or not handover_to_shared_queue`,
    )
    .addCheckConstraint(
      "reminder_work_evidence_void_triple",
      sql`(voided_at is null and voided_by is null and void_reason is null) or (voided_at is not null and voided_by is not null and nullif(btrim(void_reason), '') is not null)`,
    )
    .execute();

  await sql`
    create unique index reminder_work_evidence_active_natural_unique
      on public.reminder_work_evidence (
        entity_kind, entity_id, episode_key, milestone, evidence_kind
      )
      where voided_at is null
  `.execute(db);

  await db.schema
    .createTable("reminder_work_order_deposit_dates")
    .addColumn("id", "uuid", (column) =>
      column.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("order_id", "uuid", (column) =>
      column.notNull().references("orders.id").onDelete("restrict"),
    )
    .addColumn("order_payment_id", "uuid", (column) =>
      column.references("order_payments.id").onDelete("set null"),
    )
    .addColumn("episode_key", "text", (column) => column.notNull())
    .addColumn("actual_received_on", "date", (column) => column.notNull())
    .addColumn("recorded_by", "uuid", (column) =>
      column.notNull().references("profiles.id").onDelete("restrict"),
    )
    .addColumn("superseded_at", "timestamptz")
    .addColumn("superseded_by", "uuid", (column) =>
      column.references("profiles.id").onDelete("set null"),
    )
    .addColumn("supersede_reason", "text")
    .addColumn("created_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addCheckConstraint("reminder_work_deposit_episode_nonempty", sql`length(btrim(episode_key)) > 0`)
    .addCheckConstraint(
      "reminder_work_deposit_supersede_triple",
      sql`(superseded_at is null and superseded_by is null and supersede_reason is null) or (superseded_at is not null and superseded_by is not null and nullif(btrim(supersede_reason), '') is not null)`,
    )
    .execute();

  await sql`
    create unique index reminder_work_deposit_dates_active_episode_unique
      on public.reminder_work_order_deposit_dates (order_id, episode_key)
      where superseded_at is null;
    create unique index reminder_work_deposit_dates_active_payment_unique
      on public.reminder_work_order_deposit_dates (order_payment_id)
      where superseded_at is null and order_payment_id is not null
  `.execute(db);

  await db.schema
    .createTable("reminder_work_shipment_departures")
    .addColumn("id", "uuid", (column) =>
      column.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("order_id", "uuid", (column) => column.notNull())
    .addColumn("category", "text", (column) => column.notNull())
    .addColumn("actual_departed_on", "date", (column) => column.notNull())
    .addColumn("recorded_by", "uuid", (column) =>
      column.notNull().references("profiles.id").onDelete("restrict"),
    )
    .addColumn("superseded_at", "timestamptz")
    .addColumn("superseded_by", "uuid", (column) =>
      column.references("profiles.id").onDelete("set null"),
    )
    .addColumn("supersede_reason", "text")
    .addColumn("created_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addColumn("updated_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addCheckConstraint(
      "reminder_work_departures_category_known",
      sql`category in ('curtains', 'blinds', 'mesh', 'standard_tracks', 's_fold_tracks', 'overlap_tracks_attachment')`,
    )
    .addCheckConstraint(
      "reminder_work_departures_supersede_triple",
      sql`(superseded_at is null and superseded_by is null and supersede_reason is null) or (superseded_at is not null and superseded_by is not null and nullif(btrim(supersede_reason), '') is not null)`,
    )
    .execute();

  await sql`
    alter table public.reminder_work_shipment_departures
      add constraint reminder_work_departures_shipment_fk
      foreign key (order_id, category)
      references public.order_shipments (order_id, category)
      on delete restrict;
    create unique index reminder_work_departures_active_shipment_unique
      on public.reminder_work_shipment_departures (order_id, category)
      where superseded_at is null
  `.execute(db);

  await db.schema
    .createTable("reminder_work_audit_events")
    .addColumn("id", "uuid", (column) =>
      column.primaryKey().defaultTo(sql`gen_random_uuid()`),
    )
    .addColumn("event_kind", sql`public.reminder_work_audit_event_kind`, (column) =>
      column.notNull(),
    )
    .addColumn("subject_key", "text", (column) => column.notNull())
    .addColumn("entity_kind", sql`public.reminder_work_entity_kind`)
    .addColumn("entity_id", "uuid")
    .addColumn("episode_key", "text")
    .addColumn("milestone", sql`public.reminder_work_milestone`)
    .addColumn("actor_id", "uuid", (column) =>
      column.references("profiles.id").onDelete("set null"),
    )
    .addColumn("occurred_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addColumn("before", "jsonb")
    .addColumn("after", "jsonb")
    .addColumn("dedupe_key", "text")
    .addColumn("created_at", "timestamptz", (column) =>
      column.notNull().defaultTo(sql`now()`),
    )
    .addUniqueConstraint("reminder_work_audit_events_dedupe_unique", [
      "dedupe_key",
    ])
    .addCheckConstraint("reminder_work_audit_subject_nonempty", sql`length(btrim(subject_key)) > 0`)
    .execute();

  const indexedTables = [
    "reminder_work_settings",
    "reminder_work_milestone_defs",
    "reminder_work_profile_responsibilities",
    "reminder_work_streams",
    "reminder_work_task_states",
    "reminder_work_evidence",
    "reminder_work_order_deposit_dates",
    "reminder_work_shipment_departures",
  ];
  for (const table of indexedTables) {
    await sql`
      create trigger ${sql.ref(`${table}_set_updated_at`)}
        before update on ${sql.table(table)}
        for each row execute function public.set_updated_at()
    `.execute(db);
  }

  await sql`
    create index reminder_work_streams_entity_lookup_idx
      on public.reminder_work_streams (entity_kind, entity_id, responsibility);
    create index reminder_work_task_states_entity_lookup_idx
      on public.reminder_work_task_states (entity_kind, entity_id, milestone);
    create index reminder_work_task_states_assignee_idx
      on public.reminder_work_task_states (assignee_profile_id, responsibility)
      where assignee_profile_id is not null;
    create index reminder_work_task_reads_user_date_idx
      on public.reminder_work_task_reads (user_id, read_on);
    create index reminder_work_evidence_entity_idx
      on public.reminder_work_evidence (entity_kind, entity_id, milestone);
    create index reminder_work_deposit_dates_order_idx
      on public.reminder_work_order_deposit_dates (order_id);
    create index reminder_work_departures_order_idx
      on public.reminder_work_shipment_departures (order_id);
    create index reminder_work_audit_entity_occurred_idx
      on public.reminder_work_audit_events (entity_kind, entity_id, occurred_at desc);
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("reminder_work_audit_events").execute();
  await db.schema.dropTable("reminder_work_shipment_departures").execute();
  await db.schema.dropTable("reminder_work_order_deposit_dates").execute();
  await db.schema.dropTable("reminder_work_evidence").execute();
  await db.schema.dropTable("reminder_work_task_reads").execute();
  await db.schema.dropTable("reminder_work_task_states").execute();
  await db.schema.dropTable("reminder_work_streams").execute();
  await db.schema.dropTable("reminder_work_profile_responsibilities").execute();
  await db.schema.dropTable("reminder_work_milestone_defs").execute();
  await db.schema.dropTable("reminder_work_settings").execute();

  await sql`
    drop type public.reminder_work_audit_event_kind;
    drop type public.reminder_work_evidence_kind;
    drop type public.reminder_work_assignment_mode;
    drop type public.reminder_work_milestone;
    drop type public.reminder_work_entity_kind;
    drop type public.reminder_work_responsibility;
    drop type public.reminder_work_stage;
  `.execute(db);
}
