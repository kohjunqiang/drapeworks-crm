import { sql, type Kysely } from "kysely";

const READINESS_EXPRESSION =
  "(case renovation_buying_stage when 'Pre-Keys' then 1 when 'Keys Collected' then 2 when '3D / Design Completed' then 3 when 'Carpentry Completed' then 4 when 'Move-In Within 2 Months' then 5 end)";
const COMMERCIAL_EXPRESSION =
  "(case when latest_quote_cents is null or latest_quote_cents < 0 then null when latest_quote_cents < 60000 then 1 when latest_quote_cents < 90000 then 2 when latest_quote_cents < 120000 then 3 when latest_quote_cents < 180000 then 4 else 5 end)";
const ENGAGEMENT_EXPRESSION =
  "(case engagement_quality when 'Low' then 1 when 'Medium' then 3 when 'High' then 5 end)";
const TOTAL_EXPRESSION = `(${READINESS_EXPRESSION} * 8 + ${COMMERCIAL_EXPRESSION} * 8 + ${ENGAGEMENT_EXPRESSION} * 4)`;
const PRIORITY_CLASS_EXPRESSION = `case when ${TOTAL_EXPRESSION} is null then null when ${TOTAL_EXPRESSION} >= 80 then 'A' when ${TOTAL_EXPRESSION} >= 65 then 'B' when ${TOTAL_EXPRESSION} >= 45 then 'C' else 'D' end`;

