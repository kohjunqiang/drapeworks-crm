// scripts/refresh-curtain-catalogue.ts
//
// Reconciles the curtain catalogue (curtain_types on the curtain product
// line) to the authoritative manifest in src/lib/curtain-types/manifest.ts.
//
//   npx tsx scripts/refresh-curtain-catalogue.ts           # dry-run (default)
//   npx tsx scripts/refresh-curtain-catalogue.ts --apply   # apply in ONE transaction
//
// Behaviour:
//  - Exact category + series + label matches keep their row (id, photo,
//    series_index all untouched).
//  - Ultimate "104-n" entries code-map onto rows holding the same code with
//    old Chinese descriptions; the label is rewritten to the bare code.
//  - Supplied Day pages overwrite differing pages; Night rows keep theirs.
//  - Active Day/Night curtain rows not in the manifest are ARCHIVED.
//  - Blind-line rows, photos, series and prices are never touched.
//  - Matched-but-archived rows are reactivated.
//
// The run is idempotent: applying twice produces an empty second plan.
// Conflicts (missing/duplicate series, duplicate matching rows) abort apply.

import "dotenv/config";
import { pathToFileURL } from "node:url";

import { Kysely, PostgresDialect, sql, type Transaction } from "kysely";
import { Pool } from "pg";

import { CURTAIN_CATALOGUE } from "../src/lib/curtain-types/manifest";
import {
  planCatalogueReconcile,
  type ExistingCurtainRow,
  type ExistingSeriesRow,
  type ReconcilePlan,
} from "../src/lib/curtain-types/reconcile";
import type { DB } from "../src/lib/db/schema";

export function connectDb(): Kysely<DB> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set");
  return new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new Pool({
        connectionString,
        max: 1,
        // Same rule as src/lib/db/kysely.ts: loopback dev databases have no
        // SSL, the remote always does.
        ssl: /^postgres(?:ql)?:\/\/(?:localhost|127\.0\.0\.1)(?::|\/)/.test(
          connectionString,
        )
          ? false
          : { rejectUnauthorized: false },
      }),
    }),
  });
}

export async function loadCatalogueState(db: Kysely<DB>): Promise<{
  series: ExistingSeriesRow[];
  rows: ExistingCurtainRow[];
}> {
  const [seriesRows, typeRows] = await Promise.all([
    db
      .selectFrom("curtain_series")
      .select(["id", "name", "product_line", "is_active"])
      .execute(),
    db
      .selectFrom("curtain_types")
      .leftJoin(
        "curtain_series",
        "curtain_series.id",
        "curtain_types.series_id",
      )
      .select([
        "curtain_types.id as id",
        "curtain_types.label as label",
        "curtain_types.category as category",
        "curtain_types.status as status",
        "curtain_types.series_id as series_id",
        "curtain_types.series_index as series_index",
        "curtain_types.page as page",
        "curtain_series.product_line as product_line",
      ])
      .execute(),
  ]);

  return {
    series: seriesRows.map((s) => ({
      id: s.id,
      name: s.name,
      productLine: s.product_line,
      isActive: s.is_active,
    })),
    rows: typeRows.map((r) => ({
      id: r.id,
      label: r.label,
      category: r.category,
      status: r.status,
      seriesId: r.series_id,
      seriesIndex: r.series_index,
      page: r.page,
      productLine: r.product_line,
    })),
  };
}

export async function applyPlan(
  trx: Transaction<DB>,
  plan: ReconcilePlan,
): Promise<void> {
  for (const u of plan.updates) {
    await trx
      .updateTable("curtain_types")
      .set({
        ...(u.label !== undefined ? { label: u.label } : {}),
        ...(u.page !== undefined ? { page: u.page } : {}),
        ...(u.reactivate ? { status: "Active" as const } : {}),
      })
      .where("id", "=", u.id)
      .execute();
  }
  for (const i of plan.inserts) {
    await trx
      .insertInto("curtain_types")
      .values({
        label: i.label,
        category: i.category,
        series_id: i.seriesId,
        series_index: i.seriesIndex,
        page: i.page,
        status: "Active",
      })
      .execute();
  }
  for (const a of plan.archives) {
    await trx
      .updateTable("curtain_types")
      .set({ status: "Archived" })
      .where("id", "=", a.id)
      .execute();
  }
}

/**
 * Lock → load → plan → apply → re-plan → assert, all inside ONE transaction.
 *
 * Planning inside the transaction matters: the advisory lock serialises
 * reconcilers, and the table locks block concurrent catalogue writes, so the
 * plan can never be built on state that another admin changed mid-run. The
 * post-apply re-plan must come back empty AND matching the manifest's exact
 * product count — otherwise the whole transaction rolls back, so a partial
 * or surprising reconcile can never commit.
 *
 * Throws (rolls back) on conflicts or a non-idempotent result. Returns the
 * plan that was applied.
 */
