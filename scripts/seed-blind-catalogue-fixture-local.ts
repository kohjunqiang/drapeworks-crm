// scripts/seed-blind-catalogue-fixture-local.ts
//
// LOCAL-ONLY blind catalogue rehearsal fixture. It is never imported by the
// application or run at startup, and refuses any non-loopback DATABASE_URL.
//
//   DATABASE_URL=postgres://...127.0.0.1... npx tsx scripts/seed-blind-catalogue-fixture-local.ts
//
// The fixture uses the user-confirmed 3.5cm pricing target: existing
// Venetian Maple-VB Polymer Large. Production uses the same explicit mapping.
// It seeds missing pricing series with synthetic prices, seeds the critical
// legacy YH25-S502 row when absent, then applies the same locked reconcile as
// the operator. Re-running is idempotent. For a rollback rehearsal use:
//   npx tsx scripts/refresh-blind-catalogue.ts --map-35=large --rehearse-rollback

import "dotenv/config";
import { pathToFileURL } from "node:url";

import { BLIND_SERIES_NAMES } from "../src/lib/curtain-types/blind-reconcile";
import { connectDb, reconcileBlindApply } from "./refresh-blind-catalogue";

const COST = 2500;
const SALE = 9000;

function assertLocal(url: string): void {
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error("DATABASE_URL is not a parseable URL");
  }
  if (!["localhost", "127.0.0.1", "::1"].includes(host)) {
    throw new Error(`Fixture refuses non-local database "${host}"`);
  }
}

async function main() {
  assertLocal(process.env.DATABASE_URL ?? "");
  const db = connectDb();
  try {
    for (const name of Object.values(BLIND_SERIES_NAMES)) {
      const existing = await db
        .selectFrom("curtain_series")
        .select(["id", "is_active", "cost_rmb_cents", "sale_sgd_cents"])
        .where("name", "=", name)
        .where("product_line", "=", "blind")
        .executeTakeFirst();
      if (!existing) {
        await db.insertInto("curtain_series").values({
          name,
          product_line: "blind",
          is_active: true,
          cost_rmb_cents: COST,
          sale_sgd_cents: SALE,
        }).execute();
        console.log(`+ series ${name} (synthetic fixture pricing)`);
      } else if (existing.cost_rmb_cents == null || existing.sale_sgd_cents == null) {
        await db.updateTable("curtain_series").set({
          ...(existing.cost_rmb_cents == null ? { cost_rmb_cents: COST } : {}),
          ...(existing.sale_sgd_cents == null ? { sale_sgd_cents: SALE } : {}),
        }).where("id", "=", existing.id).execute();
        console.log(`~ series ${name} synthetic price gap filled`);
      }
    }

    // Critical compatibility case: an ACTIVE product whose pricing series is
    // inactive must be reusable without activating or moving that series.
    const newVenetian = await db
      .selectFrom("curtain_series")
      .select("id")
      .where("name", "=", BLIND_SERIES_NAMES.newVenetian)
      .where("product_line", "=", "blind")
      .executeTakeFirstOrThrow();
    await db.updateTable("curtain_series").set({ is_active: false })
      .where("id", "=", newVenetian.id).execute();
    const existingLegacy = await db
      .selectFrom("curtain_types")
      .select("id")
      .where("label", "=", "YH25-S502")
      .where("series_id", "=", newVenetian.id)
      .executeTakeFirst();
    if (!existingLegacy) {
      await db.insertInto("curtain_types").values({
        id: "13f09cbb-76c5-4ea0-8b46-34d2178da260",
        label: "YH25-S502",
        category: null,
        series_id: newVenetian.id,
        series_index: 1,
        status: "Active",
      }).execute();
      console.log("+ legacy YH25-S502 in inactive New Venetian Polymer");
    }

    const applied = await reconcileBlindApply(db, "large");
    console.log(
      `fixture reconcile: ${applied.unchanged} unchanged, ${applied.updates.length} updates, ${applied.inserts.length} inserts, ${applied.archives.length} archives (3.5cm pricing: Polymer Large)`,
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
