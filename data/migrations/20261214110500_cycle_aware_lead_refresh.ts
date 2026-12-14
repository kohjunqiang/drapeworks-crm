import { sql, type Kysely } from "kysely";

// Follow-up counters belong to the current enquiry cycle. A baseline applies
// only when it is the baseline for that cycle, and changing leads.cycle
// recomputes all four interaction rollups in the same statement cascade.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create or replace function public.refresh_lead_interaction_state(target_lead_id uuid)
    returns void language plpgsql as $$
    declare
      baseline public.lead_import_baselines%rowtype;
      cutoff timestamptz;
      response_at timestamptz;
      contact_at timestamptz;
      contact_direction public.lead_direction;
      followups integer;
      v_cycle integer;
      v_unanswered integer;
    begin
      select cycle into v_cycle from public.leads where id = target_lead_id;
      if v_cycle is null then return; end if;

      select * into baseline from public.lead_import_baselines
        where lead_id = target_lead_id
          and (cycle is null or cycle = v_cycle);
      cutoff := coalesce(baseline.as_of, '-infinity'::timestamptz);
      select max(occurred_at) into response_at from public.lead_interactions
        where lead_id = target_lead_id and direction = 'Inbound'
          and (cycle is null or cycle = v_cycle) and occurred_at > cutoff;
      select occurred_at, direction into contact_at, contact_direction
        from public.lead_interactions where lead_id = target_lead_id
        and direction is not null and (cycle is null or cycle = v_cycle) and occurred_at > cutoff
        order by occurred_at desc, created_at desc, id desc limit 1;
      select count(*)::int into followups from public.lead_interactions
        where lead_id = target_lead_id and direction = 'Outbound'
        and interaction_type = 'Follow-Up' and (cycle is null or cycle = v_cycle)
        and occurred_at > greatest(cutoff, coalesce(response_at, '-infinity'::timestamptz));

      v_unanswered := followups + case when response_at is null then coalesce(baseline.unanswered_followups, 0) else 0 end;
      update public.leads set
        unanswered_followups = v_unanswered,
        last_message_by = coalesce(contact_direction, baseline.last_message_by),
        last_contact_at = coalesce(contact_at, baseline.last_contact_at),
        last_customer_response_at = coalesce(response_at, baseline.last_customer_response_at)
        where id = target_lead_id
          and (
            unanswered_followups is distinct from v_unanswered
            or last_message_by is distinct from coalesce(contact_direction, baseline.last_message_by)
            or last_contact_at is distinct from coalesce(contact_at, baseline.last_contact_at)
            or last_customer_response_at is distinct from coalesce(response_at, baseline.last_customer_response_at)
          );
    end $$;
  `.execute(db);

  await sql`
    create or replace function public.leads_refresh_interaction_state_on_cycle() returns trigger
    language plpgsql as $$
    begin
      if new.cycle is distinct from old.cycle then
        perform public.refresh_lead_interaction_state(new.id);
      end if;
      return new;
    end
    $$
  `.execute(db);
  await sql`
    create trigger leads_refresh_interaction_state_on_cycle
      after update of cycle on public.leads
      for each row execute function public.leads_refresh_interaction_state_on_cycle()
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop trigger if exists leads_refresh_interaction_state_on_cycle on public.leads`.execute(db);
  await sql`drop function if exists public.leads_refresh_interaction_state_on_cycle()`.execute(db);

  // Restore the 20260831120000 body verbatim.
  await sql`
    create or replace function refresh_lead_interaction_state(target_lead_id uuid)
    returns void language plpgsql as $$
    declare
      baseline lead_import_baselines%rowtype;
      cutoff timestamptz;
      response_at timestamptz;
      contact_at timestamptz;
      contact_direction lead_direction;
      followups integer;
    begin
      select * into baseline from lead_import_baselines where lead_id=target_lead_id;
      cutoff := coalesce(baseline.as_of, '-infinity'::timestamptz);
      select max(occurred_at) into response_at from lead_interactions
        where lead_id=target_lead_id and direction='Inbound' and occurred_at > cutoff;
      select occurred_at, direction into contact_at, contact_direction
        from lead_interactions where lead_id=target_lead_id
        and direction is not null and occurred_at > cutoff
        order by occurred_at desc,created_at desc,id desc limit 1;
      select count(*)::int into followups from lead_interactions
        where lead_id=target_lead_id and direction='Outbound'
        and interaction_type='Follow-Up'
        and occurred_at > greatest(cutoff, coalesce(response_at, '-infinity'::timestamptz));
      update leads set
        unanswered_followups=followups + case when response_at is null then coalesce(baseline.unanswered_followups,0) else 0 end,
        last_message_by=coalesce(contact_direction,baseline.last_message_by),
        last_contact_at=coalesce(contact_at,baseline.last_contact_at),
        last_customer_response_at=coalesce(response_at,baseline.last_customer_response_at)
        where id=target_lead_id;
    end $$;
  `.execute(db);
}