// Retire the stale lead identity/quote mirrors after preserving them in an
// owner-only archive. The preflight fails closed rather than cascading away
// an unnoticed dependent object.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`set local lock_timeout = '5s'`.execute(db);
  await sql`lock table public.leads in access exclusive mode`.execute(db);

  await sql`
    do $$
    declare
      leads_oid oid := 'public.leads'::regclass;
      retired_attnums smallint[];
      generated_attnums smallint[];
      offender record;
    begin
      select array_agg(attnum order by attnum)
        into retired_attnums
        from pg_attribute
       where attrelid = leads_oid
         and attname in (
           'name', 'mobile', 'telegram_chat_id', 'latest_quote_cents',
           'quotation_sent_at', 'quotation_breakdown', 'quote_valid_days',
           'latest_quote_note'
         )
         and not attisdropped;

      if array_length(retired_attnums, 1) is distinct from 8 then
        raise exception 'leads contract preflight refuses: expected eight retired columns on public.leads';
      end if;

      select array_agg(attnum order by attnum)
        into generated_attnums
        from pg_attribute
       where attrelid = leads_oid
         and attname in ('commercial_value_score', 'priority_score', 'priority_class')
         and not attisdropped;

      if array_length(generated_attnums, 1) is distinct from 3 then
        raise exception 'leads contract preflight refuses: expected three generated priority columns on public.leads';
      end if;

      select pg_describe_object(d.classid, d.objid, d.objsubid) as object_name,
             referenced_attribute.attname as column_name
        into offender
        from pg_depend d
        join pg_attribute referenced_attribute
          on referenced_attribute.attrelid = d.refobjid
         and referenced_attribute.attnum = d.refobjsubid
       where d.refclassid = 'pg_class'::regclass
         and d.refobjid = leads_oid
         and d.refobjsubid = any(retired_attnums)
         and not (
           (
             d.classid = 'pg_attrdef'::regclass
             and exists (
               select 1
                 from pg_attrdef attribute_default
                where attribute_default.oid = d.objid
                  and attribute_default.adrelid = leads_oid
                  and attribute_default.adnum = any(generated_attnums)
             )
           )
           or (
             d.classid = 'pg_class'::regclass
             and d.objid = leads_oid
             and d.objsubid = any(generated_attnums)
           )
           or (
             d.classid = 'pg_constraint'::regclass
             and exists (
               select 1
                 from pg_constraint check_constraint
                where check_constraint.oid = d.objid
                  and check_constraint.conrelid = leads_oid
                  and check_constraint.conname = 'leads_quote_valid_days_check'
             )
           )
         )
       limit 1;

      if found then
        raise exception 'leads contract preflight refuses: % depends on leads.%',
          offender.object_name,
          offender.column_name;
      end if;

      select format('index %s', index_row.indexrelid::regclass) as object_name,
             referenced_attribute.attname as column_name
        into offender
        from pg_index index_row
        join pg_attribute referenced_attribute
          on referenced_attribute.attrelid = index_row.indrelid
         and referenced_attribute.attnum = any(retired_attnums)
         and not referenced_attribute.attisdropped
       where index_row.indrelid = leads_oid
         and (
           referenced_attribute.attnum = any(index_row.indkey)
           or (
             index_row.indexprs is not null
             and pg_get_expr(index_row.indexprs, index_row.indrelid) ~
               ('(^|[^[:alnum:]_])' || referenced_attribute.attname || '([^[:alnum:]_]|$)')
           )
         )
       limit 1;

      if found then
        raise exception 'leads contract preflight refuses: % covers leads.%',
          offender.object_name,
          offender.column_name;
      end if;

      select format('constraint %s', table_constraint.conname) as object_name,
             referenced_attribute.attname as column_name
        into offender
        from pg_constraint table_constraint
        join pg_attribute referenced_attribute
          on referenced_attribute.attrelid = table_constraint.conrelid
         and referenced_attribute.attnum = any(retired_attnums)
         and not referenced_attribute.attisdropped
       where table_constraint.conrelid = leads_oid
         and table_constraint.conname <> 'leads_quote_valid_days_check'
         and (
           (
             table_constraint.conkey is not null
             and referenced_attribute.attnum = any(table_constraint.conkey)
           )
           or (
             table_constraint.conbin is not null
             and pg_get_constraintdef(table_constraint.oid) ~
               ('(^|[^[:alnum:]_])' || referenced_attribute.attname || '([^[:alnum:]_]|$)')
           )
         )
       limit 1;

      if found then
        raise exception 'leads contract preflight refuses: % covers leads.%',
          offender.object_name,
          offender.column_name;
      end if;

      select pg_describe_object(d.classid, d.objid, d.objsubid) as object_name,
             referenced_attribute.attname as column_name
        into offender
        from pg_depend d
        join pg_attribute referenced_attribute
          on referenced_attribute.attrelid = d.refobjid
         and referenced_attribute.attnum = d.refobjsubid
       where d.refclassid = 'pg_class'::regclass
         and d.refobjid = leads_oid
         and d.refobjsubid = any(generated_attnums)
         and not (
           d.classid = 'pg_attrdef'::regclass
           and exists (
             select 1
               from pg_attrdef attribute_default
              where attribute_default.oid = d.objid
                and attribute_default.adrelid = leads_oid
                and attribute_default.adnum = d.refobjsubid
           )
         )
       limit 1;

      if found then
        raise exception 'leads contract preflight refuses: % depends on generated leads.%',
          offender.object_name,
          offender.column_name;
      end if;
    end;
    $$;
  `.execute(db);

  await sql`
    create table if not exists public.leads_legacy_archive (
      lead_id uuid primary key references public.leads(id) on delete cascade,
      name text,
      mobile text,
      telegram_chat_id text,
      latest_quote_cents integer,
      quotation_sent_at timestamptz,
      quotation_breakdown text,
      quote_valid_days integer,
      latest_quote_note text,
      archived_at timestamptz not null default now()
    )
  `.execute(db);
  await sql`alter table public.leads_legacy_archive enable row level security`.execute(db);
  await sql`revoke all on public.leads_legacy_archive from anon, authenticated`.execute(db);

  await sql`
    insert into public.leads_legacy_archive (
      lead_id,
      name,
      mobile,
      telegram_chat_id,
      latest_quote_cents,
      quotation_sent_at,
      quotation_breakdown,
      quote_valid_days,
      latest_quote_note
    )
    select id,
           name,
           mobile,
           telegram_chat_id,
           latest_quote_cents,
           quotation_sent_at,
           quotation_breakdown,
           quote_valid_days,
           latest_quote_note
      from public.leads
    on conflict (lead_id) do update set
      name = excluded.name,
      mobile = excluded.mobile,
      telegram_chat_id = excluded.telegram_chat_id,
      latest_quote_cents = excluded.latest_quote_cents,
      quotation_sent_at = excluded.quotation_sent_at,
      quotation_breakdown = excluded.quotation_breakdown,
      quote_valid_days = excluded.quote_valid_days,
      latest_quote_note = excluded.latest_quote_note,
      archived_at = now()
  `.execute(db);

  await sql`
    do $$
    declare
      leads_count bigint;
      joined_archive_count bigint;
      missing_archive_count bigint;
    begin
      select count(*) into leads_count from public.leads;
      select count(*)
        into joined_archive_count
        from public.leads_legacy_archive archive
        join public.leads lead on lead.id = archive.lead_id;
      select count(*)
        into missing_archive_count
        from public.leads lead
        left join public.leads_legacy_archive archive on archive.lead_id = lead.id
       where archive.lead_id is null;

      if leads_count <> joined_archive_count or missing_archive_count <> 0 then
        raise exception 'leads contract archive count mismatch: leads=%, joined_archive=%, missing_archive=%',
          leads_count,
          joined_archive_count,
          missing_archive_count;
      end if;
    end;
    $$;
  `.execute(db);

  await sql`
    alter table public.leads
      drop column priority_class,
      drop column priority_score,
      drop column commercial_value_score
  `.execute(db);
  await sql`
    alter table public.leads
      drop column name,
      drop column mobile,
      drop column telegram_chat_id,
      drop column latest_quote_cents,
      drop column quotation_sent_at,
      drop column quotation_breakdown,
      drop column quote_valid_days,
      drop column latest_quote_note
  `.execute(db);
}

