import { sql, type Kysely } from "kysely";

// In-app reminders are derived reads over leads and order_status_events — no
// scheduler, no stored notification rows. The only state the feature owns is
// (a) the per-rule timing config an admin tunes and (b) each user's personal
// read receipts, keyed by rule + entity + anchor episode + occurrence so a
// stale or forged marker can never match a reminder that is no longer current.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create type public.reminder_rule_key as enum (
      'lead_next_action',
      'po_ready',
      'sent_to_vendor',
      'sent_logistic',
      'shipping_sg',
      'delivered_checked'
    )
  `.execute(db);

  await db.schema
    .createTable("reminder_rules")
    .addColumn("key", sql`public.reminder_rule_key`, (column) => column.primaryKey())
    .addColumn("label", "text", (column) => column.notNull())
    .addColumn("description", "text", (column) => column.notNull())
    .addColumn("enabled", "boolean", (column) => column.notNull().defaultTo(false))
    // Whole Singapore calendar days added to the rule's anchor (next action
    // date for leads, episode start for orders) before the reminder is due.
    .addColumn("delay_days", "integer", (column) => column.notNull().defaultTo(0))
    // null = no repeat. When set, each boundary retires the previous
    // occurrence's read receipts so the reminder surfaces unread again.
    .addColumn("repeat_days", "integer")
    .addColumn("position", "integer", (column) => column.notNull())
    .addColumn("updated_by", "uuid", (column) => column.references("profiles.id").onDelete("set null"))
    .addColumn("updated_at", "timestamptz", (column) => column.notNull().defaultTo(sql`now()`))
    .addCheckConstraint("reminder_rules_delay_nonnegative", sql`delay_days >= 0`)
    .addCheckConstraint("reminder_rules_repeat_positive", sql`repeat_days is null or repeat_days > 0`)
    .addUniqueConstraint("reminder_rules_position_unique", ["position"])
    .execute();

  await sql`
    create trigger reminder_rules_set_updated_at
      before update on public.reminder_rules
      for each row execute function public.set_updated_at()
  `.execute(db);

  await db.schema
    .createTable("reminder_read_receipts")
    .addColumn("id", "uuid", (column) => column.primaryKey().defaultTo(sql`gen_random_uuid()`))
    .addColumn("user_id", "uuid", (column) => column.notNull().references("profiles.id").onDelete("cascade"))
    .addColumn("rule_key", sql`public.reminder_rule_key`, (column) =>
      column.notNull().references("reminder_rules.key").onDelete("restrict"),
    )
    // Polymorphic by design: leads.id for lead_next_action, orders.id for the
    // stage rules. No FK — the engine re-derives eligibility on every write.
    .addColumn("entity_id", "uuid", (column) => column.notNull())
    // Lead: the next_action_date the occurrence was anchored to. Order: the
    // id of the order_status_events row that opened the current stage
    // episode. A changed anchor retires the receipt automatically.
    .addColumn("anchor_key", "text", (column) => column.notNull())
    .addColumn("occurrence_due", "date", (column) => column.notNull())
    .addColumn("is_read", "boolean", (column) => column.notNull())
    .addColumn("read_at", "timestamptz")
    .addColumn("created_at", "timestamptz", (column) => column.notNull().defaultTo(sql`now()`))
    .addColumn("updated_at", "timestamptz", (column) => column.notNull().defaultTo(sql`now()`))
    .addUniqueConstraint("reminder_read_receipts_occurrence_unique", [
      "user_id",
      "rule_key",
      "entity_id",
      "anchor_key",
      "occurrence_due",
    ])
    .addCheckConstraint("reminder_read_receipts_read_at_consistent", sql`read_at is null or is_read`)
    .execute();

  await sql`
    create trigger reminder_read_receipts_set_updated_at
      before update on public.reminder_read_receipts
      for each row execute function public.set_updated_at()
  `.execute(db);

  await db.schema
    .createIndex("reminder_read_receipts_user_idx")
    .on("reminder_read_receipts")
    .columns(["user_id", "entity_id"])
    .execute();
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await db.schema.dropTable("reminder_read_receipts").execute();
  await db.schema.dropTable("reminder_rules").execute();
  await sql`drop type public.reminder_rule_key`.execute(db);
}
