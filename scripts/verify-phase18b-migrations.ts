// Phase 18B rollback-only migration rehearsal. Operator tool, never imported by the app.
//
//   node --import tsx scripts/verify-phase18b-migrations.ts --db-url postgresql://127.0.0.1:55439/drapeworks_priority_local
//   node --import tsx scripts/verify-phase18b-migrations.ts            # uses DATABASE_URL from .env (PRODUCTION)
//
// The target comes ONLY from --db-url <url> or DATABASE_URL. A bare positional
// URL is refused: it used to be ignored and the run silently fell back to .env
// (production). The first line printed names the target database.
import "dotenv/config";

import path from "node:path";
import { pathToFileURL } from "node:url";

import { Kysely, PostgresDialect, sql } from "kysely";
import { Pool } from "pg";

import { up as jobsCyclesColumns } from "../data/migrations/20261214110000_jobs_cycles_columns";
import { up as leadStageEventKinds } from "../data/migrations/20261214110100_lead_stage_event_kinds";
import { up as orderQuoteCycleColumns } from "../data/migrations/20261214110200_order_quote_cycle_columns";
import { up as leadLinkActorAllowsCycle } from "../data/migrations/20261214110300_lead_link_actor_allows_cycle";
import { up as cycleStampingTriggers } from "../data/migrations/20261214110400_cycle_stamping_triggers";
import { up as cycleAwareLeadRefresh } from "../data/migrations/20261214110500_cycle_aware_lead_refresh";
import { up as leadLegacyQuotes } from "../data/migrations/20261214110600_lead_legacy_quotes";
import { up as leadLegacyQuotesRls } from "../data/migrations/20261214110700_lead_legacy_quotes_rls";
import { up as quoteValidDaysDefault } from "../data/migrations/20261214110800_quote_valid_days_default";
import { up as jobsCyclesBackfill } from "../data/migrations/20261214110900_jobs_cycles_backfill";
import { up as deriveLeadFromJobs } from "../data/migrations/20261214111000_derive_lead_from_jobs";
import { up as enableLeadDerive } from "../data/migrations/20261214111100_enable_lead_derive";
import { up as depositAdminOnly } from "../data/migrations/20261214111200_deposit_admin_only";

const CUSTOMER = "00000000-0000-4000-8000-00000018b101";
const CUSTOMER_SECOND = "00000000-0000-4000-8000-00000018b102";
const CUSTOMER_DERIVE = "00000000-0000-4000-8000-00000018b103";
const CUSTOMER_CYCLE_TWO = "00000000-0000-4000-8000-00000018b104";
const CUSTOMER_DRAFT = "00000000-0000-4000-8000-00000018b105";
const LEAD = "00000000-0000-4000-8000-00000018b201";
const LEAD_SECOND = "00000000-0000-4000-8000-00000018b202";
const LEAD_DERIVE = "00000000-0000-4000-8000-00000018b203";
const LEAD_CYCLE_TWO = "00000000-0000-4000-8000-00000018b204";
const LEAD_DRAFT = "00000000-0000-4000-8000-00000018b205";
const ORDER_LINK = "00000000-0000-4000-8000-00000018b301";
const ORDER_SECOND_A = "00000000-0000-4000-8000-00000018b302";
const ORDER_SECOND_B = "00000000-0000-4000-8000-00000018b303";
const ORDER_DERIVE = "00000000-0000-4000-8000-00000018b304";
const ORDER_OTHER_CYCLE = "00000000-0000-4000-8000-00000018b305";
const ORDER_DRAFT = "00000000-0000-4000-8000-00000018b306";

// --------------------------------------------------------------------------
// Enforce SQL exported for the coordinator's later migration file
// --------------------------------------------------------------------------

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

export async function applyPhase18bEnforce(db: Kysely<unknown>): Promise<void> {
  await sql.raw(phase18bEnforcePreflightSql).execute(db);
  for (const statement of phase18bEnforceSchemaStatements) {
    await sql.raw(statement).execute(db);
  }
}

