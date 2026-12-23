// One-time snapshot, independent of the regular migration queue.
// npx tsx scripts/bootstrap-catalogue-db.ts [--apply]
import "dotenv/config";
import { Kysely, PostgresDialect, sql, type Transaction } from "kysely";
import { Pool } from "pg";
import {
  BLIND_GROUPS,
  blindCanonicalDisplayLabel,
  blindCatalogueOrdinal,
  blindProcurementDisambiguator,
} from "../src/lib/curtain-types/blind-manifest";
import { CURTAIN_SERIES, catalogueOrdinal } from "../src/lib/curtain-types/manifest";
import type { CatalogueGroups, DB } from "../src/lib/db/schema";

async function bootstrap(tx: Transaction<DB>) {
  await sql`set local lock_timeout = '5s'`.execute(tx);
  await sql`set local search_path = public, pg_catalog`.execute(tx);
  await sql`lock table public.curtain_types in access exclusive mode`.execute(tx);
  await sql`lock table public.curtain_series in share row exclusive mode`.execute(tx);

  // DDL and data commit together. Never replay the snapshot over a later patch.
  const { rows: [state] } = await sql<{ installed: boolean; columns: number }>`
    select to_regclass('public.catalogue_groups') is not null as installed,
      (select count(*)::int from pg_attribute
       where attrelid = 'public.curtain_types'::regclass and not attisdropped
         and attname in ('catalogue_position', 'catalogue_display_label', 'catalogue_kind', 'catalogue_po_suffix')) as columns
  `.execute(tx);
  if (state.installed && state.columns === 4) return { alreadyInstalled: true };
  if (state.installed || state.columns) throw new Error("Incomplete catalogue schema. Inspect before retrying.");

  const products = await tx.selectFrom("curtain_types")
    .select(["id", "label", "series_id", "category", "catalogue_group_key", "status"]).execute();
  const historicalKeys = new Set<string>(BLIND_GROUPS.map((group) => group.key));
  const invalidKeys = new Set<string>();
  for (const { catalogue_group_key: key, category } of products) {
    if (key !== null && (category !== null || !historicalKeys.has(key))) invalidKeys.add(key);
  }
  if (invalidKeys.size) {
    throw new Error(
      `Unknown or misplaced historical catalogue keys: ${JSON.stringify([...invalidKeys])}. ` +
      "Review active and archived rows using docs/catalogue-db-patches.md before retrying.",
    );
  }

  await sql`
    create table public.catalogue_groups (
      key text primary key check (btrim(key) <> ''),
      kind text not null check (kind in ('Day','Night','blind')),
      label text not null check (btrim(label) <> ''),
      sort_order integer not null check (sort_order > 0),
      disambiguator text check (btrim(disambiguator) <> ''),
      check (kind = 'blind' or key ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
      unique (key, kind)
    );
    create unique index catalogue_groups_line_order
      on public.catalogue_groups ((kind = 'blind'), sort_order);
    alter table public.catalogue_groups enable row level security;
    revoke all on public.catalogue_groups from public;
    do $$
    begin
      if exists (select from pg_roles where rolname = 'anon') then
        revoke all on public.catalogue_groups from anon;
      end if;
      if exists (select from pg_roles where rolname = 'authenticated') then
        revoke all on public.catalogue_groups from authenticated;
      end if;
    end $$;
  `.execute(tx);

  const series = await tx.selectFrom("curtain_series").select(["id", "name"])
    .where("product_line", "=", "curtain").execute();
  const curtains = new Map<string, CatalogueGroups>();
  for (const kind of ["Night", "Day"] as const) {
    for (const label of CURTAIN_SERIES[kind]) {
      const matches = series.filter((s) => s.name === label);
      if (matches.length > 1) throw new Error(`Ambiguous curtain series: ${label}`);
      if (!matches.length) continue;
      const key = matches[0].id;
      curtains.set(key, { key, kind, label, sort_order: curtains.size + 1, disambiguator: null });
    }
  }
  const groups: CatalogueGroups[] = [
    ...curtains.values(),
    ...BLIND_GROUPS.map((g, i) => ({ ...g, kind: "blind" as const, sort_order: i + 1 })),
  ];
  await tx.insertInto("catalogue_groups").values(groups).execute();

  // A null group key skips the composite FK for legacy ungrouped products.
  await sql`
    alter table public.curtain_types
      add column catalogue_kind text generated always as
        (case category when 'Day' then 'Day' when 'Night' then 'Night' else 'blind' end) stored,
      add column catalogue_display_label text check (btrim(catalogue_display_label) <> ''),
      add column catalogue_po_suffix text check (btrim(catalogue_po_suffix) <> ''),
      add column catalogue_position integer,
      add check (catalogue_position is null or (catalogue_position > 0 and catalogue_group_key is not null)),
      add foreign key (catalogue_group_key, catalogue_kind) references public.catalogue_groups(key, kind);
    create unique index curtain_types_active_catalogue_position
      on public.curtain_types (catalogue_group_key, catalogue_position)
      where status = 'Active' and catalogue_position is not null;
  `.execute(tx);

  const updates = [];
  for (const row of products) {
    const curtain = row.series_id && curtains.get(row.series_id);
    const group = curtain && curtain.kind === row.category ? curtain : null;
    const key = group?.key ?? row.catalogue_group_key;
    const label = row.category ? row.label : blindCanonicalDisplayLabel(row);
    const alias = label === row.label ? null : label;
    const ordinal = group
      ? catalogueOrdinal(row.category, group.label, label)
      : blindCatalogueOrdinal(key, label);
    const rank = ordinal ?? null;
    const suffix = row.category ? null : blindProcurementDisambiguator(key, label);
    if (key !== row.catalogue_group_key || rank !== null || alias !== null || suffix !== null) {
      updates.push({ id: row.id, key, rank, alias, suffix, status: row.status });
    }
  }
  const result = await sql`
    update public.curtain_types t
      set catalogue_group_key = u.key, catalogue_position = u.rank,
          catalogue_display_label = u.alias, catalogue_po_suffix = u.suffix
      from jsonb_to_recordset(${JSON.stringify(updates)}::jsonb)
        as u(id uuid, key text, rank integer, alias text, suffix text)
      where t.id = u.id
  `.execute(tx);
  if (Number(result.numAffectedRows) !== updates.length) throw new Error("Incomplete catalogue update");
  return {
    groups: groups.length, updated: updates.length,
    positioned: updates.filter((u) => u.rank !== null).length,
    activePositioned: updates.filter((u) => u.rank !== null && u.status === "Active").length,
    suffixes: updates.filter((u) => u.suffix !== null).length,
    aliases: updates.filter((u) => u.alias !== null).length,
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== "--apply")) throw new Error("Expected only [--apply]");
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set");
  const pool = new Pool({
    connectionString, max: 1, connectionTimeoutMillis: 10_000,
    ssl: ["localhost", "127.0.0.1", "[::1]"].includes(new URL(connectionString).hostname)
      ? false : { rejectUnauthorized: false },
  });
  const db = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  const dryRun = new Error("Dry run");
  try {
    await db.transaction().execute(async (tx) => {
      console.log(await bootstrap(tx));
      if (!args.length) throw dryRun;
    });
    console.log("Committed.");
  } catch (error) {
    if (error !== dryRun) throw error;
    console.log("Dry run rolled back.");
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "Bootstrap failed");
  process.exitCode = 1;
});
