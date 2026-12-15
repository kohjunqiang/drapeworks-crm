import { sql, type Kysely } from "kysely";

// Phase 18 review finding #9: adoption during a mismatch is intentional, but
// completion must not close a post-cutover order whose linked Zoho invoice
// total differs from the order price. The application gate in
// src/lib/actions/status.ts is the first line; this trigger replacement is
// the database backstop for the same rule. Legacy orders, same-status notes
// on completed orders and overpayment completion stay exempt, exactly as in
// 20261215100000_order_payments_enforce.ts.
const guardWithInvoiceMatch = String.raw`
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
    v_invoice_mismatch boolean;
    v_invoiced_cents integer;
    v_quoted_cents integer;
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

    select coalesce(om.outstanding_cents, 0), om.invoice_mismatch, om.invoiced_cents, om.quoted_cents
      into v_outstanding_cents, v_invoice_mismatch, v_invoiced_cents, v_quoted_cents
      from public.order_money om
     where om.order_id = new.order_id;
    v_outstanding_cents := coalesce(v_outstanding_cents, 0);
    v_invoice_mismatch := coalesce(v_invoice_mismatch, false);

    select exists (
      select 1
        from public.order_payments op
       where op.order_id = new.order_id
         and op.voided_at is null
         and op.state in ('pending', 'uncertain')
    ) into v_has_in_flight;

    if v_has_in_flight then
      raise exception 'payment_outstanding: outstanding_cents=%, payment_in_flight=%',
        v_outstanding_cents, v_has_in_flight
        using errcode = 'P18CP';
    end if;

    if v_invoice_mismatch then
      raise exception 'invoice_total_mismatch: invoiced_cents=%, quoted_cents=%',
        v_invoiced_cents, v_quoted_cents
        using errcode = 'P18CP';
    end if;

    if v_outstanding_cents > 0 then
      raise exception 'payment_outstanding: outstanding_cents=%, payment_in_flight=%',
        v_outstanding_cents, v_has_in_flight
        using errcode = 'P18CP';
    end if;

    return new;
  end
  $$
`;

// Restores the function exactly as 20261215100000_order_payments_enforce.ts
// defined it, before the invoice-match refusal.
const guardWithoutInvoiceMatch = String.raw`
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
`;

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(guardWithInvoiceMatch).execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(guardWithoutInvoiceMatch).execute(db);
}
