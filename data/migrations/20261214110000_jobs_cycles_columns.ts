import { sql, type Kysely } from "kysely";

// Phase 18B expands a lead into enquiry cycles. Every child cycle column is
// nullable here: old code must keep writing rows before the stamping triggers
// and repair backfill exist, and the enforce migration owns NOT NULL later.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table public.leads
      add column cycle integer not null default 1 check (cycle >= 1),
      add column merged_into_lead_id uuid references public.leads(id) on delete restrict check (merged_into_lead_id <> id),
      add column merged_at timestamptz,
      add column estimated_value_cents integer check (estimated_value_cents >= 0)
  `.execute(db);

  await sql`alter table public.lead_stage_events add column cycle integer`.execute(db);
  await sql`alter table public.lead_interactions add column cycle integer`.execute(db);
  await sql`alter table public.appointments add column cycle integer`.execute(db);
  await sql`alter table public.appointment_events add column cycle integer`.execute(db);
  await sql`alter table public.lead_import_baselines add column cycle integer`.execute(db);

  await sql`create index leads_merged_into_lead_idx on public.leads (merged_into_lead_id) where merged_into_lead_id is not null`.execute(db);
  await sql`create index lead_stage_events_lead_cycle_idx on public.lead_stage_events (lead_id, cycle)`.execute(db);
  await sql`create index lead_interactions_lead_cycle_idx on public.lead_interactions (lead_id, cycle)`.execute(db);
  await sql`create index appointments_lead_cycle_idx on public.appointments (lead_id, cycle)`.execute(db);
  await sql`create index appointment_events_lead_cycle_idx on public.appointment_events (lead_id, cycle)`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop index if exists public.appointment_events_lead_cycle_idx`.execute(db);
  await sql`drop index if exists public.appointments_lead_cycle_idx`.execute(db);
  await sql`drop index if exists public.lead_interactions_lead_cycle_idx`.execute(db);
  await sql`drop index if exists public.lead_stage_events_lead_cycle_idx`.execute(db);
  await sql`drop index if exists public.leads_merged_into_lead_idx`.execute(db);

  await sql`alter table public.lead_import_baselines drop column if exists cycle`.execute(db);
  await sql`alter table public.appointment_events drop column if exists cycle`.execute(db);
  await sql`alter table public.appointments drop column if exists cycle`.execute(db);
  await sql`alter table public.lead_interactions drop column if exists cycle`.execute(db);
  await sql`alter table public.lead_stage_events drop column if exists cycle`.execute(db);
  await sql`
    alter table public.leads
      drop column if exists estimated_value_cents,
      drop column if exists merged_at,
      drop column if exists merged_into_lead_id,
      drop column if exists cycle
  `.execute(db);
}