export async function reconcileApply(db: Kysely<DB>): Promise<ReconcilePlan> {
  return db.transaction().execute(async (trx) => {
    // Serialise reconcilers, then block concurrent catalogue writes for the
    // whole plan+apply window (reads stay allowed for a running app).
    await sql`select pg_advisory_xact_lock(hashtext('refresh-curtain-catalogue'))`.execute(
      trx,
    );
    await sql`lock table public.curtain_types, public.curtain_series in share row exclusive mode`.execute(
      trx,
    );
    const { rows: [state] } = await sql<{ installed: boolean }>`
      select to_regclass('public.catalogue_groups') is not null as installed
    `.execute(trx);
    if (state.installed) throw new Error("Catalogue is DB-managed. See docs/catalogue-db-patches.md");

    const { series, rows } = await loadCatalogueState(trx);
    const plan = planCatalogueReconcile(series, rows);
    if (plan.conflicts.length > 0) {
      throw new Error(`Reconcile conflicts — rolling back:\n${plan.conflicts.join("\n")}`);
    }
    await applyPlan(trx, plan);

    // In-transaction idempotency + count assertion: a second plan over the
    // post-apply state must be empty and every manifest row matched.
    const after = await loadCatalogueState(trx);
    const rerun = planCatalogueReconcile(after.series, after.rows);
    if (
      rerun.conflicts.length > 0 ||
      rerun.updates.length > 0 ||
      rerun.inserts.length > 0 ||
      rerun.archives.length > 0 ||
      rerun.unchanged !== CURTAIN_CATALOGUE.length
    ) {
      throw new Error(
        `Post-apply verification failed (conflicts=${rerun.conflicts.length} ` +
          `updates=${rerun.updates.length} inserts=${rerun.inserts.length} ` +
          `archives=${rerun.archives.length} unchanged=${rerun.unchanged}/` +
          `${CURTAIN_CATALOGUE.length}) — rolling back`,
      );
    }
    return plan;
  });
}

export function printPlan(plan: ReconcilePlan, applying: boolean): void {
  const day = CURTAIN_CATALOGUE.filter((e) => e.category === "Day");
  const night = CURTAIN_CATALOGUE.filter((e) => e.category === "Night");
  console.log(
    `Manifest: ${CURTAIN_CATALOGUE.length} products (${night.length} Night / ${day.length} Day)`,
  );
  console.log(
    `${applying ? "APPLY" : "DRY-RUN"}: ${plan.unchanged} unchanged, ` +
      `${plan.updates.length} updates, ${plan.inserts.length} inserts, ` +
      `${plan.archives.length} archives, ${plan.conflicts.length} conflicts`,
  );

  if (plan.conflicts.length > 0) {
    console.log("\nCONFLICTS (apply will refuse):");
    for (const c of plan.conflicts) console.log(`  ✗ ${c}`);
  }
  if (plan.updates.length > 0) {
    console.log("\nUpdates:");
    for (const u of plan.updates) {
      console.log(`  ~ ${u.id.slice(0, 8)}… ${u.reasons.join("; ")}`);
    }
  }
  if (plan.inserts.length > 0) {
    console.log("\nInserts:");
    for (const i of plan.inserts) {
      console.log(
        `  + [${i.category}/${i.seriesName}] #${i.seriesIndex} ${i.label}${i.page ? ` ${i.page}` : ""}`,
      );
    }
  }
  if (plan.archives.length > 0) {
    console.log("\nArchives (not in manifest):");
    for (const a of plan.archives) {
      console.log(`  - ${a.label}${a.seriesName ? ` [${a.seriesName}]` : ""}`);
    }
  }
}

async function main() {
  const apply = process.argv.includes("--apply");
  const db = connectDb();
  try {
    const { series, rows } = await loadCatalogueState(db);
    const plan = planCatalogueReconcile(series, rows);
    printPlan(plan, apply);

    if (!apply) {
      console.log("\nDry-run only — re-run with --apply to write.");
      if (plan.conflicts.length > 0) process.exitCode = 2;
      return;
    }
    if (plan.conflicts.length > 0) {
      console.error("\nRefusing to apply while conflicts exist.");
      process.exitCode = 2;
      return;
    }
    if (
      plan.updates.length === 0 &&
      plan.inserts.length === 0 &&
      plan.archives.length === 0
    ) {
      console.log("\nCatalogue already matches the manifest — nothing to do.");
      return;
    }

    // The plan shown above was computed unlocked for reporting; the real
    // apply re-loads and re-plans inside the locked transaction, so what
    // commits is always computed against the latest state.
    const applied = await reconcileApply(db);
    printPlan(applied, true);
    console.log(
      "\nApplied in a single locked transaction; in-transaction verification passed (second plan empty, manifest fully matched).",
    );
  } finally {
    await db.destroy();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
