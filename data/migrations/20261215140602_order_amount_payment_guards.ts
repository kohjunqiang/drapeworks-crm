import { sql, type Kysely } from "kysely";

// Phase 18 review: order price/deposit writes must not slip past a payment
// claim merely because the writer bypassed amend_order_payment. The trigger is
// deliberately value-based: forms rewrite the same amounts on ordinary edits,
// and those non-price edits must continue to work while a payment is in flight.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create or replace function public.order_amount_change_blocker(p_order_id uuid)
    returns text
    language sql
    volatile
    security definer
    set search_path = public
    as $$
      select case
        when exists (
          select 1
            from public.order_invoice_ledger l
           where l.order_id = p_order_id
             and (
               l.payment_state in ('pending', 'uncertain')
               or (l.claim_token is not null and l.claim_kind = 'payment')
             )
        ) then 'ledger_deposit'
        when exists (
          select 1
            from public.order_payments op
           where op.order_id = p_order_id
             and op.voided_at is null
             and op.state in ('pending', 'uncertain')
        ) then 'order_payment'
        else null
      end
    $$
  `.execute(db);

  // The write blocker is value-aware: beyond the in-flight claims above, it
  // refuses the four unsafe direct edits — price below what is already paid,
  // touching a Zoho-linked deposit, zeroing a live deposit, and changing a CRM
  // deposit without its receipt. amend_order_payment updates the CRM receipt
  // before the order row, so its atomic write passes the receipt check while a
  // form or ad-hoc SQL write cannot. The order row read inside sees the
  // pre-update values both in the trigger and in the application pre-check.
  await sql`
    create or replace function public.order_amount_write_blocker(p_order_id uuid, p_price_cents integer, p_deposit_cents integer)
    returns text
    language plpgsql
    volatile
    security definer
    set search_path = public
    as $$
    declare
      v_order public.orders%rowtype;
      v_paid integer;
      v_deposit public.order_payments%rowtype;
      v_blocker text;
    begin
      v_blocker := public.order_amount_change_blocker(p_order_id);
      if v_blocker is not null then return v_blocker; end if;

      select * into v_order from public.orders where id = p_order_id;
      if not found then return null; end if;

      if p_price_cents < v_order.price_quoted_cents then
        select coalesce(sum(op.amount_cents), 0)::integer into v_paid
          from public.order_payments op
         where op.order_id = p_order_id
           and op.voided_at is null
           and op.state = 'linked';
        if p_price_cents < v_paid then return 'price_below_paid'; end if;
      end if;

      if p_deposit_cents is distinct from v_order.deposit_cents then
        select * into v_deposit
          from public.order_payments op
         where op.order_id = p_order_id
           and op.kind = 'deposit'
           and op.voided_at is null
           and op.state <> 'released'
         limit 1;
        if found then
          if v_deposit.source = 'zoho' then return 'zoho_deposit'; end if;
          if p_deposit_cents = 0 then return 'crm_deposit_zero'; end if;
          if v_deposit.amount_cents <> p_deposit_cents then return 'crm_deposit_mismatch'; end if;
        end if;
      end if;

      return null;
    end
    $$
  `.execute(db);

  await sql`
    create or replace function public.guard_order_amount_payment_write() returns trigger
    language plpgsql
    security definer
    set search_path = public
    as $$
    declare
      v_blocker text;
    begin
      if new.price_quoted_cents is not distinct from old.price_quoted_cents
         and new.deposit_cents is not distinct from old.deposit_cents then
        return new;
      end if;

      v_blocker := public.order_amount_write_blocker(old.id, new.price_quoted_cents, new.deposit_cents);
      if v_blocker = 'ledger_deposit' then
        raise exception 'A deposit payment is still being confirmed in Zoho Books. Open the invoice workspace and reconcile it before changing the price or deposit.'
          using errcode = 'P18AW';
      elsif v_blocker = 'order_payment' then
        raise exception 'A payment is still being recorded for this order. Refresh and reconcile it before changing the price or deposit.'
          using errcode = 'P18AW';
      elsif v_blocker = 'price_below_paid' then
        raise exception 'The price can''t go below what has been paid. Void or correct a payment first, or use Edit payment.'
          using errcode = 'P18AW';
      elsif v_blocker = 'zoho_deposit' then
        raise exception 'This deposit is linked to a Zoho payment. Correct it in Zoho Books instead of editing the order directly.'
          using errcode = 'P18AW';
      elsif v_blocker = 'crm_deposit_zero' then
        raise exception 'Void the deposit instead of setting it to S$0.'
          using errcode = 'P18AW';
      elsif v_blocker = 'crm_deposit_mismatch' then
        raise exception 'This order has a live CRM deposit. Use Edit payment so the deposit receipt is corrected together with the order.'
          using errcode = 'P18AW';
      end if;
      return new;
    end
    $$
  `.execute(db);

  await sql`
    create trigger orders_guard_payment_amount_edit
      before update on public.orders
      for each row execute function public.guard_order_amount_payment_write()
  `.execute(db);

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
      v_proposed_paid integer;
      v_deposit public.order_payments%rowtype;
      v_deposit_found boolean := false;
      v_blocker text;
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

      v_blocker := public.order_amount_change_blocker(p_order_id);
      if v_blocker = 'ledger_deposit' then
        raise exception 'A deposit payment is still being confirmed in Zoho Books. Open the invoice workspace and reconcile it before changing the price or deposit.' using errcode = 'P18AW';
      elsif v_blocker = 'order_payment' then
        raise exception 'A payment is being recorded for this order. Finish it before changing the price.' using errcode = 'check_violation';
      end if;

      select coalesce(sum(op.amount_cents), 0)::integer into v_paid
        from public.order_payments op
       where op.order_id = p_order_id
         and op.voided_at is null
         and op.state = 'linked';
      v_proposed_paid := v_paid;

      if p_deposit_cents <> v_order.deposit_cents then
        select * into v_deposit
          from public.order_payments op
         where op.order_id = p_order_id
           and op.kind = 'deposit'
           and op.voided_at is null
           and op.state <> 'released';
        v_deposit_found := found;
        if v_deposit_found then
          if v_deposit.source = 'zoho' then
            raise exception 'This deposit is Zoho payment %. Correct it in Zoho Books.', coalesce(v_deposit.zoho_payment_number, v_deposit.zoho_payment_id) using errcode = 'check_violation';
          elsif v_deposit.source = 'crm_recorded' then
            if p_deposit_cents = 0 then
              raise exception 'Void the deposit instead of setting it to S$0.' using errcode = 'check_violation';
            end if;
            v_proposed_paid := v_proposed_paid - v_deposit.amount_cents + p_deposit_cents;
          end if;
        end if;
      end if;

      if p_quoted_cents < v_order.price_quoted_cents
         and p_quoted_cents < v_paid then
        raise exception 'The price can''t go below what has been paid (S$%).', trim(to_char(v_paid / 100.0, 'FM999999990.00')) using errcode = 'check_violation';
      end if;

      if p_quoted_cents < v_proposed_paid then
        raise exception 'This change would leave S$% recorded in payments against a S$% order. Lower the deposit or void a payment first.',
          trim(to_char(v_proposed_paid / 100.0, 'FM999999990.00')),
          trim(to_char(p_quoted_cents / 100.0, 'FM999999990.00'))
          using errcode = 'check_violation';
      end if;

      if p_deposit_cents <> v_order.deposit_cents and v_deposit_found then
        update public.order_payments
           set amount_cents = p_deposit_cents,
               updated_at = now()
         where id = v_deposit.id;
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

  await sql`revoke all on function public.order_amount_change_blocker(uuid) from public, anon, authenticated`.execute(db);
  await sql`grant execute on function public.order_amount_change_blocker(uuid) to service_role`.execute(db);
  await sql`revoke all on function public.order_amount_write_blocker(uuid, integer, integer) from public, anon, authenticated`.execute(db);
  await sql`grant execute on function public.order_amount_write_blocker(uuid, integer, integer) to service_role`.execute(db);
  await sql`revoke all on function public.amend_order_payment(uuid, integer, integer, uuid) from public, anon, authenticated`.execute(db);
  await sql`grant execute on function public.amend_order_payment(uuid, integer, integer, uuid) to service_role`.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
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
  await sql`drop trigger if exists orders_guard_payment_amount_edit on public.orders`.execute(db);
  await sql`drop function if exists public.guard_order_amount_payment_write()`.execute(db);
  await sql`drop function if exists public.order_amount_write_blocker(uuid, integer, integer)`.execute(db);
  await sql`drop function if exists public.order_amount_change_blocker(uuid)`.execute(db);
  await sql`revoke all on function public.amend_order_payment(uuid, integer, integer, uuid) from public, anon, authenticated`.execute(db);
  await sql`grant execute on function public.amend_order_payment(uuid, integer, integer, uuid) to service_role`.execute(db);
}
