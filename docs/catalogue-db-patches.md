# Updating the curtain and blind catalogue

## Install once

On a fresh database, run the normal migrations first. On an existing database,
confirm the blind group key migration is present. Both paths require this
standalone bootstrap **before deploying the app**. It uses the configured
`DATABASE_URL` and does not run pending migrations. Confirm the target and
take a backup before applying. Use a maintenance window because the transaction
locks products and blocks pricing writes. The normal timestamp trigger runs
on updated products.

```sh
npx tsx scripts/bootstrap-catalogue-db.ts
# Review the dry-run counts before committing on the intended target.
npx tsx scripts/bootstrap-catalogue-db.ts --apply
```

The bootstrap copies display metadata onto existing products. It creates no
products or pricing series. An empty installation needs its own pricing and
catalogue data. Repeating the bootstrap leaves later changes intact. The two
old supplier refresh commands refuse writes after installation. Leave the
historical manifests unchanged.

The bootstrap stops before schema changes if a historical group key is unknown
or assigned to a curtain. Before this upgrade, only blinds use group keys.
Look up each reported key in `curtain_types`, including archived rows. Back up
the IDs and original keys. Review them against the supplier records and
`BLIND_GROUPS` in the frozen blind manifest. Correct confirmed typos by product
ID and original key in a reviewed transaction. For a legitimate historical
group, preserve its key and add a reviewed mapping to the bootstrap before
retrying. Never clear unknown keys in bulk. Repeat the dry run after repair.

For a rehearsal on a populated local fixture, run
`psql -X -h 127.0.0.1 -p PORT -U USER -d DATABASE -f scripts/test-catalogue-db-patch.sql`.
It adds and reorders products on both lines, checks original products and
pricing, then rolls back.

## Add groups and products

Use a trusted database role in psql. Review the intended pricing, vendor and
calculation method first. Supply `day_series` and `blind_series` as psql
variables containing the two approved existing pricing UUIDs. This example
adds one Day product and one blind. For Night use `Night` in both the group
and pricing lookup and select an appropriate curtain pricing series.

Use a new UUID string for each curtain group. Use a stable, unique lowercase
slug for a blind group and avoid the reserved `legacy-series:` prefix. Group
keys stay fixed through renames. Day and Night share one sequence. Blinds
have their own sequence. A group may reuse existing pricing via the product's
`series_id`. Never renumber existing `series_index` values, even on archives.

```sql
\set ON_ERROR_STOP on
begin;
set local lock_timeout = '5s';
lock table public.curtain_types, public.curtain_series, public.catalogue_groups
  in share row exclusive mode;
select gen_random_uuid()::text as day_key \gset
insert into public.catalogue_groups (key, kind, label, sort_order)
select :'day_key', 'Day', 'Linen (Day)', coalesce(max(sort_order), 0) + 1
from public.catalogue_groups where kind in ('Day', 'Night');
insert into public.catalogue_groups (key, kind, label, sort_order, disambiguator)
select 'roller-linen', 'blind', 'Roller Linen', coalesce(max(sort_order), 0) + 1, 'Linen'
from public.catalogue_groups where kind = 'blind';

-- Each insert must return one product. Include archived products in max().
with additions(group_key, pricing, code, page) as (
  values (:'day_key', :'day_series'::uuid, 'LN-01', 'P10'),
         ('roller-linen', :'blind_series'::uuid, 'RL-02', 'P22')
)
insert into public.curtain_types
  (catalogue_group_key, catalogue_position, series_id, series_index, category, label, page)
select a.group_key, 10, s.id,
       (select coalesce(max(series_index), 0) + 1 from public.curtain_types where series_id = s.id),
       nullif(g.kind, 'blind')::public.curtain_category, a.code, a.page
from additions a join public.catalogue_groups g on g.key = a.group_key
join public.curtain_series s on s.id = a.pricing and s.is_active
  and s.product_line::text = case when g.kind = 'blind' then 'blind' else 'curtain' end
returning id, label, series_id, series_index, catalogue_group_key;

update public.catalogue_groups set label = 'Natural Linen (Day)'
where key = :'day_key' and kind = 'Day';
update public.catalogue_groups set label = 'Roller Natural Linen'
where key = 'roller-linen' and kind = 'blind';

select g.kind, g.label, g.sort_order, t.catalogue_position, t.id, t.label,
       t.page, t.series_index, s.id, s.vendor_id, s.calc_method, s.cost_rmb_cents, s.sale_sgd_cents
from public.catalogue_groups g join public.curtain_types t on t.catalogue_group_key = g.key
join public.curtain_series s on s.id = t.series_id
where g.key in (:'day_key', 'roller-linen')
order by g.kind, g.sort_order, t.catalogue_position;
rollback;
```

Expect two rows with the approved series IDs and unchanged pricing. Roll back
on any mismatch. For an authorized patch, repeat the reviewed transaction,
inspect the results again and use `commit` in place of the final `rollback`.
Keep the returned keys and a copy of affected rows for recovery.

## Reorder or retire products

Use the same transaction and locks. Supply `group_key` and `product_id`
from a reviewed query. To move an item between positions 10 and 20, choose
an unused positive position such as 15. The admin table and curtain picker
show the stored position, so numbers 10, 15 and 20 keep their gaps. Archiving
a product preserves the numbers of the remaining products. Products without
a position follow all positioned products on their line and fall back to
`series_index` for numbering. Each statement below is a separate example.

```sql
update public.curtain_types set catalogue_position = 15
where id = :'product_id'::uuid and catalogue_group_key = :'group_key'
  and status = 'Active' returning id, catalogue_position;

update public.curtain_types set status = 'Archived'
where id = :'product_id'::uuid and catalogue_group_key = :'group_key'
  and status = 'Active' returning id, status;
```

If there is no gap, first move the affected product to a free position above
the current maximum, then shift affected rows one at a time into vacant
positions before placing it in the new slot. Verify each returned ID. The
unique active position constraint also applies when reactivating a product.
Archive instead of deleting so prior selections remain available.

Keep raw labels and pages intact. Use `catalogue_display_label` for a display
alias and review `catalogue_po_suffix` for duplicate blind codes on purchase
orders. When recovering after commit, restore prior metadata from the saved
rows by ID and archive new products already referenced by orders.

Refresh the admin catalogue and reopen the consultation picker after commit.
Check group names, order, product numbers, sample pages and quote amounts.
Check purchase-order labels for any reused codes. Ordinary catalogue changes
need no app deployment.
