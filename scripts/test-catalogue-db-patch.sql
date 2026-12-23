-- psql -X -h 127.0.0.1 -p PORT -U USER -d DATABASE -f scripts/test-catalogue-db-patch.sql
\set ON_ERROR_STOP on
begin;
set local lock_timeout = '5s';
select :'HOST' in ('127.0.0.1', '::1', 'localhost') as local_host \gset
\if :local_host
\else
  do $$ begin raise exception 'Use a local loopback database'; end $$;
\endif
lock table public.curtain_types, public.curtain_series, public.catalogue_groups in share row exclusive mode;
create temporary table original_types on commit drop as select * from public.curtain_types;
create temporary table original_series on commit drop as select * from public.curtain_series;

do $$
declare
  line text;
  pricing uuid;
  category_value public.curtain_category;
  group_id text;
  first_index integer;
  first_id uuid;
  second_id uuid;
  sorted_ids uuid[];
begin
  foreach line in array array['curtain', 'blind'] loop
    select s.id, t.category into strict pricing, category_value
      from public.curtain_series s join public.curtain_types t on t.series_id = s.id
      where s.is_active and s.product_line::text = line and t.status = 'Active'
        and (t.category is null) = (line = 'blind')
      order by s.id, t.id limit 1;
    group_id := case when line = 'blind' then 'test-db-only-blind' else gen_random_uuid()::text end;
    insert into public.catalogue_groups (key, kind, label, sort_order, disambiguator)
      select group_id, coalesce(category_value::text, 'blind'), 'Test ' || line,
             coalesce(max(sort_order), 0) + 1, 'Test'
        from public.catalogue_groups where (kind = 'blind') = (line = 'blind');
    select coalesce(max(series_index), 0) + 1 into first_index
      from public.curtain_types where series_id = pricing;
    insert into public.curtain_types (label, category, series_id, series_index, catalogue_group_key, catalogue_position)
      values ('Test A', category_value, pricing, first_index, group_id, 10) returning id into first_id;
    insert into public.curtain_types (label, category, series_id, series_index, catalogue_group_key, catalogue_position)
      values ('Test B', category_value, pricing, first_index + 1, group_id, 20) returning id into second_id;
    update public.curtain_types set catalogue_position = 5 where id = second_id;
    select array_agg(id order by catalogue_position) into sorted_ids
      from public.curtain_types where catalogue_group_key = group_id and series_id = pricing and status = 'Active';
    if sorted_ids is distinct from array[second_id, first_id] then
      raise exception 'Ordering failed for %', line;
    end if;
    raise notice '% passed, group %', line, group_id;
  end loop;
  if exists (select * from original_types except select * from public.curtain_types)
     or exists (select * from original_series except select * from public.curtain_series)
     or exists (select * from public.curtain_series except select * from original_series) then
    raise exception 'Original products or pricing changed';
  end if;
end $$;
rollback;
