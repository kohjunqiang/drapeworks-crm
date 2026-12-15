import { sql, type Kysely } from "kysely";

// Phase 18C enforce (decision 2026-12-14 (b)). Runs only after the repair
// dry run is clean and the 18C code is live:
//
//   1. preflight — one readable refusal with every blocking count at once
//      (non-legacy deposited orders without even a voided deposit payment row,
//      and non-voided pending payments whose update is more than one day old);
//   2. the completion guard trigger. Legacy orders keep the tick-box path;
//      same-status notes on completed orders are unaffected.
//
// The cutoff below is intentionally a SQL literal twin of PAYMENTS_GO_LIVE in
// src/lib/payments/legacy.ts. The legacy-cutoff test pins them together.
export const phase18cEnforcePreflightSql = String.raw`
do $$
declare
  v_missing_deposit integer;
  v_stale_pending integer;
begin
  select count(*)::int into v_missing_deposit
    from public.orders orders
    where orders.deposit_cents > 0
      and orders.current_status in (
        'deposit_received'::public.fulfilment_status,
        'po_ready'::public.fulfilment_status,
        'sent_to_vendor'::public.fulfilment_status,
        'sent_logistic'::public.fulfilment_status,
        'shipping_sg'::public.fulfilment_status,
        'delivered_checked'::public.fulfilment_status,
        'fulfilment'::public.fulfilment_status,
        'installation_completed'::public.fulfilment_status,
        'completed'::public.fulfilment_status
      )
      and coalesce((
        select min(ose.created_at)
        from public.order_status_events ose
        where ose.order_id = orders.id
          and ose.status = 'deposit_received'::public.fulfilment_status
      ), orders.created_at) >= '2026-12-15T07:46:00+08:00'::timestamptz
      and not exists (
        select 1
        from public.order_payments op
        where op.order_id = orders.id
          and op.kind = 'deposit'
      );

  select count(*)::int into v_stale_pending
    from public.order_payments op
    where op.voided_at is null
      and op.state = 'pending'
      and op.updated_at < now() - interval '1 day';

  if v_missing_deposit > 0 or v_stale_pending > 0 then
    raise exception 'phase 18C enforce preflight failed: non_legacy_orders_missing_deposit_rows=%, stale_pending_payment_rows=%',
      v_missing_deposit, v_stale_pending
      using errcode = 'check_violation';
  end if;
end
$$;
`;

export const phase18cEnforceSchemaStatements = [
  String.raw`
    create or replace function public.order_payments_guard_completion() returns trigger
    language plpgsql
    security definer
    set search_path = ''
    as $$
    declare
      v_current_status public.fulfilment_status;
      v_order_created_at timestamptz;
      v_first_deposit_at timestamptz;
      v_is_legacy boolean;
      v_outstanding_cents integer;
      v_has_in_flight boolean;
    begin
      if new.status <> 'completed'::public.fulfilment_status then
        return new;
      end if;

      select orders.current_status, orders.created_at
        into v_current_status, v_order_created_at
        from public.orders orders
       where orders.id = new.order_id;

      if not found then
        return new;
      end if;
      if v_current_status = 'completed'::public.fulfilment_status then
        return new;
      end if;

      select min(ose.created_at)
        into v_first_deposit_at
        from public.order_status_events ose
       where ose.order_id = new.order_id
         and ose.status = 'deposit_received'::public.fulfilment_status;

      v_is_legacy := (
        v_current_status in (
          'deposit_received'::public.fulfilment_status,
          'po_ready'::public.fulfilment_status,
          'sent_to_vendor'::public.fulfilment_status,
          'sent_logistic'::public.fulfilment_status,
          'shipping_sg'::public.fulfilment_status,
          'delivered_checked'::public.fulfilment_status,
          'fulfilment'::public.fulfilment_status,
          'installation_completed'::public.fulfilment_status,
          'completed'::public.fulfilment_status
        )
        and coalesce(v_first_deposit_at, v_order_created_at) < '2026-12-15T07:46:00+08:00'::timestamptz
      );

      if v_is_legacy then
        return new;
      end if;

      select coalesce(om.outstanding_cents, 0)
        into v_outstanding_cents
        from public.order_money om
       where om.order_id = new.order_id;
      v_outstanding_cents := coalesce(v_outstanding_cents, 0);

      select exists (
        select 1
          from public.order_payments op
         where op.order_id = new.order_id
           and op.voided_at is null
           and op.state in ('pending', 'uncertain')
      ) into v_has_in_flight;

      if v_outstanding_cents > 0 or v_has_in_flight then
        raise exception 'payment_outstanding: outstanding_cents=%, payment_in_flight=%',
          v_outstanding_cents, v_has_in_flight
          using errcode = 'P18CP';
      end if;

      return new;
    end
    $$
  `,
  String.raw`
    create trigger order_payments_completion_guard
      before insert on public.order_status_events
      for each row execute function public.order_payments_guard_completion()
  `,
];

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(phase18cEnforcePreflightSql).execute(db);
  for (const statement of phase18cEnforceSchemaStatements) {
    await sql.raw(statement).execute(db);
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop trigger if exists order_payments_completion_guard on public.order_status_events`.execute(db);
  await sql`drop function if exists public.order_payments_guard_completion()`.execute(db);
}
