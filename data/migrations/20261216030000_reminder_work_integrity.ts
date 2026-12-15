import { sql, type Kysely } from "kysely";

// Reminder-work departure dates are operational history, not rows owned by the
// replaceable shipment manifest. The original composite foreign key made even
// superseded history block a vendor re-send, so the order link is preserved
// directly while manifest deletion invalidates the active departure in place.
// Direct API roles have no business reading these server-mediated tables at
// all; their RLS policies remain as defence in depth if grants are ever
// deliberately restored.
const REMINDER_WORK_TABLES = [
  "reminder_work_settings",
  "reminder_work_milestone_defs",
  "reminder_work_profile_responsibilities",
  "reminder_work_streams",
  "reminder_work_task_states",
  "reminder_work_task_reads",
  "reminder_work_evidence",
  "reminder_work_order_deposit_dates",
  "reminder_work_shipment_departures",
  "reminder_work_audit_events",
] as const;

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table public.reminder_work_shipment_departures
      drop constraint if exists reminder_work_departures_shipment_fk;
    alter table public.reminder_work_shipment_departures
      drop constraint if exists reminder_work_departures_order_fk;
    alter table public.reminder_work_shipment_departures
      add constraint reminder_work_departures_order_fk
      foreign key (order_id)
      references public.orders (id)
      on delete restrict
  `.execute(db);

  await sql`
    create or replace function public.reminder_work_supersede_departure_on_manifest_delete()
    returns trigger
    language plpgsql
    as $function$
    begin
      update public.reminder_work_shipment_departures as departure
         set superseded_at = now(),
             superseded_by = departure.recorded_by,
             supersede_reason = 'Shipment manifest regenerated for vendor re-send; departure must be recorded again.'
       where departure.order_id = old.order_id
         and departure.category = old.category
         and departure.superseded_at is null;
      return old;
    end;
    $function$;

    drop trigger if exists reminder_work_departures_manifest_delete
      on public.order_shipments;
    create trigger reminder_work_departures_manifest_delete
      before delete on public.order_shipments
      for each row execute function public.reminder_work_supersede_departure_on_manifest_delete()
  `.execute(db);

  for (const table of REMINDER_WORK_TABLES) {
    await sql`
      revoke all on ${sql.table(table)} from anon, authenticated
    `.execute(db);
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop trigger if exists reminder_work_departures_manifest_delete
      on public.order_shipments;
    drop function if exists public.reminder_work_supersede_departure_on_manifest_delete();
    alter table public.reminder_work_shipment_departures
      drop constraint if exists reminder_work_departures_order_fk
  `.execute(db);

  // The composite shipment foreign key is deliberately not restored. Once a
  // re-send has superseded history whose shipment row was replaced, re-adding it
  // would fail for exactly the valid historical rows this migration preserves.
  for (const table of REMINDER_WORK_TABLES) {
    await sql`
      grant select on ${sql.table(table)} to authenticated
    `.execute(db);
  }
}
