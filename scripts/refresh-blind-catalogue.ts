// scripts/refresh-blind-catalogue.ts
//
// Reconciles blind-line curtain_types to src/lib/curtain-types/blind-manifest.ts.
//
//   npx tsx scripts/refresh-blind-catalogue.ts --map-35=large   # dry-run
//   npx tsx scripts/refresh-blind-catalogue.ts --map-35=large --apply
//   npx tsx scripts/refresh-blind-catalogue.ts --map-35=large --rehearse-rollback
//
// Dry-run is the default. Apply is one locked transaction with an in-transaction
// re-plan/postverify. Existing row ids, labels, photos, pricing series, vendors,
// rates and series_index values are never rewritten; matched rows only gain
// catalogue_group_key (and reactivate when needed). Unlisted blind rows archive.
// The user-confirmed 3.5cm target is Venetian Maple-VB Polymer Large; the
// superseded --map-35=standard choice is rejected rather than applied.

import "dotenv/config";
import { pathToFileURL } from "node:url";

import { Kysely, PostgresDialect, sql, type Transaction } from "kysely";
import { Pool } from "pg";

import { BLIND_CATALOGUE, BLIND_GROUPS } from "../src/lib/curtain-types/blind-manifest";
import {
  blindCatalogueVerificationProblems,
  planBlindCatalogueReconcile,
  type BlindReconcilePlan,
  type ExistingBlindSeriesRow,
  type ExistingBlindTypeRow,
  type Maple35PricingChoice,
} from "../src/lib/curtain-types/blind-reconcile";
import type { DB } from "../src/lib/db/schema";

export function connectDb(): Kysely<DB> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set");
  return new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new Pool({
        connectionString,
        max: 1,
        ssl: /^postgres(?:ql)?:\/\/(?:localhost|127\.0\.0\.1)(?::|\/)/.test(connectionString)
          ? false
          : { rejectUnauthorized: false },
      }),
    }),
  });
}

export async function loadBlindCatalogueState(db: Kysely<DB>): Promise<{
  series: ExistingBlindSeriesRow[];
  rows: ExistingBlindTypeRow[];
}> {
  const [seriesRows, typeRows] = await Promise.all([
    db.selectFrom("curtain_series").select(["id", "name", "product_line", "is_active"]).execute(),
    db
      .selectFrom("curtain_types")
      .leftJoin("curtain_series", "curtain_series.id", "curtain_types.series_id")
      .select([
        "curtain_types.id as id",
        "curtain_types.label as label",
        "curtain_types.status as status",
        "curtain_types.series_id as series_id",
        "curtain_types.series_index as series_index",
        "curtain_types.page as page",
        "curtain_types.catalogue_group_key as catalogue_group_key",
        "curtain_series.product_line as product_line",
      ])
      .execute(),
  ]);
  return {
    series: seriesRows.map((row) => ({
      id: row.id,
      name: row.name,
      productLine: row.product_line,
      isActive: row.is_active,
    })),
    rows: typeRows.map((row) => ({
      id: row.id,
      label: row.label,
      status: row.status,
      seriesId: row.series_id,
      seriesIndex: row.series_index,
      page: row.page,
      catalogueGroupKey: row.catalogue_group_key,
      productLine: row.product_line,
    })),
  };
}

type PreservationSnapshot = {
  seriesJson: string;
  curtainsJson: string;
  blindIdentityJson: string;
};

function stableJson(value: unknown): string {
  const normalise = (input: unknown): unknown => {
    if (input instanceof Date) return input.toISOString();
    if (Array.isArray(input)) return input.map(normalise);
    if (input && typeof input === "object") {
      return Object.fromEntries(
        Object.entries(input as Record<string, unknown>)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, entry]) => [key, normalise(entry)]),
      );
    }
    return input;
  };
  return JSON.stringify(normalise(value));
}

/**
 * Facts the refresh is forbidden to change. The entire pricing-series table is
 * snapshotted (vendor, rates, active flags included); every non-blind row is
 * snapshotted whole; pre-existing blind rows are compared only on identity,
 * raw label, pricing-series and photo fields because status, catalogue_group_key
 * and authoritative page corrections are the intentional mutation surfaces.
 */