export async function phase18bViolationCounts(db: Kysely<unknown>) {
  const result = await sql<Record<string, number>>`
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
    select
      (select count(*)::int from (
        select customer_id from public.leads
        where customer_id is not null and not is_archived and merged_into_lead_id is null
        group by customer_id having count(*) > 1
      ) d) as shared_customer_lead_groups,
      (
        (select count(*)::int from public.lead_stage_events where cycle is null)
        + (select count(*)::int from public.lead_interactions where cycle is null)
        + (select count(*)::int from public.appointments where cycle is null)
        + (select count(*)::int from public.appointment_events where cycle is null)
        + (select count(*)::int from public.lead_import_baselines where cycle is null)
      ) as child_rows_null_cycle,
      (select count(*)::int from public.orders where (lead_id is null) <> (lead_cycle is null)) as orders_lead_cycle_pair_mismatch,
      (select count(*)::int from public.leads l
        where l.merged_into_lead_id is null
          and l.funnel_stage in ('Lost', 'Not Qualified')
          and exists (
            select 1 from public.orders o
            where o.lead_id = l.id and o.lead_cycle = l.cycle and not o.is_draft and o.stage = 'quote'
          )) as closed_leads_with_live_current_quote,
      -- E-S1: an all-declined current enquiry does not lock the lead.
      (select count(*)::int from public.leads l join bands b on b.id = l.id
        where b.order_jobs + b.sent_quotes + b.draft_quotes > 0
          and not (
            (b.order_jobs > 0 and l.funnel_stage = 'Won')
            or (b.order_jobs = 0 and b.sent_quotes > 0 and l.funnel_stage in ('Decision Pending', 'Collect Deposit'))
            or (b.order_jobs = 0 and b.sent_quotes = 0 and b.draft_quotes > 0 and l.funnel_stage = 'Send Quotation')
          )) as leads_outside_job_band,
      (select count(*)::int from public.orders o join public.leads l on l.id = o.lead_id
        where o.stage = 'quote' and not o.is_draft and o.lead_cycle is distinct from l.cycle) as live_quote_jobs_outside_current_cycle
  `.execute(db);
  return result.rows[0];
}

// --------------------------------------------------------------------------
// rollback-only rehearsal
// --------------------------------------------------------------------------

