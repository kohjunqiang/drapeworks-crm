import { sql, type Kysely } from "kysely";

// Existing CRM rows were all written before enquiry cycles existed, so cycle
// one is their truthful home. Locked orders are touched under the repair actor;
// the actor is reset in the same migration transaction. Interaction refreshes
// are deliberately run once after the row backfill and must be no-ops.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    do $$
    declare
      v_actor uuid;
      v_lead_id uuid;
      v_needs_backfill boolean;
    begin
      select (
        exists (select 1 from public.lead_stage_events where cycle is null)
        or exists (select 1 from public.lead_interactions where cycle is null)
        or exists (select 1 from public.appointments where cycle is null)
        or exists (select 1 from public.appointment_events where cycle is null)
        or exists (select 1 from public.lead_import_baselines where cycle is null)
        or exists (select 1 from public.orders where lead_id is not null and lead_cycle is null)
      ) into v_needs_backfill;

      if not v_needs_backfill then return; end if;

      select id into v_actor
        from public.profiles
        where role = 'admin' and is_active
        order by created_at, id
        limit 1;
      if v_actor is null then
        raise exception 'phase 18B cycle backfill requires an active admin profile';
      end if;

      perform set_config('app.customer_repair_actor', v_actor::text, true);
      execute 'alter table public.orders disable trigger orders_set_updated_at';
      execute 'alter table public.lead_interactions disable trigger lead_interactions_refresh_lead';

      update public.leads set cycle = 1 where cycle is null;
      update public.lead_stage_events set cycle = 1 where cycle is null;
      update public.lead_interactions set cycle = 1 where cycle is null;
      update public.appointments set cycle = 1 where cycle is null;
      update public.appointment_events set cycle = 1 where cycle is null;
      update public.lead_import_baselines set cycle = 1 where cycle is null;
      update public.orders set lead_cycle = 1 where lead_id is not null and lead_cycle is null;

      execute 'alter table public.orders enable trigger orders_set_updated_at';
      execute 'alter table public.lead_interactions enable trigger lead_interactions_refresh_lead';

      for v_lead_id in select id from public.leads loop
        perform public.refresh_lead_interaction_state(v_lead_id);
      end loop;

      perform set_config('app.customer_repair_actor', '', true);
    end
    $$
  `.execute(db);
}

export async function down(): Promise<void> {
  // The backfill is a data interpretation, not a reversible transformation:
  // there is no record of which rows were inserted before versus after this
  // migration. Rollback continues safely because later downs drop the columns.
}
