import { sql, type Kysely } from "kysely";

// Phase 18A enforce (delivery step 5). Runs only after repair steps 1 and 2
// have executed: every lead has a customer, live identity keys are unique and
// every stored mobile_key equals the key recomputed from its mobile.
//
// The preflight refuses with one readable message (all counts at once) instead
// of letting an index build or SET NOT NULL fail on the first bad row. Its key
// recomputation mirrors mobileKey() in src/lib/customers/identity-key.ts,
// including the placeholder list. Suppressed and merged customers stay outside
// the unique indexes: they may share a key with the live holder.
//
// The SQL is plain text on purpose: no backslash escapes (the digit class is
// [^0-9]) and no template interpolation, so it is exactly what Postgres runs.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    do $$
    declare
      v_leads int; v_dup_mobile int; v_dup_telegram int; v_merged_refs int;
      v_order_mismatch int; v_appt_mismatch int; v_key_mismatch int;
    begin
      select count(*) into v_leads from public.leads where customer_id is null;
      select count(*) into v_dup_mobile from (
        select mobile_key from public.customers
         where mobile_key is not null and merged_into_id is null and not identity_suppressed
         group by mobile_key having count(*) > 1) d;
      select count(*) into v_dup_telegram from (
        select telegram_chat_id from public.customers
         where telegram_chat_id is not null and merged_into_id is null and not identity_suppressed
         group by telegram_chat_id having count(*) > 1) d;
      select (select count(*) from public.leads l join public.customers c on c.id = l.customer_id where c.merged_into_id is not null)
           + (select count(*) from public.orders o join public.customers c on c.id = o.customer_id where c.merged_into_id is not null)
           + (select count(*) from public.appointments a join public.customers c on c.id = a.customer_id where c.merged_into_id is not null)
        into v_merged_refs;
      select count(*) into v_order_mismatch from public.orders o join public.leads l on l.id = o.lead_id
       where o.customer_id is distinct from l.customer_id;
      select count(*) into v_appt_mismatch from public.appointments a join public.leads l on l.id = a.lead_id
       where a.status = 'scheduled' and a.customer_id is distinct from l.customer_id;
      -- Stored vs recomputed mobile_key (SQL mirror of identity-key.ts mobileKey).
      select count(*) into v_key_mismatch from (
        select c.mobile_key,
               case
                 when nullif(btrim(c.mobile), '') is null then null
                 when c.mobile ~ '[[:alpha:]]' then null
                 when length(regexp_replace(c.mobile, '[^0-9]', '', 'g')) not between 8 and 15 then null
                 when right(regexp_replace(c.mobile, '[^0-9]', '', 'g'), 8) in
                   ('00000000','11111111','22222222','33333333','44444444','55555555','66666666',
                    '77777777','88888888','99999999','12345678','87654321','91234567','98765432') then null
                 else right(regexp_replace(c.mobile, '[^0-9]', '', 'g'), 8)
               end as recomputed
          from public.customers c where c.merged_into_id is null) k
       where k.mobile_key is distinct from k.recomputed;
      if v_leads + v_dup_mobile + v_dup_telegram + v_merged_refs + v_order_mismatch + v_appt_mismatch + v_key_mismatch > 0 then
        raise exception 'Phase 18A enforce preflight refused: % leads without customer, % duplicate mobile_key groups, % duplicate Telegram groups, % rows on merged customers, % orders whose customer differs from their lead, % scheduled appointments whose customer differs from their lead, % stored mobile_key mismatches',
          v_leads, v_dup_mobile, v_dup_telegram, v_merged_refs, v_order_mismatch, v_appt_mismatch, v_key_mismatch;
      end if;
    end $$;
  `.execute(db);
  await sql`
    create unique index customers_mobile_key_unique_idx
      on public.customers (mobile_key)
      where merged_into_id is null and not identity_suppressed
  `.execute(db);
  await sql`
    create unique index customers_telegram_chat_id_unique_idx
      on public.customers (telegram_chat_id)
      where merged_into_id is null and not identity_suppressed
  `.execute(db);
  await sql`
    alter table public.leads alter column customer_id set not null
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table public.leads alter column customer_id drop not null
  `.execute(db);
  await sql`
    drop index if exists public.customers_telegram_chat_id_unique_idx
  `.execute(db);
  await sql`
    drop index if exists public.customers_mobile_key_unique_idx
  `.execute(db);
}