// Restore the retired columns and generated expressions for rollback. The
// archive remains authoritative for rows that existed before the drop; newer
// leads fall back to their customer identity and the original quote validity.
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table public.leads
      add column name text,
      add column mobile text,
      add column telegram_chat_id text,
      add column latest_quote_cents integer,
      add column quotation_sent_at timestamptz,
      add column quotation_breakdown text,
      add column quote_valid_days integer,
      add column latest_quote_note text
  `.execute(db);

  await sql`
    update public.leads lead
       set name = archive.name,
           mobile = archive.mobile,
           telegram_chat_id = archive.telegram_chat_id,
           latest_quote_cents = archive.latest_quote_cents,
           quotation_sent_at = archive.quotation_sent_at,
           quotation_breakdown = archive.quotation_breakdown,
           quote_valid_days = archive.quote_valid_days,
           latest_quote_note = archive.latest_quote_note
      from public.leads_legacy_archive archive
     where archive.lead_id = lead.id
  `.execute(db);

  await sql`
    update public.leads lead
       set name = coalesce(customer.name, ''),
           mobile = customer.mobile,
           telegram_chat_id = customer.telegram_chat_id,
           quote_valid_days = 7
      from public.customers customer
     where customer.id = lead.customer_id
       and not exists (
         select 1
           from public.leads_legacy_archive archive
          where archive.lead_id = lead.id
       )
  `.execute(db);

  await sql`
    alter table public.leads
      add constraint leads_quote_valid_days_check check (quote_valid_days > 0)
  `.execute(db);

  await sql.raw(
    `alter table public.leads
      add column commercial_value_score integer generated always as (${COMMERCIAL_EXPRESSION}) stored,
      add column priority_score integer generated always as (${TOTAL_EXPRESSION}) stored,
      add column priority_class text generated always as (${PRIORITY_CLASS_EXPRESSION}) stored`,
  ).execute(db);
}