async function expectFailure(db: Kysely<unknown>, label: string, run: () => Promise<unknown>, savepoint: string) {
  await sql`savepoint ${sql.raw(savepoint)}`.execute(db);
  try {
    await run();
  } catch (error) {
    await sql`rollback to savepoint ${sql.raw(savepoint)}`.execute(db);
    console.log(`ok — ${label} rejected: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    return;
  }
  throw new Error(`Expected ${label} to be rejected, but it succeeded`);
}

async function insertVerifyLead(db: Kysely<unknown>, id: string, ref: string, customerId: string, ownerId: string) {
  await sql`
    insert into public.leads(id,lead_ref,contact_channel,name,mobile,lead_status,customer_id,owner_id)
    values (${id},${ref},'Other','Verify Synthetic','81239999','Active',${customerId},${ownerId})
    on conflict (id) do nothing
  `.execute(db);
}

async function insertVerifyOrder(
  db: Kysely<unknown>,
  id: string,
  displayId: string,
  seq: number,
  customerId: string,
  consultantId: string,
  leadId: string | null,
  status = "order_recorded",
) {
  // displayId/seq are placeholders: orders_assign_display_id allocates the
  // real DW number on every insert. The fixed row id is what matters here.
  void displayId;
  await sql`
    insert into public.orders(id,display_id,seq_year,seq_num,customer_id,consultant_id,lead_id,current_status,price_quoted_cents,deposit_cents)
    values (${id},'',2099,${seq},${customerId},${consultantId},${leadId},${status},10000,0)
    on conflict (id) do nothing
  `.execute(db);
}

async function leadState(db: Kysely<unknown>, leadId: string) {
  const result = await sql<{ funnel_stage: string; last_outcome: string | null; closure_reason: string | null }>`
    select funnel_stage, last_outcome, closure_reason from public.leads where id = ${leadId}::uuid
  `.execute(db);
  return result.rows[0];
}

export function parseVerifyArgs(argv: string[], env: NodeJS.ProcessEnv): { connectionString: string; local: boolean } {
  const args = argv.slice(2);
  const flag = args.indexOf("--db-url");
  const flagValue = flag >= 0 ? args[flag + 1] : undefined;
  if (flag >= 0 && (!flagValue || flagValue.startsWith("--"))) throw new Error("--db-url needs a connection string");
  const stray = args.filter((arg, index) => !(flag >= 0 && (index === flag || index === flag + 1)));
  if (stray.length > 0) {
    throw new Error(
      `Unexpected argument ${JSON.stringify(stray[0])}. Pass the target as --db-url <url> (or set DATABASE_URL); `
        + "a positional URL is refused so a run can never fall back to .env by accident.",
    );
  }
  const connectionString = flagValue ?? env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set (or pass --db-url)");
  return { connectionString, local: isLocalConnection(connectionString) };
}

function isLocalConnection(connectionString: string): boolean {
  try {
    const host = new URL(connectionString).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

async function main() {
  const { connectionString, local } = parseVerifyArgs(process.argv, process.env);
  console.log(`Database: ${local ? "LOCAL" : "PRODUCTION"} (${new URL(connectionString).hostname})`);
  const pooled = new Kysely<unknown>({
    dialect: new PostgresDialect({
      pool: new Pool({ connectionString, max: 1, ssl: local ? false : { rejectUnauthorized: false } }),
    }),
  });

  try {
    await pooled.connection().execute(async (db) => {
      await sql`begin`.execute(db);
      try {
        await sql`set local lock_timeout = '2s'`.execute(db);

        const expanded = await sql<{ present: boolean }>`
          select exists (
            select 1 from pg_attribute
            where attrelid = 'public.leads'::regclass and attname = 'cycle' and not attisdropped
          ) as present
        `.execute(db);
        const alreadyExpanded = Boolean(expanded.rows[0]?.present);

        const preBackfill = alreadyExpanded ? null : (await sql<Record<string, number>>`
          select
            (select count(*)::int from public.lead_stage_events) as stage_events,
            (select count(*)::int from public.lead_interactions) as interactions,
            (select count(*)::int from public.appointments) as appointments,
            (select count(*)::int from public.appointment_events) as appointment_events,
            (select count(*)::int from public.lead_import_baselines) as baselines,
            (select count(*)::int from public.orders where lead_id is not null) as linked_orders
        `.execute(db)).rows[0];
        const beforeRollups = (await sql<Record<string, unknown>>`
          select id, unanswered_followups, last_contact_at, last_customer_response_at, last_message_by
            from public.leads order by id
        `.execute(db)).rows;

        if (!alreadyExpanded) {
          for (const migration of [
            jobsCyclesColumns,
            leadStageEventKinds,
            orderQuoteCycleColumns,
            leadLinkActorAllowsCycle,
            cycleStampingTriggers,
            cycleAwareLeadRefresh,
            leadLegacyQuotes,
            leadLegacyQuotesRls,
            quoteValidDaysDefault,
            jobsCyclesBackfill,
            deriveLeadFromJobs,
          ]) await migration(db);
          console.log("ok — 18B expand migrations applied inside the rollback-only transaction");
        } else {
          console.log("ok — 18B expand schema already present");
        }
        await enableLeadDerive(db);
        await depositAdminOnly(db);
        console.log("ok — enable-derive and deposit-admin-only pre-push migrations apply");

        if (preBackfill) {
          const nulls = await sql<Record<string, number>>`
            select
              (select count(*)::int from public.lead_stage_events where cycle is null) as stage_events,
              (select count(*)::int from public.lead_interactions where cycle is null) as interactions,
              (select count(*)::int from public.appointments where cycle is null) as appointments,
              (select count(*)::int from public.appointment_events where cycle is null) as appointment_events,
              (select count(*)::int from public.lead_import_baselines where cycle is null) as baselines,
              (select count(*)::int from public.orders where lead_id is not null and lead_cycle is null) as linked_orders
          `.execute(db);
          const left = Object.values(nulls.rows[0]).reduce((sum, value) => sum + Number(value), 0);
          if (left !== 0) throw new Error(`Backfill left null cycles: ${JSON.stringify(nulls.rows[0])}`);
          console.log(`ok — backfill filled cycle one on ${preBackfill.stage_events} stage events, ${preBackfill.interactions} interactions, ${preBackfill.appointments} appointments, ${preBackfill.appointment_events} appointment events, ${preBackfill.baselines} baselines, ${preBackfill.linked_orders} linked orders`);
        }

        const enabled = await sql<{ orders_updated: boolean; interactions_refresh: boolean }>`
          select
            coalesce((select tgenabled <> 'D' from pg_trigger where tgname = 'orders_set_updated_at'), false) as orders_updated,
            coalesce((select tgenabled <> 'D' from pg_trigger where tgname = 'lead_interactions_refresh_lead'), false) as interactions_refresh
        `.execute(db);
        if (!enabled.rows[0]?.orders_updated || !enabled.rows[0]?.interactions_refresh) {
          throw new Error("Backfill did not re-enable orders_set_updated_at / lead_interactions_refresh_lead");
        }
        console.log("ok — backfill re-enabled both disabled triggers");

        for (const row of beforeRollups) {
          await sql`select public.refresh_lead_interaction_state(${String(row.id)}::uuid)`.execute(db);
        }
        const afterRollups = (await sql<Record<string, unknown>>`
          select id, unanswered_followups, last_contact_at, last_customer_response_at, last_message_by
            from public.leads order by id
        `.execute(db)).rows;
        if (JSON.stringify(beforeRollups) !== JSON.stringify(afterRollups)) {
          throw new Error("Cycle-aware refresh changed existing interaction rollups");
        }
        console.log(`ok — refresh is a no-op for ${beforeRollups.length} existing leads after the cycle-one backfill`);

        const admin = (await sql<{ id: string }>`
          select id from public.profiles where role = 'admin' and is_active order by created_at limit 1
        `.execute(db)).rows[0];
        const consultant = (await sql<{ id: string }>`
          select id from public.profiles where role in ('consultant','admin') and is_active
          order by (role = 'consultant') desc, created_at limit 1
        `.execute(db)).rows[0];
        if (!admin || !consultant) throw new Error("Need active admin and consultant/admin profiles for verification");
        const CONSULTANT = consultant.id;

        await sql`
          insert into public.customers(id,name,mobile,mobile_key) values
            (${CUSTOMER},'Verify Synthetic One','81239991','81239991'),
            (${CUSTOMER_SECOND},'Verify Synthetic Two','81239992','81239992'),
            (${CUSTOMER_DERIVE},'Verify Synthetic Three','81239993','81239993'),
            (${CUSTOMER_CYCLE_TWO},'Verify Synthetic Four','81239994','81239994'),
            (${CUSTOMER_DRAFT},'Verify Synthetic Five','81239995','81239995')
          on conflict (id) do nothing
        `.execute(db);
        for (const [id, ref, customerId] of [
          [LEAD, "VERIFY-18B-L001", CUSTOMER],
          [LEAD_SECOND, "VERIFY-18B-L002", CUSTOMER_SECOND],
          [LEAD_DERIVE, "VERIFY-18B-L003", CUSTOMER_DERIVE],
          [LEAD_CYCLE_TWO, "VERIFY-18B-L004", CUSTOMER_CYCLE_TWO],
          [LEAD_DRAFT, "VERIFY-18B-L005", CUSTOMER_DRAFT],
        ] as const) await insertVerifyLead(db, id, ref, customerId, CONSULTANT);
        await sql`update public.leads set cycle = 2 where id = ${LEAD_CYCLE_TWO}::uuid`.execute(db);

        // Old-code-shaped writes omit every new column. Stamping fills them;
        // one lead may hold more than one job now.
        await sql`
          insert into public.lead_stage_events(lead_id,from_stage,to_stage,changed_at,source)
          values (${LEAD},null,'Qualify Lead',now(),'user')
        `.execute(db);
        const stampedEvent = await sql<{ kind: string; cycle: number | null }>`
          select kind, cycle from public.lead_stage_events where lead_id = ${LEAD}::uuid order by created_at desc limit 1
        `.execute(db);
        if (stampedEvent.rows[0]?.kind !== "stage" || stampedEvent.rows[0]?.cycle !== 1) {
          throw new Error(`lead_stage_events stamping failed: ${JSON.stringify(stampedEvent.rows[0])}`);
        }
        console.log("ok — old-code lead_stage_events insert gets kind 'stage' and cycle one");

        await insertVerifyOrder(db, ORDER_SECOND_A, "VERIFY-18B-002", 2, CUSTOMER_SECOND, CONSULTANT, LEAD_SECOND);
        await insertVerifyOrder(db, ORDER_SECOND_B, "VERIFY-18B-003", 3, CUSTOMER_SECOND, CONSULTANT, LEAD_SECOND);
        const secondCycles = (await sql<{ lead_cycle: number | null }>`
          select lead_cycle from public.orders where id in (${ORDER_SECOND_A}::uuid, ${ORDER_SECOND_B}::uuid) order by id
        `.execute(db)).rows;
        if (secondCycles.length !== 2 || secondCycles.some((row) => row.lead_cycle !== 1)) {
          throw new Error(`order stamping failed: ${JSON.stringify(secondCycles)}`);
        }
        await sql`insert into public.order_status_events(order_id,status,note,created_by) values (${ORDER_SECOND_A},'quotation_sent','verify sent quote',${CONSULTANT})`.execute(db);
        console.log("ok — two old-code-shaped orders on one lead insert and stamp lead_cycle one");

        await sql`
          insert into public.lead_interactions(lead_id,occurred_at,direction,interaction_type,cycle)
          values (${LEAD},now(),'Outbound','Follow-Up',9)
        `.execute(db);
        const explicit = await sql<{ cycle: number | null }>`
          select cycle from public.lead_interactions where lead_id = ${LEAD}::uuid and cycle = 9
        `.execute(db);
        if (!explicit.rows[0]) throw new Error("An explicitly supplied child cycle was overwritten");
        console.log("ok — explicit child cycles are preserved (stamping fills nulls only)");
        await sql`update public.lead_interactions set cycle = 1 where lead_id = ${LEAD}::uuid and cycle = 9`.execute(db);

        // Linking a locked order under the deployed lead-link actor must not
        // trip the lock merely because the stamp trigger adds lead_cycle.
        await insertVerifyOrder(db, ORDER_LINK, "VERIFY-18B-001", 1, CUSTOMER, CONSULTANT, null, "po_ready");
        await sql`select set_config('app.lead_link_actor', ${CONSULTANT}, true)`.execute(db);
        await sql`update public.orders set lead_id = ${LEAD} where id = ${ORDER_LINK}::uuid`.execute(db);
        await sql`select set_config('app.lead_link_actor', '', true)`.execute(db);
        const linked = await sql<{ lead_cycle: number | null }>`select lead_cycle from public.orders where id = ${ORDER_LINK}::uuid`.execute(db);
        if (linked.rows[0]?.lead_cycle !== 1) throw new Error("Locked-order lead link did not keep the stamped cycle");
        console.log("ok — lead-link actor on a locked order accepts the stamped lead_cycle");

        // Derivation bands. Status events drive the order through the normal
        // flow; the derive trigger alone must write the lead.
        await insertVerifyOrder(db, ORDER_DERIVE, "VERIFY-18B-004", 4, CUSTOMER_DERIVE, CONSULTANT, LEAD_DERIVE);
        let state = await leadState(db, LEAD_DERIVE);
        if (state?.funnel_stage !== "Send Quotation") throw new Error(`draft quote band expected Send Quotation, got ${state?.funnel_stage}`);
        await sql`insert into public.order_status_events(order_id,status,note,created_by) values (${ORDER_DERIVE},'quotation_sent','verify sent',${CONSULTANT})`.execute(db);
        state = await leadState(db, LEAD_DERIVE);
        if (state?.funnel_stage !== "Decision Pending" || state.last_outcome !== "Quotation Sent") {
          throw new Error(`sent quote band failed: ${JSON.stringify(state)}`);
        }
        await sql`update public.leads set funnel_stage = 'Collect Deposit' where id = ${LEAD_DERIVE}::uuid`.execute(db);
        await sql`insert into public.order_status_events(order_id,status,note,created_by) values (${ORDER_DERIVE},'quotation_sent','same-status note',${CONSULTANT})`.execute(db);
        state = await leadState(db, LEAD_DERIVE);
        if (state?.funnel_stage !== "Collect Deposit") throw new Error("manual Collect Deposit inside the band was not kept");
        console.log("ok — sent quote derives Decision Pending and manual Collect Deposit is kept");

        await sql`insert into public.order_status_events(order_id,status,note,created_by) values (${ORDER_DERIVE},'deposit_received','verify deposit',${CONSULTANT})`.execute(db);
        state = await leadState(db, LEAD_DERIVE);
        if (state?.funnel_stage !== "Won" || state.last_outcome !== "Customer Confirmed") {
          throw new Error(`deposit order band failed: ${JSON.stringify(state)}`);
        }
        await sql`insert into public.order_status_events(order_id,status,note,created_by) values (${ORDER_DERIVE},'quotation_sent','admin revert',${CONSULTANT})`.execute(db);
        state = await leadState(db, LEAD_DERIVE);
        if (state?.funnel_stage !== "Decision Pending") throw new Error("deposit revert did not derive Decision Pending");
        console.log("ok — deposit derives Won and admin revert derives Decision Pending");

        await sql`insert into public.order_status_events(order_id,status,note,created_by) values (${ORDER_DERIVE},'quotation_sent','decline note',${CONSULTANT})`.execute(db);
        await sql`
          update public.orders
             set declined_at = now(), declined_by = ${CONSULTANT}::uuid,
                 declined_reason = 'Price / Budget', declined_note = 'verify decline'
           where id = ${ORDER_DERIVE}::uuid
        `.execute(db);
        state = await leadState(db, LEAD_DERIVE);
        if (state?.funnel_stage !== "Lost" || state.closure_reason !== "Price / Budget" || state.last_outcome !== "Customer Declined") {
          throw new Error(`all-declined band failed: ${JSON.stringify(state)}`);
        }
        console.log("ok — all-declined derives Lost with the latest decline reason");

        // Jobs outside the current cycle and is_draft jobs never derive.
        const beforeOtherCycle = await leadState(db, LEAD_CYCLE_TWO);
        await sql`
          insert into public.orders(id,display_id,seq_year,seq_num,customer_id,consultant_id,lead_id,lead_cycle,current_status,price_quoted_cents,deposit_cents)
          values (${ORDER_OTHER_CYCLE},'VERIFY-18B-005',2099,5,${CUSTOMER_CYCLE_TWO},${CONSULTANT},${LEAD_CYCLE_TWO},1,'order_recorded',10000,0)
        `.execute(db);
        const cycleTwoState = await leadState(db, LEAD_CYCLE_TWO);
        if (cycleTwoState?.funnel_stage !== beforeOtherCycle?.funnel_stage) {
          throw new Error(`A job outside the current cycle derived the lead: ${JSON.stringify({ before: beforeOtherCycle, after: cycleTwoState })}`);
        }
        // Keep no live quote outside its lead's current cycle once the proof is done.
        await sql`update public.orders set lead_cycle = 2 where id = ${ORDER_OTHER_CYCLE}::uuid`.execute(db);
        await sql`
          insert into public.orders(id,display_id,seq_year,seq_num,customer_id,consultant_id,lead_id,current_status,price_quoted_cents,deposit_cents,is_draft)
          values (${ORDER_DRAFT},'VERIFY-18B-006',2099,6,${CUSTOMER_DRAFT},${CONSULTANT},${LEAD_DRAFT},'order_recorded',10000,0,true)
        `.execute(db);
        const draftState = await leadState(db, LEAD_DRAFT);
        if (draftState?.funnel_stage === "Send Quotation") throw new Error("An is_draft job derived the lead");
        console.log("ok — other-cycle jobs and is_draft jobs are ignored by derivation");

        // Enforce preflight: prove one blocking row is refused, roll the row
        // back, then apply the real enforce only when the database itself is clean.
        const baselineCounts = await phase18bViolationCounts(db);
        await sql`
          insert into public.lead_stage_events(lead_id,from_stage,to_stage,changed_at,source,cycle)
          values (${LEAD},null,'Qualify Lead',now(),'user',1)
        `.execute(db);
        await sql`update public.lead_stage_events set cycle = null where lead_id = ${LEAD}::uuid and cycle = 1`.execute(db);
        const blockedCounts = await phase18bViolationCounts(db);
        if (Number(blockedCounts.child_rows_null_cycle) <= Number(baselineCounts.child_rows_null_cycle)) {
          throw new Error("Verifier setup failed to create a null-cycle blocking row");
        }
        await expectFailure(db, "enforce preflight with a null-cycle child row", () => applyPhase18bEnforce(db), "sp_enforce_blocked");
        await sql`update public.lead_stage_events set cycle = 1 where lead_id = ${LEAD}::uuid and cycle is null`.execute(db);

        const cleanCounts = await phase18bViolationCounts(db);
        const cleanTotal = Object.values(cleanCounts).reduce((sum, value) => sum + Number(value), 0);
        if (cleanTotal === 0) {
          await applyPhase18bEnforce(db);
          console.log("ok — enforce preflight passes and enforce schema applies on clean data");

          await expectFailure(db, "guard moving a lead with a live sent quote to Lost", async () => {
            // closure_reason is supplied so only the job-stage guard can refuse this write.
            await sql`update public.leads set funnel_stage = 'Lost', closure_reason = 'Other' where id = ${LEAD_SECOND}::uuid`.execute(db);
          }, "sp_guard_lost");
          console.log("ok — guard uses live current-cycle jobs and reports the blocking job");
        } else {
          console.log(`note — existing database is not enforce-clean in this rehearsal (${JSON.stringify(cleanCounts)}); blocking-row refusal was still proven. Re-run after repair execute for the clean-data enforce pass.`);
        }

        console.log("All Phase 18B migration gates that can run against this data passed; rolling back verification transaction.");
      } finally {
        await sql`rollback`.execute(db);
      }
    });
  } finally {
    await pooled.destroy();
  }
}

const invokedAsScript = Boolean(process.argv[1])
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedAsScript) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
