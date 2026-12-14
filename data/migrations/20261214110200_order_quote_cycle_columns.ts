import { sql, type Kysely } from "kysely";

// Orders become quote/order/declined jobs in one lead cycle. All columns are
// additive and nullable where old writers can omit them; the one-lead-one-job
// index is removed because a customer may legitimately compare several quotes
// in one enquiry cycle.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table public.orders
      add column lead_cycle integer,
      add column declined_at timestamptz,
      add column declined_by uuid references public.profiles(id),
      add column declined_reason public.lead_closure_reason,
      add column declined_note text,
      add column submission_key uuid
  `.execute(db);
  await sql`
    alter table public.orders
      add constraint orders_declined_fields_all_or_nothing
        check (
          (declined_at is null and declined_by is null and declined_reason is null)
          or (declined_at is not null and declined_by is not null and declined_reason is not null)
        ),
      add constraint orders_declined_only_at_quote_status
        check (
          declined_at is null
          or current_status in ('order_recorded'::public.fulfilment_status, 'quotation_sent'::public.fulfilment_status)
        )
  `.execute(db);
  await sql`
    alter table public.orders
      add column stage text generated always as (
        case
          when declined_at is not null then 'declined'
          when current_status in ('order_recorded'::public.fulfilment_status, 'quotation_sent'::public.fulfilment_status) then 'quote'
          else 'order'
        end
      ) stored
  `.execute(db);
  await sql`
    create unique index orders_submission_key_unique
      on public.orders (submission_key)
      where submission_key is not null
  `.execute(db);
  await sql`drop index if exists public.orders_lead_id_unique`.execute(db);
  await sql`
    create index orders_lead_cycle_idx
      on public.orders (lead_id, lead_cycle)
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop index if exists public.orders_lead_cycle_idx`.execute(db);
  // Recreate the pre-18B uniqueness rule. If real post-18B data already has a
  // second live job on a lead, this rollback is rightly refused as a data
  // decision rather than silently dropping jobs.
  await sql`
    create unique index orders_lead_id_unique
      on public.orders (lead_id)
      where lead_id is not null
  `.execute(db);
  await sql`drop index if exists public.orders_submission_key_unique`.execute(db);
  await sql`
    alter table public.orders
      drop column if exists stage,
      drop constraint if exists orders_declined_only_at_quote_status,
      drop constraint if exists orders_declined_fields_all_or_nothing,
      drop column if exists submission_key,
      drop column if exists declined_note,
      drop column if exists declined_reason,
      drop column if exists declined_by,
      drop column if exists declined_at,
      drop column if exists lead_cycle
  `.execute(db);
}
