// scripts/seed-catalogue-fixture-local.ts
//
// LOCAL-ONLY fixture for the catalogue-refresh QA environment. Refuses to run
// against anything but a loopback DATABASE_URL — the remote is never a target.
//
//   npx tsx scripts/seed-catalogue-fixture-local.ts
//
// What it does, all inside the disposable local database:
//  1. Ensures the seven curtain series exist (exact DB names, curtain product
//     line, active) with safe synthetic prices where a series has none.
//  2. Runs the same reconciliation the operator command applies, populating
//     the catalogue to the authoritative manifest.
//  3. Ensures at least one discontinued curtain type exists AND — if no
//     window already references a discontinued type — attaches it to the
//     first regular window of the first order, so QA can exercise the
//     "archived selection survives on its own window" path.
//
// Idempotent: re-running makes no further changes.

import "dotenv/config";
import { pathToFileURL } from "node:url";

import { sql } from "kysely";

import { CURTAIN_SERIES } from "../src/lib/curtain-types/manifest";
import {
  connectDb,
  printPlan,
  reconcileApply,
} from "./refresh-curtain-catalogue";

// Synthetic pricing for fixture series only — enough for the "don't offer
// what can't be quoted" gates to see a sellable product.
const FIXTURE_COST_RMB_CENTS = 2500;
const FIXTURE_SALE_SGD_CENTS = 9000;

function assertLocalDatabase(url: string): void {
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error("DATABASE_URL is not a parseable URL");
  }
  if (!["localhost", "127.0.0.1", "::1"].includes(host)) {
    throw new Error(
      `Fixture refuses non-local database "${host}" — point DATABASE_URL at the disposable local Postgres`,
    );
  }
}

async function main() {
  assertLocalDatabase(process.env.DATABASE_URL ?? "");
  const db = connectDb();

  try {
    // ── 1. Series ────────────────────────────────────────────────────────
    const seriesNames = [...CURTAIN_SERIES.Night, ...CURTAIN_SERIES.Day];
    for (const name of seriesNames) {
      const existing = await db
        .selectFrom("curtain_series")
        .select(["id", "is_active", "cost_rmb_cents", "sale_sgd_cents"])
        .where("name", "=", name)
        .where("product_line", "=", "curtain")
        .executeTakeFirst();
      if (!existing) {
        await db
          .insertInto("curtain_series")
          .values({
            name,
            product_line: "curtain",
            is_active: true,
            cost_rmb_cents: FIXTURE_COST_RMB_CENTS,
            sale_sgd_cents: FIXTURE_SALE_SGD_CENTS,
          })
          .execute();
        console.log(`+ series "${name}" (synthetic price)`);
      } else {
        const patch: Record<string, unknown> = {};
        if (!existing.is_active) patch.is_active = true;
        if (existing.cost_rmb_cents == null)
          patch.cost_rmb_cents = FIXTURE_COST_RMB_CENTS;
        if (existing.sale_sgd_cents == null)
          patch.sale_sgd_cents = FIXTURE_SALE_SGD_CENTS;
        if (Object.keys(patch).length > 0) {
          await db
            .updateTable("curtain_series")
            .set(patch)
            .where("id", "=", existing.id)
            .execute();
          console.log(`~ series "${name}" patched: ${Object.keys(patch).join(", ")}`);
        }
      }
    }

    // ── 2. Catalogue reconcile (same locked-transaction path the operator
    //       command uses — plan, apply and idempotency check all inside) ──
    const applied = await reconcileApply(db);
    printPlan(applied, true);
    if (
      applied.updates.length ||
      applied.inserts.length ||
      applied.archives.length
    ) {
      console.log("Catalogue reconciled.");
    } else {
      console.log("Catalogue already matches the manifest.");
    }

    // ── 3. Discontinued-selection fixture ────────────────────────────────
    const archived = await db
      .selectFrom("curtain_types")
      .select(["id"])
      .where("status", "=", "Archived")
      .where("category", "in", ["Day", "Night"])
      .executeTakeFirst();
    let archivedId = archived?.id;
    if (!archivedId) {
      const seriesId = (
        await db
          .selectFrom("curtain_series")
          .select("id")
          .where("name", "=", CURTAIN_SERIES.Night[0])
          .executeTakeFirstOrThrow()
      ).id;
      const inserted = await db
        .insertInto("curtain_types")
        .values({
          label: "FIXTURE-DISCONTINUED",
          category: "Night",
          series_id: seriesId,
          status: "Archived",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      archivedId = inserted.id;
      console.log("+ archived fixture curtain type FIXTURE-DISCONTINUED");
    }

    const referenced = await sql<{ n: number }>`
      select count(*)::int as n from public.windows w
      join public.curtain_types ct on ct.id in (w.day_curtain_type_id, w.night_curtain_type_id, w.blind_type_id)
      where ct.status = 'Archived'
    `.execute(db);
    if ((referenced.rows[0]?.n ?? 0) === 0) {
      const window = await db
        .selectFrom("windows")
        .select("id")
        .where("day_curtain_type_id", "is not", null)
        .where("night_curtain_type_id", "is", null)
        .executeTakeFirst();
      if (window) {
        await db
          .updateTable("windows")
          .set({ night_curtain_type_id: archivedId })
          .where("id", "=", window.id)
          .execute();
        console.log(
          `~ window ${window.id.slice(0, 8)}… now references the discontinued type (QA: retained selection)`,
        );
      } else {
        console.log(
          "! no regular window available to carry the discontinued selection — skipped",
        );
      }
    } else {
      console.log(
        `${referenced.rows[0].n} window(s) already reference a discontinued type.`,
      );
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
