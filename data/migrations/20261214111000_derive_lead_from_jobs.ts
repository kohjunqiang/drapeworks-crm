import { sql, type Kysely } from "kysely";

// The job is authoritative for quote/order stages. The trigger is deliberately
// created DISABLED in the expand set: repair steps rewrite history first, and
// the small pre-push migration enables the trigger only after that repair.
//
// Transaction-local settings (set_config(..., true)):
// - app.lead_derive_suspended = 'on': the TRIGGER skips derivation. Merging
//   leads into cycles (runtime merge/Link, repair steps 3 and 4) renumbers
//   jobs before leads.cycle is final, so a per-row derive would read a stale
//   cycle. Those callers set the flag for the renumbering and then call
//   derive_lead_from_jobs(lead) once against the final layout. Explicit calls
//   of derive_lead_from_jobs ignore the flag.
// - app.lead_derive_repair = 'on': set only by scripts/phase18-repair.ts. Its
//   flips are written with source 'repair', back-dated to the driving job
//   event and never counted as appointment conversions. Every other writer
//   (runtime merge and Link included) logs a normal system event at now().
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create or replace function public.derive_lead_from_jobs(p_lead_id uuid)
    returns void
    language plpgsql
    security definer
    -- An empty search_path is inherited by the legacy leads triggers fired by
    -- the update below; those deployed trigger functions use unqualified enum
    -- and table names. Keep this function's own references schema-qualified,
    -- but expose public (plus pg_temp) so the nested triggers still resolve.
    set search_path = public, pg_temp
    as $$
    declare
      v_lead public.leads%rowtype;
      v_job public.orders%rowtype;
      v_order_count integer;
      v_sent_quote_count integer;
      v_draft_quote_count integer;
      v_declined_count integer;
      v_in_band boolean;
      v_target public.lead_funnel_stage;
      v_outcome public.lead_outcome;
      v_reason public.lead_closure_reason;
      v_actor uuid;
      v_event_at timestamptz;
      v_source text;
      v_counts_as_conversion boolean;
    begin
      select * into v_lead
        from public.leads
        where id = p_lead_id
        for update;
      if not found or v_lead.merged_into_lead_id is not null then return; end if;

      select
        (count(*) filter (where o.stage = 'order'))::integer,
        (count(*) filter (
          where o.stage = 'quote'
            and o.current_status = 'quotation_sent'::public.fulfilment_status
        ))::integer,
        (count(*) filter (
          where o.stage = 'quote'
            and o.current_status = 'order_recorded'::public.fulfilment_status
        ))::integer,
        (count(*) filter (where o.stage = 'declined'))::integer
      into v_order_count, v_sent_quote_count, v_draft_quote_count, v_declined_count
      from public.orders o
      where o.lead_id = v_lead.id
        and o.lead_cycle = v_lead.cycle
        and not o.is_draft;

      if v_order_count + v_sent_quote_count + v_draft_quote_count + v_declined_count = 0 then
        return;
      end if;

      if v_order_count > 0 then
        v_target := 'Won'::public.lead_funnel_stage;
        v_outcome := 'Customer Confirmed'::public.lead_outcome;
        v_in_band := v_lead.funnel_stage = v_target;
        select o.* into v_job
          from public.orders o
          where o.lead_id = v_lead.id
            and o.lead_cycle = v_lead.cycle
            and not o.is_draft
            and o.stage = 'order'
          order by coalesce((
            select max(e.created_at) from public.order_status_events e where e.order_id = o.id
          ), o.created_at) desc, o.id desc
          limit 1;
      elsif v_sent_quote_count > 0 then
        v_target := 'Decision Pending'::public.lead_funnel_stage;
        v_outcome := 'Quotation Sent'::public.lead_outcome;
        v_in_band := v_lead.funnel_stage in (
          'Decision Pending'::public.lead_funnel_stage,
          'Collect Deposit'::public.lead_funnel_stage
        );
        select o.* into v_job
          from public.orders o
          where o.lead_id = v_lead.id
            and o.lead_cycle = v_lead.cycle
            and not o.is_draft
            and o.stage = 'quote'
            and o.current_status = 'quotation_sent'::public.fulfilment_status
          order by coalesce((
            select max(e.created_at) from public.order_status_events e where e.order_id = o.id
          ), o.created_at) desc, o.id desc
          limit 1;
      elsif v_draft_quote_count > 0 then
        v_target := 'Send Quotation'::public.lead_funnel_stage;
        v_outcome := null;
        v_in_band := v_lead.funnel_stage = v_target;
        select o.* into v_job
          from public.orders o
          where o.lead_id = v_lead.id
            and o.lead_cycle = v_lead.cycle
            and not o.is_draft
            and o.stage = 'quote'
            and o.current_status = 'order_recorded'::public.fulfilment_status
          order by coalesce((
            select max(e.created_at) from public.order_status_events e where e.order_id = o.id
          ), o.created_at) desc, o.id desc
          limit 1;
      else
        v_target := 'Lost'::public.lead_funnel_stage;
        v_outcome := 'Customer Declined'::public.lead_outcome;
        v_in_band := v_lead.funnel_stage in (
          'Lost'::public.lead_funnel_stage,
          'Not Qualified'::public.lead_funnel_stage
        );
        select o.* into v_job
          from public.orders o
          where o.lead_id = v_lead.id
            and o.lead_cycle = v_lead.cycle
            and not o.is_draft
            and o.stage = 'declined'
          order by o.declined_at desc nulls last, o.id desc
          limit 1;
        v_reason := coalesce(v_job.declined_reason, 'Other'::public.lead_closure_reason);
      end if;

      if v_in_band then return; end if;

      select e.created_by, e.created_at
        into v_actor, v_event_at
        from public.order_status_events e
        where e.order_id = v_job.id
        order by e.created_at desc, e.id desc
        limit 1;
      v_actor := coalesce(v_actor, v_job.declined_by, v_job.consultant_id);
      if coalesce(current_setting('app.lead_derive_repair', true), '') = 'on' then
        v_source := 'repair';
        v_counts_as_conversion := false;
        v_event_at := coalesce(v_event_at, v_job.declined_at, v_job.created_at, now());
      else
        v_source := 'system';
        v_counts_as_conversion := true;
        v_event_at := now();
      end if;

      update public.leads
         set funnel_stage = v_target,
             last_outcome = v_outcome,
             closure_reason = case
               when v_target = 'Lost'::public.lead_funnel_stage then v_reason
               else closure_reason
             end
       where id = v_lead.id;

      insert into public.lead_stage_events (
        lead_id, cycle, from_stage, to_stage, changed_at, changed_by, source, kind,
        counts_as_appointment_conversion
      ) values (
        v_lead.id, v_lead.cycle,
        case when v_source = 'repair' then v_target else v_lead.funnel_stage end,
        v_target,
        v_event_at, v_actor, v_source, 'stage', v_counts_as_conversion
      );
    end
    $$
  `.execute(db);

  // E-S3: SECURITY DEFINER, so no API role may call it directly (PostgREST
  // would expose it as an RPC to the anon key). The trigger and the repair
  // script run as the table owner.
  await sql`revoke all on function public.derive_lead_from_jobs(uuid) from public`.execute(db);
  await sql`
    do $$
    declare v_role text;
    begin
      foreach v_role in array array['anon', 'authenticated'] loop
        if exists (select 1 from pg_roles where rolname = v_role) then
          execute format('revoke all on function public.derive_lead_from_jobs(uuid) from %I', v_role);
        end if;
      end loop;
    end
    $$
  `.execute(db);

  // Derivation runs only for a change that can move the lead's band: the old
  // or new row is a submitted (non-draft) job of the lead's CURRENT enquiry.
  // A draft insert, or a status change on an earlier enquiry's job, leaves a
  // manually moved lead alone (E-S1). app.lead_derive_suspended skips it for
  // merge renumbering; that caller derives once afterwards (E-B1).
  await sql`
    create or replace function public.orders_derive_lead_trigger() returns trigger
    language plpgsql as $$
    declare
      v_old_lead uuid;
      v_new_lead uuid;
      v_cycle integer;
      v_counts boolean;
    begin
      if coalesce(current_setting('app.lead_derive_suspended', true), '') = 'on' then
        return coalesce(new, old);
      end if;
      if tg_op = 'UPDATE'
        and old.current_status is not distinct from new.current_status
        and old.declined_at is not distinct from new.declined_at
        and old.is_draft is not distinct from new.is_draft
        and old.lead_id is not distinct from new.lead_id
        and old.lead_cycle is not distinct from new.lead_cycle
      then
        return new;
      end if;

      if tg_op in ('UPDATE', 'DELETE') then v_old_lead := old.lead_id; end if;
      if tg_op in ('INSERT', 'UPDATE') then v_new_lead := new.lead_id; end if;

      if v_old_lead is not null then
        select l.cycle into v_cycle from public.leads l where l.id = v_old_lead;
        v_counts := coalesce(not old.is_draft and old.lead_cycle = v_cycle, false);
        if v_new_lead = v_old_lead then
          v_counts := v_counts or coalesce(not new.is_draft and new.lead_cycle = v_cycle, false);
        end if;
        if v_counts then
          perform public.derive_lead_from_jobs(v_old_lead);
        end if;
      end if;
      if v_new_lead is not null and v_new_lead is distinct from v_old_lead then
        select l.cycle into v_cycle from public.leads l where l.id = v_new_lead;
        if coalesce(not new.is_draft and new.lead_cycle = v_cycle, false) then
          perform public.derive_lead_from_jobs(v_new_lead);
        end if;
      end if;
      return coalesce(new, old);
    end
    $$
  `.execute(db);

  await sql`
    create trigger orders_derive_lead
      after insert or update of current_status, declined_at, is_draft, lead_id, lead_cycle or delete
      on public.orders
      for each row execute function public.orders_derive_lead_trigger()
  `.execute(db);
  await sql`alter table public.orders disable trigger orders_derive_lead`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop trigger if exists orders_derive_lead on public.orders`.execute(db);
  await sql`drop function if exists public.orders_derive_lead_trigger()`.execute(db);
  await sql`drop function if exists public.derive_lead_from_jobs(uuid)`.execute(db);
}