async function loadPreservationSnapshot(
  db: Kysely<DB>,
  blindIds?: Set<string>,
): Promise<PreservationSnapshot> {
  const [seriesRows, typeRows] = await Promise.all([
    db.selectFrom("curtain_series").selectAll().orderBy("id", "asc").execute(),
    db
      .selectFrom("curtain_types")
      .leftJoin("curtain_series", "curtain_series.id", "curtain_types.series_id")
      .select([
        "curtain_types.id as id",
        "curtain_types.label as label",
        "curtain_types.category as category",
        "curtain_types.photo_path as photo_path",
        "curtain_types.photo_mime as photo_mime",
        "curtain_types.status as status",
        "curtain_types.created_by as created_by",
        "curtain_types.created_at as created_at",
        "curtain_types.updated_at as updated_at",
        "curtain_types.series_id as series_id",
        "curtain_types.series_index as series_index",
        "curtain_types.page as page",
        "curtain_types.catalogue_group_key as catalogue_group_key",
        "curtain_series.product_line as product_line",
      ])
      .orderBy("curtain_types.id", "asc")
      .execute(),
  ]);

  const curtainRows = typeRows
    .filter((row) => row.product_line !== "blind")
    .map(({ product_line: _productLine, ...row }) => row);
  const blindIdentity = typeRows
    .filter(
      (row) =>
        row.product_line === "blind" &&
        (!blindIds || blindIds.has(row.id)),
    )
    .map((row) => ({
      id: row.id,
      label: row.label,
      photo_path: row.photo_path,
      photo_mime: row.photo_mime,
      series_id: row.series_id,
      series_index: row.series_index,
    }));

  return {
    seriesJson: stableJson(seriesRows),
    curtainsJson: stableJson(curtainRows),
    blindIdentityJson: stableJson(blindIdentity),
  };
}

function assertPreserved(before: PreservationSnapshot, after: PreservationSnapshot): void {
  const problems: string[] = [];
  if (before.seriesJson !== after.seriesJson) {
    problems.push("pricing series/vendor/rate/active state changed");
  }
  if (before.curtainsJson !== after.curtainsJson) {
    problems.push("one or more curtain rows changed");
  }
  if (before.blindIdentityJson !== after.blindIdentityJson) {
    problems.push("a pre-existing blind row's id/raw-label/photo/pricing-series/series_index changed");
  }
  if (problems.length > 0) {
    throw new Error(`Preservation verification failed — rolling back: ${problems.join("; ")}`);
  }
}

export async function applyBlindPlan(trx: Transaction<DB>, plan: BlindReconcilePlan): Promise<void> {
  for (const update of plan.updates) {
    await trx
      .updateTable("curtain_types")
      .set({
        ...(update.assignGroup ? { catalogue_group_key: update.groupKey } : {}),
        ...(update.reactivate ? { status: "Active" as const } : {}),
        ...(update.correctPage ? { page: update.page } : {}),
      })
      .where("id", "=", update.id)
      .execute();
  }
  for (const insert of plan.inserts) {
    await trx
      .insertInto("curtain_types")
      .values({
        label: insert.label,
        category: null,
        series_id: insert.seriesId,
        series_index: insert.seriesIndex,
        page: insert.page,
        catalogue_group_key: insert.groupKey,
        status: "Active",
      })
      .execute();
  }
  for (const archive of plan.archives) {
    await trx
      .updateTable("curtain_types")
      .set({ status: "Archived" })
      .where("id", "=", archive.id)
      .execute();
  }
}

function assertVerified(plan: BlindReconcilePlan): void {
  if (
    plan.conflicts.length > 0 ||
    plan.updates.length > 0 ||
    plan.inserts.length > 0 ||
    plan.archives.length > 0 ||
    plan.unchanged !== BLIND_CATALOGUE.length
  ) {
    throw new Error(
      `Post-apply verification failed (conflicts=${plan.conflicts.length} updates=${plan.updates.length} inserts=${plan.inserts.length} archives=${plan.archives.length} unchanged=${plan.unchanged}/${BLIND_CATALOGUE.length}) — rolling back`,
    );
  }
}

