import { sql, type Kysely } from "kysely";

async function validatorWithoutBalanceNote(db: Kysely<unknown>, recovery: boolean) {
  await sql.raw(`create or replace function public.validate_status_transition() returns trigger language plpgsql as $$
  declare v_current public.fulfilment_status; v_flow text[] := array['order_recorded','quotation_sent','deposit_received','po_ready','sent_to_vendor','sent_logistic','shipping_sg','delivered_checked','fulfilment','installation_completed','completed']; v_current_idx int; v_new_idx int;
  begin
    select current_status into v_current from public.orders where id=new.order_id;
    v_current_idx:=array_position(v_flow,v_current::text); v_new_idx:=array_position(v_flow,new.status::text);
    if v_current_idx is null or v_new_idx is null then raise exception 'unknown status'; end if;
    if abs(v_new_idx-v_current_idx)<=1 then return new; end if;
    ${recovery ? `if v_current::text='order_recorded' and new.status::text='deposit_received' and exists(select 1 from public.order_invoice_recovery_permits p where p.order_id=new.order_id and p.transaction_id=txid_current() and p.actor_id=new.created_by) then return new; end if;` : ""}
    raise exception 'invalid status transition: % -> %',v_current,new.status;
  end $$`).execute(db);
}

async function validatorWithBalanceNote(db: Kysely<unknown>, recovery: boolean) {
  await sql.raw(`create or replace function public.validate_status_transition() returns trigger language plpgsql as $$
  declare v_current public.fulfilment_status; v_flow text[] := array['order_recorded','quotation_sent','deposit_received','po_ready','sent_to_vendor','sent_logistic','shipping_sg','delivered_checked','fulfilment','installation_completed','completed']; v_current_idx int; v_new_idx int;
  begin
    select current_status into v_current from public.orders where id=new.order_id;
    v_current_idx:=array_position(v_flow,v_current::text); v_new_idx:=array_position(v_flow,new.status::text);
    if v_current_idx is null or v_new_idx is null then raise exception 'unknown status'; end if;
    if abs(v_new_idx-v_current_idx)<=1 then return new; end if;
    if v_current::text='fulfilment' and new.status::text='completed' and split_part(coalesce(new.note,''),chr(10),1)='Confirmed remaining balance received in full.' then return new; end if;
    ${recovery ? `if v_current::text='order_recorded' and new.status::text='deposit_received' and exists(select 1 from public.order_invoice_recovery_permits p where p.order_id=new.order_id and p.transaction_id=txid_current() and p.actor_id=new.created_by) then return new; end if;` : ""}
    raise exception 'invalid status transition: % -> %',v_current,new.status;
  end $$`).execute(db);
}

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table public.order_payments (
      id uuid primary key default gen_random_uuid(),
      order_id uuid not null references public.orders(id) on delete restrict,
      kind text not null check (kind in ('deposit', 'balance', 'other')),
      amount_cents integer not null check (amount_cents > 0),
      received_on date not null,
      source text not null check (source in ('zoho', 'crm_recorded', 'legacy_checkbox', 'admin_settlement')),
      state text not null default 'linked' check (state in ('pending', 'uncertain', 'linked', 'released')),
      claim_token uuid,
      reference text unique,
      zoho_payment_id text unique,
      zoho_payment_number text,
      note text,
      recorded_by uuid not null references public.profiles(id),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      voided_at timestamptz,
      voided_by uuid references public.profiles(id),
      void_reason text,
      constraint order_payments_void_triple check (
        (voided_at is null and voided_by is null and void_reason is null)
        or (
          voided_at is not null
          and voided_by is not null
          and nullif(btrim(void_reason), '') is not null
        )
      ),
      constraint order_payments_zoho_linked_has_payment_id check (
        source <> 'zoho' or state <> 'linked' or zoho_payment_id is not null
      ),
      constraint order_payments_in_flight_claim check (
        state not in ('pending', 'uncertain')
        or (claim_token is not null and reference is not null)
      ),
      constraint order_payments_admin_settlement_note check (
        source <> 'admin_settlement' or (note is not null and btrim(note) <> '')
      ),
      constraint order_payments_deposit_source check (
        kind <> 'deposit' or source in ('zoho', 'crm_recorded')
      ),
      constraint order_payments_reconstructed_balance check (
        source not in ('legacy_checkbox', 'admin_settlement') or kind = 'balance'
      )
    )
  `.execute(db);

  await sql`
    create unique index order_payments_one_in_flight
      on public.order_payments (order_id)
      where state in ('pending', 'uncertain') and voided_at is null
  `.execute(db);
  await sql`
    create unique index order_payments_one_deposit
      on public.order_payments (order_id)
      where kind = 'deposit' and voided_at is null and state <> 'released'
  `.execute(db);
  await sql`create index order_payments_order_idx on public.order_payments (order_id)`.execute(db);

  await sql`
    create trigger order_payments_set_updated_at
      before update on public.order_payments
      for each row execute function public.set_updated_at()
  `.execute(db);

  await sql`alter table public.order_payments enable row level security`.execute(db);
  await sql`revoke all on public.order_payments from anon, authenticated`.execute(db);
  await sql`grant select on public.order_payments to authenticated`.execute(db);
  await sql`
    create policy order_payments_read on public.order_payments
      for select to authenticated using (true)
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

  await validatorWithoutBalanceNote(db, true);

  await sql`
    create or replace function public.amend_order_payment(
      p_order_id uuid,
      p_quoted_cents integer,
      p_deposit_cents integer,
      p_actor_id uuid
    ) returns void
    language plpgsql
    security definer
    set search_path = public
    as $$
    declare
      v_order public.orders%rowtype;
      v_paid integer;
      v_deposit public.order_payments%rowtype;
    begin
      if not exists (
        select 1 from public.profiles p
         where p.id = p_actor_id and p.role = 'admin' and p.is_active
      ) then
        raise exception 'admin access required' using errcode = 'insufficient_privilege';
      end if;
      if p_quoted_cents < 0 or p_quoted_cents > 100000000
         or p_deposit_cents < 0 or p_deposit_cents > p_quoted_cents then
        raise exception 'invalid payment amounts' using errcode = 'check_violation';
      end if;

      select * into v_order from public.orders where id = p_order_id for update;
      if not found then raise exception 'order not found'; end if;
      if v_order.price_quoted_cents = p_quoted_cents
         and v_order.deposit_cents = p_deposit_cents then
        return;
      end if;

      if exists (
        select 1 from public.order_payments op
         where op.order_id = p_order_id
           and op.state in ('pending', 'uncertain')
           and op.voided_at is null
      ) then
        raise exception 'A payment is being recorded for this order. Finish it before changing the price.' using errcode = 'check_violation';
      end if;

      select coalesce(sum(op.amount_cents), 0)::integer into v_paid
        from public.order_payments op
       where op.order_id = p_order_id
         and op.voided_at is null
         and op.state = 'linked';
      if p_quoted_cents < v_paid then
        raise exception 'The price can''t go below what has been paid (S$%).', trim(to_char(v_paid / 100.0, 'FM999999990.00')) using errcode = 'check_violation';
      end if;

      if p_deposit_cents <> v_order.deposit_cents then
        select * into v_deposit
          from public.order_payments op
         where op.order_id = p_order_id
           and op.kind = 'deposit'
           and op.voided_at is null
           and op.state <> 'released';
        if found then
          if v_deposit.source = 'zoho' then
            raise exception 'This deposit is Zoho payment %. Correct it in Zoho Books.', coalesce(v_deposit.zoho_payment_number, v_deposit.zoho_payment_id) using errcode = 'check_violation';
          elsif v_deposit.source = 'crm_recorded' then
            if p_deposit_cents = 0 then
              raise exception 'Void the deposit instead of setting it to S$0.' using errcode = 'check_violation';
            end if;
            update public.order_payments
               set amount_cents = p_deposit_cents,
                   updated_at = now()
             where id = v_deposit.id;
          end if;
        end if;
      end if;

      perform set_config('app.admin_payment_actor', p_actor_id::text, true);
      update public.orders
         set price_quoted_cents = p_quoted_cents,
             deposit_cents = p_deposit_cents
       where id = p_order_id;

      insert into public.order_status_events(order_id, status, note, created_by)
      values (
        p_order_id,
        v_order.current_status,
        '[PAYMENT AMENDED] Quoted $' || trim(to_char(v_order.price_quoted_cents / 100.0, 'FM999999990.00'))
          || ' → $' || trim(to_char(p_quoted_cents / 100.0, 'FM999999990.00'))
          || '; deposit $' || trim(to_char(v_order.deposit_cents / 100.0, 'FM999999990.00'))
          || ' → $' || trim(to_char(p_deposit_cents / 100.0, 'FM999999990.00')),
        p_actor_id
      );
    end
    $$
  `.execute(db);
  await sql`revoke all on function public.amend_order_payment(uuid, integer, integer, uuid) from public, anon, authenticated`.execute(db);
  await sql`grant execute on function public.amend_order_payment(uuid, integer, integer, uuid) to service_role`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop function if exists public.amend_order_payment(uuid, integer, integer, uuid)`.execute(db);
  await sql`
    create function public.amend_order_payment(
      p_order_id uuid,
      p_quoted_cents integer,
      p_deposit_cents integer,
      p_actor_id uuid
    ) returns void
    language plpgsql
    security definer
    set search_path = public
    as $$
    declare
      v_order public.orders%rowtype;
    begin
      if not exists (
        select 1 from public.profiles p
         where p.id = p_actor_id and p.role = 'admin' and p.is_active
      ) then
        raise exception 'admin access required' using errcode = 'insufficient_privilege';
      end if;
      if p_quoted_cents < 0 or p_quoted_cents > 100000000
         or p_deposit_cents < 0 or p_deposit_cents > p_quoted_cents then
        raise exception 'invalid payment amounts' using errcode = 'check_violation';
      end if;

      select * into v_order from public.orders where id = p_order_id for update;
      if not found then raise exception 'order not found'; end if;
      if v_order.price_quoted_cents = p_quoted_cents
         and v_order.deposit_cents = p_deposit_cents then
        return;
      end if;

      perform set_config('app.admin_payment_actor', p_actor_id::text, true);
      update public.orders
         set price_quoted_cents = p_quoted_cents,
             deposit_cents = p_deposit_cents
       where id = p_order_id;

      insert into public.order_status_events(order_id, status, note, created_by)
      values (
        p_order_id,
        v_order.current_status,
        '[PAYMENT AMENDED] Quoted $' || trim(to_char(v_order.price_quoted_cents / 100.0, 'FM999999990.00'))
          || ' → $' || trim(to_char(p_quoted_cents / 100.0, 'FM999999990.00'))
          || '; deposit $' || trim(to_char(v_order.deposit_cents / 100.0, 'FM999999990.00'))
          || ' → $' || trim(to_char(p_deposit_cents / 100.0, 'FM999999990.00')),
        p_actor_id
      );
    end
    $$
  `.execute(db);
  await sql`revoke all on function public.amend_order_payment(uuid, integer, integer, uuid) from public, anon, authenticated`.execute(db);
  await sql`grant execute on function public.amend_order_payment(uuid, integer, integer, uuid) to service_role`.execute(db);

  await validatorWithBalanceNote(db, true);
  await sql`drop view if exists public.order_money`.execute(db);
  await sql`drop table if exists public.order_payments`.execute(db);
}
