import { sql, type Kysely } from "kysely";

// New child rows inherit the lead's current cycle unless the writer supplies
// one explicitly. Orders need a separate BEFORE UPDATE trigger because a link
// change restamps the job; its name sorts before orders_reject_locked_edit so
// the lock compares the final lead_id/lead_cycle pair, not the pre-stamp row.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create or replace function public.stamp_child_lead_cycle() returns trigger
    language plpgsql as $$
    begin
      if new.lead_id is not null and new.cycle is null then
        select cycle into new.cycle from public.leads where id = new.lead_id;
      end if;
      return new;
    end
    $$
  `.execute(db);

  for (const [table, trigger] of [
    ["lead_stage_events", "lead_stage_events_cycle_stamp"],
    ["lead_interactions", "lead_interactions_cycle_stamp"],
    ["appointments", "appointments_cycle_stamp"],
    ["appointment_events", "appointment_events_cycle_stamp"],
    ["lead_import_baselines", "lead_import_baselines_cycle_stamp"],
  ] as const) {
    await sql`
      create trigger ${sql.raw(trigger)}
      before insert on ${sql.table(table)}
      for each row execute function public.stamp_child_lead_cycle()
    `.execute(db);
  }

  await sql`
    create or replace function public.stamp_order_lead_cycle() returns trigger
    language plpgsql as $$
    declare
      v_repair_actor text;
    begin
      if tg_op = 'INSERT' then
        if new.lead_id is null then
          new.lead_cycle := null;
        elsif new.lead_cycle is null then
          select cycle into new.lead_cycle from public.leads where id = new.lead_id;
        end if;
        return new;
      end if;

      v_repair_actor := nullif(current_setting('app.customer_repair_actor', true), '');
      if v_repair_actor is not null then return new; end if;

      if new.lead_id is null then
        new.lead_cycle := null;
      elsif new.lead_id is distinct from old.lead_id
        and new.lead_cycle is not distinct from old.lead_cycle
      then
        select cycle into new.lead_cycle from public.leads where id = new.lead_id;
      end if;
      return new;
    end
    $$
  `.execute(db);

  await sql`
    create trigger orders_cycle_stamp_insert
      before insert on public.orders
      for each row execute function public.stamp_order_lead_cycle()
  `.execute(db);
  await sql`
    create trigger orders_cycle_stamp_link
      before update of lead_id on public.orders
      for each row execute function public.stamp_order_lead_cycle()
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop trigger if exists orders_cycle_stamp_link on public.orders`.execute(db);
  await sql`drop trigger if exists orders_cycle_stamp_insert on public.orders`.execute(db);
  await sql`drop function if exists public.stamp_order_lead_cycle()`.execute(db);

  for (const [table, trigger] of [
    ["lead_import_baselines", "lead_import_baselines_cycle_stamp"],
    ["appointment_events", "appointment_events_cycle_stamp"],
    ["appointments", "appointments_cycle_stamp"],
    ["lead_interactions", "lead_interactions_cycle_stamp"],
    ["lead_stage_events", "lead_stage_events_cycle_stamp"],
  ] as const) {
    await sql`drop trigger if exists ${sql.raw(trigger)} on ${sql.table(table)}`.execute(db);
  }
  await sql`drop function if exists public.stamp_child_lead_cycle()`.execute(db);
}
