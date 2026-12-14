import { sql, type Kysely } from "kysely";

// Lead-linking a locked quote must not trip the manufacturing lock merely
// because the BEFORE trigger stamped lead_cycle beside lead_id. The allowed
// delta is otherwise unchanged from the 18A actor branch.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create or replace function public.reject_locked_order_edit() returns trigger
    language plpgsql as $$
    declare
      v_ignore text[] := array[
        'current_status','updated_at','order_reference','delivery_vendor_id',
        'po_customer_reference','goods_overseas_tracking_number',
        'goods_local_delivery_number','track_overseas_tracking_number',
        'track_local_delivery_number'
      ]::text[];
      v_generated text[];
      v_actor uuid;
    begin
      if not public.order_is_locked(old.id) then return new; end if;
      select coalesce(array_agg(a.attname::text), '{}') into v_generated
        from pg_attribute a where a.attrelid = 'public.orders'::regclass
        and a.attnum > 0 and not a.attisdropped and a.attgenerated <> '';
      v_ignore := v_ignore || v_generated;

      begin
        v_actor := nullif(current_setting('app.admin_payment_actor', true), '')::uuid;
      exception when invalid_text_representation then
        v_actor := null;
      end;
      if v_actor is not null
         and exists (
           select 1 from public.profiles p
            where p.id = v_actor and p.role = 'admin' and p.is_active
         )
         and (to_jsonb(new) - v_ignore - array['price_quoted_cents','deposit_cents']::text[])
             is not distinct from
             (to_jsonb(old) - v_ignore - array['price_quoted_cents','deposit_cents']::text[])
      then
        return new;
      end if;

      begin
        v_actor := nullif(current_setting('app.lead_link_actor', true), '')::uuid;
      exception when invalid_text_representation then
        v_actor := null;
      end;
      if v_actor is not null
         and exists (
           select 1 from public.profiles p
            where p.id = v_actor and p.role in ('consultant', 'admin') and p.is_active
         )
         and old.lead_id is null
         and new.lead_id is not null
         and (to_jsonb(new) - v_ignore - array['lead_id','lead_cycle']::text[])
             is not distinct from
             (to_jsonb(old) - v_ignore - array['lead_id','lead_cycle']::text[])
      then
        return new;
      end if;

      begin
        v_actor := nullif(current_setting('app.customer_repair_actor', true), '')::uuid;
      exception when invalid_text_representation then
        v_actor := null;
      end;
      if v_actor is not null
         and exists (
           select 1 from public.profiles p
            where p.id = v_actor and p.role in ('consultant', 'admin') and p.is_active
         )
         and (to_jsonb(new) - v_ignore - array['customer_id','lead_id','lead_cycle']::text[])
             is not distinct from
             (to_jsonb(old) - v_ignore - array['customer_id','lead_id','lead_cycle']::text[])
      then
        return new;
      end if;

      if (to_jsonb(new) - v_ignore) is distinct from (to_jsonb(old) - v_ignore) then
        raise exception 'order % is locked: manufacturing inputs cannot be edited.', old.display_id
          using errcode = 'check_violation';
      end if;
      return new;
    end
    $$
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Restore the 20261214090400 body verbatim, including its customer-repair
  // branch; only the lead_cycle allowance leaves the lead-link branch.
  await sql`
    create or replace function public.reject_locked_order_edit() returns trigger
    language plpgsql as $$
    declare
      v_ignore text[] := array[
        'current_status','updated_at','order_reference','delivery_vendor_id',
        'po_customer_reference','goods_overseas_tracking_number',
        'goods_local_delivery_number','track_overseas_tracking_number',
        'track_local_delivery_number'
      ]::text[];
      v_generated text[];
      v_actor uuid;
    begin
      if not public.order_is_locked(old.id) then return new; end if;
      select coalesce(array_agg(a.attname::text), '{}') into v_generated
        from pg_attribute a where a.attrelid = 'public.orders'::regclass
        and a.attnum > 0 and not a.attisdropped and a.attgenerated <> '';
      v_ignore := v_ignore || v_generated;

      begin
        v_actor := nullif(current_setting('app.admin_payment_actor', true), '')::uuid;
      exception when invalid_text_representation then
        v_actor := null;
      end;
      if v_actor is not null
         and exists (
           select 1 from public.profiles p
            where p.id = v_actor and p.role = 'admin' and p.is_active
         )
         and (to_jsonb(new) - v_ignore - array['price_quoted_cents','deposit_cents']::text[])
             is not distinct from
             (to_jsonb(old) - v_ignore - array['price_quoted_cents','deposit_cents']::text[])
      then
        return new;
      end if;

      begin
        v_actor := nullif(current_setting('app.lead_link_actor', true), '')::uuid;
      exception when invalid_text_representation then
        v_actor := null;
      end;
      if v_actor is not null
         and exists (
           select 1 from public.profiles p
            where p.id = v_actor and p.role in ('consultant', 'admin') and p.is_active
         )
         and old.lead_id is null
         and new.lead_id is not null
         and (to_jsonb(new) - v_ignore - array['lead_id']::text[])
             is not distinct from
             (to_jsonb(old) - v_ignore - array['lead_id']::text[])
      then
        return new;
      end if;

      begin
        v_actor := nullif(current_setting('app.customer_repair_actor', true), '')::uuid;
      exception when invalid_text_representation then
        v_actor := null;
      end;
      if v_actor is not null
         and exists (
           select 1 from public.profiles p
            where p.id = v_actor and p.role in ('consultant', 'admin') and p.is_active
         )
         and (to_jsonb(new) - v_ignore - array['customer_id','lead_id','lead_cycle']::text[])
             is not distinct from
             (to_jsonb(old) - v_ignore - array['customer_id','lead_id','lead_cycle']::text[])
      then
        return new;
      end if;

      if (to_jsonb(new) - v_ignore) is distinct from (to_jsonb(old) - v_ignore) then
        raise exception 'order % is locked: manufacturing inputs cannot be edited.', old.display_id
          using errcode = 'check_violation';
      end if;
      return new;
    end
    $$
  `.execute(db);
}
