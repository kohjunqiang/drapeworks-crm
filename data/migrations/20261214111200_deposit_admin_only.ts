import { sql, type Kysely } from "kysely";

// PRE-PUSH MIGRATION: apply with the Phase 18 code push. Deposit confirmation
// on a live quote becomes admin-only; ops retains only the already-confirmed
// deposit_received verification path. Declined quotes can never confirm.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create or replace function public.confirm_order_invoice_deposit(p_order uuid,p_invoice text,p_payment text,p_total integer,p_deposit integer,p_fingerprint text,p_actor uuid) returns void
    language plpgsql set search_path=public as $$
    declare o public.orders%rowtype;
    begin
      select * into o from public.orders where id=p_order for update;
      if not found or o.is_draft or o.current_status::text not in ('order_recorded','quotation_sent','deposit_received') or o.price_quoted_cents<>p_total or o.deposit_cents<>p_deposit or p_deposit<=0 or p_deposit>p_total then raise exception 'order changed'; end if;
      if o.declined_at is not null then raise exception 'declined quote cannot confirm deposit'; end if;
      if o.current_status::text in ('order_recorded','quotation_sent')
         and not exists(select 1 from public.profiles where id=p_actor and role='admin' and is_active)
      then raise exception 'admin access required'; end if;
      if o.current_status::text='deposit_received'
         and not exists(select 1 from public.profiles where id=p_actor and role in ('admin','ops') and is_active)
      then raise exception 'operations access required'; end if;
      perform 1 from public.order_invoice_ledger l where l.order_id=p_order and l.invoice_id=p_invoice and l.payment_id=p_payment and p_invoice<>'' and p_payment<>'' and l.invoice_state='linked' and l.payment_state='linked' and l.verified_fingerprint=p_fingerprint and (l.document->>'totalCents')::integer=p_total for update;
      if not found then raise exception 'verified invoice and payment required'; end if;
      if o.current_status::text='deposit_received' then return; end if;
      if o.current_status::text='order_recorded' then insert into public.order_invoice_recovery_permits values(p_order,txid_current(),p_actor); end if;
      insert into public.order_status_events(order_id,status,note,created_by) values(p_order,'deposit_received','Verified current order invoice and existing deposit payment.',p_actor);
      delete from public.order_invoice_recovery_permits where order_id=p_order;
    end $$;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Restore the 20261127090000 body verbatim.
  await sql`
    create or replace function public.confirm_order_invoice_deposit(p_order uuid,p_invoice text,p_payment text,p_total integer,p_deposit integer,p_fingerprint text,p_actor uuid) returns void
    language plpgsql set search_path=public as $$
    declare o public.orders%rowtype;
    begin
      if not exists(select 1 from public.profiles where id=p_actor and role in ('admin','ops') and is_active) then raise exception 'operations access required'; end if;
      select * into o from public.orders where id=p_order for update;
      if not found or o.is_draft or o.current_status::text not in ('order_recorded','quotation_sent','deposit_received') or o.price_quoted_cents<>p_total or o.deposit_cents<>p_deposit or p_deposit<=0 or p_deposit>p_total then raise exception 'order changed'; end if;
      perform 1 from public.order_invoice_ledger l where l.order_id=p_order and l.invoice_id=p_invoice and l.payment_id=p_payment and p_invoice<>'' and p_payment<>'' and l.invoice_state='linked' and l.payment_state='linked' and l.verified_fingerprint=p_fingerprint and (l.document->>'totalCents')::integer=p_total for update;
      if not found then raise exception 'verified invoice and payment required'; end if;
      if o.current_status::text='deposit_received' then return; end if;
      if o.current_status::text='order_recorded' then insert into public.order_invoice_recovery_permits values(p_order,txid_current(),p_actor); end if;
      insert into public.order_status_events(order_id,status,note,created_by) values(p_order,'deposit_received','Verified current order invoice and existing deposit payment.',p_actor);
      delete from public.order_invoice_recovery_permits where order_id=p_order;
    end $$;
  `.execute(db);
}