export async function reconcileBlindApply(
  db: Kysely<DB>,
  maple35Pricing: Maple35PricingChoice | undefined,
  rehearseRollback = false,
): Promise<BlindReconcilePlan> {
  const ROLLBACK = "BLIND_REHEARSAL_ROLLBACK";
  let planned: BlindReconcilePlan | undefined;
  try {
    return await db.transaction().execute(async (trx) => {
      await sql`select pg_advisory_xact_lock(hashtext('refresh-blind-catalogue'))`.execute(trx);
      await sql`lock table public.curtain_types, public.curtain_series in share row exclusive mode`.execute(trx);
      const { rows: [state] } = await sql<{ installed: boolean }>`
        select to_regclass('public.catalogue_groups') is not null as installed
      `.execute(trx);
      if (state.installed) throw new Error("Catalogue is DB-managed. See docs/catalogue-db-patches.md");
      const [before, preservationBefore] = await Promise.all([
        loadBlindCatalogueState(trx),
        loadPreservationSnapshot(trx),
      ]);
      const priorBlindIds = new Set(
        before.rows.filter((row) => row.productLine === "blind").map((row) => row.id),
      );
      const plan = planBlindCatalogueReconcile(before.series, before.rows, { maple35Pricing });
      planned = plan;
      if (plan.conflicts.length > 0) {
        throw new Error(`Reconcile conflicts — rolling back:\n${plan.conflicts.join("\n")}`);
      }
      await applyBlindPlan(trx, plan);
      const [after, preservationAfter] = await Promise.all([
        loadBlindCatalogueState(trx),
        loadPreservationSnapshot(trx, priorBlindIds),
      ]);
      const rerun = planBlindCatalogueReconcile(after.series, after.rows, { maple35Pricing });
      assertVerified(rerun);
      const tupleProblems = blindCatalogueVerificationProblems(after.rows);
      if (tupleProblems.length > 0) {
        throw new Error(
          `Ordered catalogue verification failed — rolling back:\n${tupleProblems.join("\n")}`,
        );
      }
      assertPreserved(preservationBefore, preservationAfter);
      // Force every immediate constraint check before a rehearsal claims the
      // write would have committed; the subsequent error is only the rollback signal.
      await sql`set constraints all immediate`.execute(trx);
      if (rehearseRollback) throw new Error(ROLLBACK);
      return plan;
    });
  } catch (error) {
    if (rehearseRollback && error instanceof Error && error.message === ROLLBACK && planned) {
      // The whole rehearsal ran with ordinary constraints enforced. Returning
      // the pre-rollback plan tells the operator exactly what WOULD have been
      // applied; the transaction itself has already rolled every write back.
      return planned;
    }
    throw error;
  }
}

export function printBlindPlan(plan: BlindReconcilePlan, applying: boolean): void {
  console.log(`Manifest: ${BLIND_CATALOGUE.length} products in ${BLIND_GROUPS.length} groups`);
  for (const group of BLIND_GROUPS) {
    console.log(`  ${group.label}: ${BLIND_CATALOGUE.filter((entry) => entry.groupKey === group.key).length}`);
  }
  console.log(
    `${applying ? "APPLY" : "DRY-RUN"}: ${plan.unchanged} unchanged, ${plan.updates.length} group/status updates, ${plan.inserts.length} inserts, ${plan.archives.length} archives, ${plan.conflicts.length} conflicts`,
  );
  if (plan.conflicts.length) {
    console.log("\nCONFLICTS (apply will refuse):");
    for (const conflict of plan.conflicts) console.log(`  ✗ ${conflict}`);
  }
  if (plan.updates.length) {
    console.log("\nUpdates:");
    for (const update of plan.updates) {
      console.log(`  ~ ${update.id} ${update.label}: ${update.reasons.join("; ")}`);
    }
  }
  if (plan.inserts.length) {
    console.log("\nInserts:");
    for (const insert of plan.inserts) {
      console.log(`  + [${insert.groupLabel}] ${insert.label}${insert.page ? ` ${insert.page}` : ""} -> ${insert.seriesName} #${insert.seriesIndex}`);
    }
  }
  if (plan.archives.length) {
    console.log("\nArchives (unlisted blind rows):");
    for (const archive of plan.archives) {
      console.log(`  - ${archive.label}${archive.seriesName ? ` [${archive.seriesName}]` : ""}`);
    }
  }
}

function parseMap35(): Maple35PricingChoice | undefined {
  const arg = process.argv.find((value) => value.startsWith("--map-35="));
  if (!arg) return undefined;
  const value = arg.slice("--map-35=".length);
  if (value === "standard" || value === "large") return value;
  throw new Error("--map-35 must be standard or large");
}

async function main() {
  const apply = process.argv.includes("--apply");
  const rehearse = process.argv.includes("--rehearse-rollback");
  const maple35Pricing = parseMap35();
  const db = connectDb();
  try {
    const state = await loadBlindCatalogueState(db);
    const plan = planBlindCatalogueReconcile(state.series, state.rows, { maple35Pricing });
    printBlindPlan(plan, apply);
    if (!apply && !rehearse) {
      console.log("\nDry-run only — re-run with --apply to write. Local fixture rehearsal may use --rehearse-rollback.");
      if (plan.conflicts.length) process.exitCode = 2;
      return;
    }
    if (plan.conflicts.length) {
      console.error("\nRefusing to apply while conflicts exist.");
      process.exitCode = 2;
      return;
    }
    const applied = await reconcileBlindApply(db, maple35Pricing, rehearse);
    if (rehearse) {
      console.log("\nRehearsal completed with constraints enforced and rolled back; database left unchanged.");
    } else {
      printBlindPlan(applied, true);
      console.log("\nApplied in one locked transaction; postverify matched every ordered manifest tuple.");
    }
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
