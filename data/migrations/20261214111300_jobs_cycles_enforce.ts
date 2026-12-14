import { sql, type Kysely } from "kysely";

// Phase 18B enforce (spec phase-18 "Schema and rollout", 18B row). Runs only
// after repair steps 3, 4, 5 and 7 have executed and the 18B code is live:
//
//   1. preflight — one readable refusal with every blocking count at once
//      (shared live leads per customer, null child cycles, orders whose
//      lead_id/lead_cycle disagree, closed leads with a live current quote,
//      leads outside their job band, live quotes outside the current cycle);
//   2. unique leads(customer_id) where unarchived and unmerged;
//   3. NOT NULL on the child tables' cycle;
//   4. orders check (lead_id is null) = (lead_cycle is null);
//   5. the guard trigger LAST ("Guard: BEFORE UPDATE OF funnel_stage on
//      leads"; SQLSTATE P18BG, mapped by src/lib/leads/job-band.ts).
//
// This file is the single source of the enforce SQL:
// scripts/verify-phase18b-migrations.ts rehearses exactly these statements.
// The SQL is plain text (String.raw, no interpolation), so it is exactly what
// Postgres runs.

export const phase18bEnforcePreflightSql = String.raw`
do $$
declare
  v_shared integer;
  v_null_child integer;
  v_pair_mismatch integer;
  v_closed_live_quote integer;
  v_outside_band integer;
  v_quote_outside_cycle integer;
begin
  select count(*)::int into v_shared from (
    select customer_id from public.leads
    where customer_id is not null and not is_archived and merged_into_lead_id is null
    group by customer_id having count(*) > 1
  ) d;

  v_null_child :=
    (select count(*)::int from public.lead_stage_events where cycle is null)
    + (select count(*)::int from public.lead_interactions where cycle is null)
    + (select count(*)::int from public.appointments where cycle is null)
    + (select count(*)::int from public.appointment_events where cycle is null)
    + (select count(*)::int from public.lead_import_baselines where cycle is null);

  select count(*)::int into v_pair_mismatch
    from public.orders
    where (lead_id is null) <> (lead_cycle is null);

  select count(*)::int into v_closed_live_quote
    from public.leads l
    where l.merged_into_lead_id is null
      and l.funnel_stage in ('Lost', 'Not Qualified')
      and exists (
        select 1 from public.orders o
        where o.lead_id = l.id and o.lead_cycle = l.cycle and not o.is_draft and o.stage = 'quote'
      );

  with bands as (
    select l.id,
      count(*) filter (where o.stage = 'order') as order_jobs,
      count(*) filter (where o.stage = 'quote' and o.current_status = 'quotation_sent') as sent_quotes,
      count(*) filter (where o.stage = 'quote' and o.current_status = 'order_recorded') as draft_quotes,
      count(*) filter (where o.stage = 'declined') as declined_jobs
    from public.leads l
    join public.orders o on o.lead_id = l.id and o.lead_cycle = l.cycle and not o.is_draft
    where l.merged_into_lead_id is null
    group by l.id
  )
  select count(*)::int into v_outside_band
    from public.leads l
    join bands b on b.id = l.id
    -- E-S1: an all-declined current enquiry does not lock the lead.
    where b.order_jobs + b.sent_quotes + b.draft_quotes > 0
      and not (
        (b.order_jobs > 0 and l.funnel_stage = 'Won')
        or (b.order_jobs = 0 and b.sent_quotes > 0 and l.funnel_stage in ('Decision Pending', 'Collect Deposit'))
        or (b.order_jobs = 0 and b.sent_quotes = 0 and b.draft_quotes > 0 and l.funnel_stage = 'Send Quotation')
      );

  select count(*)::int into v_quote_outside_cycle
    from public.orders o
    join public.leads l on l.id = o.lead_id
    where o.stage = 'quote' and not o.is_draft and o.lead_cycle is distinct from l.cycle;

  if v_shared > 0 or v_null_child > 0 or v_pair_mismatch > 0
     or v_closed_live_quote > 0 or v_outside_band > 0 or v_quote_outside_cycle > 0 then
    raise exception 'phase 18B enforce preflight failed: shared_customer_lead_groups=%, child_rows_null_cycle=%, orders_lead_cycle_pair_mismatch=%, closed_leads_with_live_current_quote=%, leads_outside_job_band=%, live_quote_jobs_outside_current_cycle=%',
      v_shared, v_null_child, v_pair_mismatch, v_closed_live_quote, v_outside_band, v_quote_outside_cycle
      using errcode = 'check_violation';
  end if;
end
$$;
`;

