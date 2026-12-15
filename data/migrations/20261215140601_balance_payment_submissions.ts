import { sql, type Kysely } from "kysely";

// Balance receipts are client-initiated financial writes. A stable submission
// UUID lets the server recognise the same receipt after a lost response while
// the order_money read model distinguishes a genuinely absent invoice from an
// unresolved invoice operation.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table public.order_payments
      add column submission_key uuid
  `.execute(db);

  await sql`
    create unique index order_payments_submission_key_unique
      on public.order_payments (submission_key)
      where submission_key is not null
  `.execute(db);

  await sql`
    create or replace view public.order_money
    with (security_invoker = true) as
    select
      base.order_id,
      base.quoted_cents,
      base.invoiced_cents,
      base.invoice_number,
      base.zoho_invoice_ready,
      coalesce(base.invoiced_cents, base.quoted_cents) as basis_cents,
      base.paid_cents,
      coalesce(base.invoiced_cents, base.quoted_cents) - base.paid_cents as outstanding_cents,
      (base.invoiced_cents is not null and base.invoiced_cents <> base.quoted_cents) as invoice_mismatch,
      base.in_flight,
      base.invoice_present,
      base.invoice_unresolved
    from (
      select
        o.id as order_id,
        o.price_quoted_cents as quoted_cents,
        case
          when l.invoice_id is not null and l.invoice_state = 'linked'
            then (l.document->>'totalCents')::integer
          else null
        end as invoiced_cents,
        case
          when l.invoice_id is not null
            then l.invoice_number
          else null
        end as invoice_number,
        (
          l.invoice_id is not null
          and l.invoice_state = 'linked'
          and l.claim_token is null
          and not coalesce(l.legacy_unresolved, false)
        ) as zoho_invoice_ready,
        coalesce(p.paid_cents, 0) as paid_cents,
        coalesce(p.in_flight, false) as in_flight,
        (l.invoice_id is not null) as invoice_present,
        coalesce((
          coalesce(l.legacy_unresolved, false)
          or (l.invoice_id is not null and l.invoice_state <> 'linked')
          or (l.invoice_id is null and l.invoice_state <> 'idle')
          or (l.claim_token is not null and coalesce(l.claim_kind, '') <> 'payment')
        ), false) as invoice_unresolved
      from public.orders o
      left join public.order_invoice_ledger l on l.order_id = o.id
      left join lateral (
        select
          coalesce(sum(op.amount_cents) filter (where op.voided_at is null and op.state = 'linked'), 0)::integer as paid_cents,
          coalesce(bool_or(op.state in ('pending', 'uncertain') and op.voided_at is null), false) as in_flight
        from public.order_payments op
        where op.order_id = o.id
      ) p on true
    ) base
  `.execute(db);
  await sql`revoke all on public.order_money from anon`.execute(db);
  await sql`grant select on public.order_money to authenticated`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`lock table public.order_payments in share row exclusive mode`.execute(db);
  const submissionKeys = await sql<{ has_keys: boolean }>`
    select exists(
      select 1
      from public.order_payments
      where submission_key is not null
    ) as has_keys
  `.execute(db);
  if (submissionKeys.rows[0]?.has_keys) {
    throw new Error("Cannot roll back balance payment submissions while submission keys exist; reconcile or preserve those receipts first.");
  }

  await sql`drop view public.order_money`.execute(db);
  await sql`
    create view public.order_money
    with (security_invoker = true) as
    select
      base.order_id,
      base.quoted_cents,
      base.invoiced_cents,
      base.invoice_number,
      base.zoho_invoice_ready,
      coalesce(base.invoiced_cents, base.quoted_cents) as basis_cents,
      base.paid_cents,
      coalesce(base.invoiced_cents, base.quoted_cents) - base.paid_cents as outstanding_cents,
      (base.invoiced_cents is not null and base.invoiced_cents <> base.quoted_cents) as invoice_mismatch,
      base.in_flight
    from (
      select
        o.id as order_id,
        o.price_quoted_cents as quoted_cents,
        case
          when l.invoice_id is not null and l.invoice_state = 'linked'
            then (l.document->>'totalCents')::integer
          else null
        end as invoiced_cents,
        case
          when l.invoice_id is not null and l.invoice_state = 'linked'
            then l.invoice_number
          else null
        end as invoice_number,
        (
          l.invoice_id is not null
          and l.invoice_state = 'linked'
          and l.claim_token is null
          and not coalesce(l.legacy_unresolved, false)
        ) as zoho_invoice_ready,
        coalesce(p.paid_cents, 0) as paid_cents,
        coalesce(p.in_flight, false) as in_flight
      from public.orders o
      left join public.order_invoice_ledger l on l.order_id = o.id
      left join lateral (
        select
          coalesce(sum(op.amount_cents) filter (where op.voided_at is null and op.state = 'linked'), 0)::integer as paid_cents,
          coalesce(bool_or(op.state in ('pending', 'uncertain') and op.voided_at is null), false) as in_flight
        from public.order_payments op
        where op.order_id = o.id
      ) p on true
    ) base
  `.execute(db);
  await sql`revoke all on public.order_money from anon`.execute(db);
  await sql`grant select on public.order_money to authenticated`.execute(db);

  await sql`drop index if exists public.order_payments_submission_key_unique`.execute(db);
  await sql`alter table public.order_payments drop column if exists submission_key`.execute(db);
}