export const phase18bEnforceSchemaStatements = [
  String.raw`
    create unique index leads_one_live_per_customer_idx
      on public.leads (customer_id)
      where not is_archived and merged_into_lead_id is null
  `,
  String.raw`alter table public.lead_stage_events alter column cycle set not null`,
  String.raw`alter table public.lead_interactions alter column cycle set not null`,
  String.raw`alter table public.appointments alter column cycle set not null`,
  String.raw`alter table public.appointment_events alter column cycle set not null`,
  String.raw`alter table public.lead_import_baselines alter column cycle set not null`,
  String.raw`
    alter table public.orders
      add constraint orders_lead_cycle_pair_check
      check ((lead_id is null) = (lead_cycle is null))
  `,
  String.raw`
    create or replace function public.leads_guard_job_stage() returns trigger
    language plpgsql
    security definer
    set search_path = ''
    as $$
    declare
      v_order_count integer;
      v_sent_quote_count integer;
      v_draft_quote_count integer;
      v_display_id text;
    begin
      if new.funnel_stage is not distinct from old.funnel_stage then return new; end if;

      select
        (count(*) filter (where o.stage = 'order'))::integer,
        (count(*) filter (
          where o.stage = 'quote'
            and o.current_status = 'quotation_sent'::public.fulfilment_status
        ))::integer,
        (count(*) filter (
          where o.stage = 'quote'
            and o.current_status = 'order_recorded'::public.fulfilment_status
        ))::integer
      into v_order_count, v_sent_quote_count, v_draft_quote_count
      from public.orders o
      where o.lead_id = new.id
        and o.lead_cycle = new.cycle
        and not o.is_draft;

      if v_order_count > 0 then
        if new.funnel_stage = 'Won'::public.lead_funnel_stage then return new; end if;
        select o.display_id into v_display_id
          from public.orders o
          where o.lead_id = new.id and o.lead_cycle = new.cycle and not o.is_draft and o.stage = 'order'
          order by o.created_at desc, o.id desc limit 1;
      elsif v_sent_quote_count > 0 then
        if new.funnel_stage in (
          'Decision Pending'::public.lead_funnel_stage,
          'Collect Deposit'::public.lead_funnel_stage
        ) then return new; end if;
        select o.display_id into v_display_id
          from public.orders o
          where o.lead_id = new.id and o.lead_cycle = new.cycle and not o.is_draft
            and o.stage = 'quote' and o.current_status = 'quotation_sent'::public.fulfilment_status
          order by o.created_at desc, o.id desc limit 1;
      elsif v_draft_quote_count > 0 then
        if new.funnel_stage = 'Send Quotation'::public.lead_funnel_stage then return new; end if;
        select o.display_id into v_display_id
          from public.orders o
          where o.lead_id = new.id and o.lead_cycle = new.cycle and not o.is_draft
            and o.stage = 'quote' and o.current_status = 'order_recorded'::public.fulfilment_status
          order by o.created_at desc, o.id desc limit 1;
      else
        return new;
      end if;

      raise exception 'lead_stage_owned_by_job: cannot move this lead to % while job % owns its stage',
        new.funnel_stage, v_display_id
        using errcode = 'P18BG';
    end
    $$
  `,
  String.raw`
    create trigger leads_guard_job_stage
      before update of funnel_stage on public.leads
      for each row execute function public.leads_guard_job_stage()
  `,
];

export const phase18bGuardStatements = phase18bEnforceSchemaStatements.slice(-2);

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(phase18bEnforcePreflightSql).execute(db);
  for (const statement of phase18bEnforceSchemaStatements) {
    await sql.raw(statement).execute(db);
  }
}

// Reverse order: the guard first, then the check, the NOT NULLs and the
// unique index. Data is untouched.
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop trigger if exists leads_guard_job_stage on public.leads`.execute(db);
  await sql`drop function if exists public.leads_guard_job_stage()`.execute(db);
  await sql`alter table public.orders drop constraint if exists orders_lead_cycle_pair_check`.execute(db);
  await sql`alter table public.lead_import_baselines alter column cycle drop not null`.execute(db);
  await sql`alter table public.appointment_events alter column cycle drop not null`.execute(db);
  await sql`alter table public.appointments alter column cycle drop not null`.execute(db);
  await sql`alter table public.lead_interactions alter column cycle drop not null`.execute(db);
  await sql`alter table public.lead_stage_events alter column cycle drop not null`.execute(db);
  await sql`drop index if exists public.leads_one_live_per_customer_idx`.execute(db);
}
