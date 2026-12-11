// scripts/rebaseline-mesh-quotes.ts
//
// Mesh re-baselining operator tool. Snapshot mode records the live calculator
// result and staleness for every mesh order with a captured quote baseline;
// apply mode rewrites only that baseline for orders the snapshot found fresh.
// Neither mode reads customer names, phones, or addresses, and apply never
// touches price_quoted_cents.
//
// Usage:
//   npx tsx scripts/rebaseline-mesh-quotes.ts --snapshot <out.json>
//   npx tsx scripts/rebaseline-mesh-quotes.ts --apply <snapshot.json> [--execute]

import "dotenv/config";
import { readFile, writeFile } from "node:fs/promises";

import { Kysely, PostgresDialect, sql, type Transaction } from "kysely";
import { Pool } from "pg";

import type {
  DB,
  FulfilmentStatus,
  FreightMode,
  ProductLine,
} from "../src/lib/db/schema";
import { meshOverLimitActionOf } from "../src/lib/orders/mesh-draw-rules";
import * as meshCalc from "../src/lib/pricing/mesh-calculator";
import { meshCategoryMinimumSgdCents } from "../src/lib/pricing/order-minimums";
import { quoteStaleness } from "../src/lib/pricing/quote-staleness";

const USAGE = [
  "Usage:",
  "  npx tsx scripts/rebaseline-mesh-quotes.ts --snapshot <out.json>",
  "  npx tsx scripts/rebaseline-mesh-quotes.ts --apply <snapshot.json> [--execute]",
].join("\n");

const LEGACY_SNAPSHOT_RULE = "legacy (floored customer area)";
const DOUBLE_DRAW_SNAPSHOT_RULE = "double-draw uplift";
const DYNAMIC_DOUBLE_DRAW_SNAPSHOT_RULE = "dynamic double-draw surcharge";
const APPLY_PRICING_RULE_MESSAGE =
  "Pricing rule: dynamic double-draw surcharge";

function calculatorRule(): string {
  if (typeof meshCalc.meshDoubleDrawSurcharge === "function") {
    return DYNAMIC_DOUBLE_DRAW_SNAPSHOT_RULE;
  }
  return "doubleDrawUpliftBps" in meshCalc
    ? DOUBLE_DRAW_SNAPSHOT_RULE
    : LEGACY_SNAPSHOT_RULE;
}

type Cli =
  | { mode: "snapshot"; outPath: string }
  | { mode: "apply"; snapshotPath: string; execute: boolean };

function parseArgs(argv: string[]): Cli {
  if (
    argv.length === 2 &&
    argv[0] === "--snapshot" &&
    argv[1] &&
    !argv[1].startsWith("--")
  ) {
    return { mode: "snapshot", outPath: argv[1] };
  }
  if (
    (argv.length === 2 || argv.length === 3) &&
    argv[0] === "--apply" &&
    argv[1] &&
    !argv[1].startsWith("--") &&
    (argv.length === 2 || argv[2] === "--execute")
  ) {
    return {
      mode: "apply",
      snapshotPath: argv[1],
      execute: argv.length === 3,
    };
  }
  throw new Error(`Invalid arguments.\n${USAGE}`);
}

type DbOrTrx = Kysely<DB> | Transaction<DB>;

function createDb(): Kysely<DB> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error("DATABASE_URL is not set");

  // Same connection shape as scripts/db-query.ts: dotenv/config above, one pg
  // connection, and SSL except on a loopback development database.
  return new Kysely<DB>({
    dialect: new PostgresDialect({
      pool: new Pool({
        connectionString,
        max: 1,
        ssl: /^postgres(?:ql)?:\/\/(?:localhost|127\.0\.0\.1)(?::|\/)/.test(
          connectionString,
        )
          ? false
          : { rejectUnauthorized: false },
      }),
    }),
  });
}

// Mirrors src/lib/pricing/order-quote.ts L52-86.
function assumptionsRowToCalc(r: {
  fx_sgd_to_rmb: number;
  gst_bps: number;
  other_cost_bps: number;
  groupbuy_discount_bps: number;
  bundle_discount_bps: number;
  style_multiplier: number;
  handyman_single_sgd_cents: number;
  handyman_double_sgd_cents: number;
  handyman_blinds_sgd_cents: number;
  handyman_mesh_sgd_cents: number;
  sea_freight_rmb_cents_per_m3: number;
  air_freight_rate_bps: number;
  air_freight_floor_rmb_cents: number;
  air_freight_cap_rmb_cents: number;
  mesh_air_freight_cap_rmb_cents: number;
  track_cost_rmb_cents_per_m: number;
}): meshCalc.MeshCalcAssumptions {
  return {
    fxSgdToRmb: r.fx_sgd_to_rmb,
    gstBps: r.gst_bps,
    otherCostBps: r.other_cost_bps,
    groupbuyDiscountBps: r.groupbuy_discount_bps,
    bundleDiscountBps: r.bundle_discount_bps,
    styleMultiplier: r.style_multiplier,
    handymanSingleSgdCents: r.handyman_single_sgd_cents,
    handymanDoubleSgdCents: r.handyman_double_sgd_cents,
    handymanBlindsSgdCents: r.handyman_blinds_sgd_cents,
    handymanMeshSgdCents: r.handyman_mesh_sgd_cents,
    seaFreightRmbCentsPerM3: r.sea_freight_rmb_cents_per_m3,
    airFreightRateBps: r.air_freight_rate_bps,
    airFreightFloorRmbCents: r.air_freight_floor_rmb_cents,
    airFreightCapRmbCents: r.air_freight_cap_rmb_cents,
    meshAirFreightCapRmbCents: r.mesh_air_freight_cap_rmb_cents,
    trackCostRmbCentsPerM: r.track_cost_rmb_cents_per_m,
  };
}

// Mirrors src/lib/pricing/order-quote.ts L154-245. Categories and colours are
// deliberately unfiltered on is_active; bands and systems are active-only;
// minimum areas join mesh_systems for the system name.
async function loadMeshPriceBook(db: DbOrTrx): Promise<meshCalc.MeshPriceBook> {
  const [categoryRows, colourRows, bandRows, systemRows, minimumRows, costBasisRow] =
    await Promise.all([
      db
        .selectFrom("mesh_categories")
        .select([
          "id",
          "name",
          "cost_rmb_cents_per_sqm",
          "sale_sgd_cents_per_sqm",
          "double_draw_dynamic_enabled",
          "double_draw_min_surcharge_bps",
          "double_draw_margin_step_bps",
          "single_draw_max_cm",
          "double_draw_max_cm",
          "over_limit_action",
          "allows_sliding_door",
          "allows_l_shape",
        ])
        .execute(),
      db
        .selectFrom("mesh_colours")
        .select(["id", "surcharge_rmb_cents", "surcharge_sgd_cents"])
        .execute(),
      db
        .selectFrom("mesh_system_bands")
        .select(["max_width_cm", "single_system", "double_system"])
        .where("is_active", "=", true)
        .execute(),
      db
        .selectFrom("mesh_systems")
        .select(["name", "double_cost_rmb_cents"])
        .where("is_active", "=", true)
        .execute(),
      db
        .selectFrom("mesh_minimum_areas")
        .innerJoin("mesh_systems", "mesh_systems.id", "mesh_minimum_areas.system_id")
        .select([
          "mesh_minimum_areas.category_id as category_id",
          "mesh_systems.name as system_name",
          "mesh_minimum_areas.min_area_cm2_per_leaf as min_area_cm2_per_leaf",
        ])
        .execute(),
      db
        .selectFrom("pricing_assumptions")
        .select([
          "fx_sgd_to_rmb",
          "gst_bps",
          "other_cost_bps",
          "handyman_mesh_sgd_cents",
        ])
        .where("singleton", "=", true)
        .executeTakeFirst(),
    ]);

  if (!costBasisRow) {
    throw new Error("pricing_assumptions singleton row is missing");
  }

  const rates: meshCalc.MeshPriceBook["rates"] = {};
  const rules: meshCalc.MeshPriceBook["rules"] = {};
  for (const r of categoryRows) {
    rates[r.id] = {
      costRmbCentsPerSqm: r.cost_rmb_cents_per_sqm,
      saleSgdCentsPerSqm: r.sale_sgd_cents_per_sqm,
      minimumOrderSgdCents: meshCategoryMinimumSgdCents(r.name),
    };
    rules[r.id] = {
      name: r.name,
      doubleDrawDynamicEnabled: r.double_draw_dynamic_enabled,
      doubleDrawMinSurchargeBps: r.double_draw_min_surcharge_bps,
      doubleDrawMarginStepBps: r.double_draw_margin_step_bps,
      singleDrawMaxCm: r.single_draw_max_cm,
      doubleDrawMaxCm: r.double_draw_max_cm,
      overLimitAction: meshOverLimitActionOf(r.over_limit_action),
      allowsSlidingDoor: r.allows_sliding_door,
      allowsLShape: r.allows_l_shape,
    };
  }

  const colours: meshCalc.MeshPriceBook["colours"] = {};
  for (const r of colourRows) {
    colours[r.id] = {
      costRmbCents: r.surcharge_rmb_cents,
      saleSgdCents: r.surcharge_sgd_cents,
    };
  }

  const doubleSurcharges: meshCalc.MeshPriceBook["doubleSurcharges"] = {};
  for (const r of systemRows) {
    doubleSurcharges[r.name.trim().toLowerCase()] = {
      costRmbCents: r.double_cost_rmb_cents,
    };
  }

  const minimumAreas: meshCalc.MeshPriceBook["minimumAreas"] = {};
  for (const r of minimumRows) {
    minimumAreas[meshCalc.minimumKey(r.category_id, r.system_name)] =
      r.min_area_cm2_per_leaf;
  }

  return {
    rates,
    colours,
    rules,
    costBasis: {
      fxSgdToRmb: costBasisRow.fx_sgd_to_rmb,
      gstBps: costBasisRow.gst_bps,
      otherCostBps: costBasisRow.other_cost_bps,
      handymanMeshSgdCents: costBasisRow.handyman_mesh_sgd_cents,
    },
    minimumAreas,
    bands: bandRows.map((b) => ({
      maxWidthCm: b.max_width_cm,
      singleSystem: b.single_system,
      doubleSystem: b.double_system,
    })),
    doubleSurcharges,
  };
}

// Mirrors the row shape and mapper at src/lib/pricing/order-quote.ts L314-342.
type MeshPanelRow = {
  category_id: string | null;
  colour_id: string | null;
  width_cm: number | null;
  height_cm: number | null;
  draw: meshCalc.MeshPanel["draw"];
  mfg_width_cm: number | null;
  mfg_height_cm: number | null;
  room_label: string | null;
  room_position: number | null;
  category_name: string | null;
};

const rowToMeshPanel = (p: MeshPanelRow): meshCalc.MeshPanel => ({
  categoryId: p.category_id,
  colourId: p.colour_id,
  widthCm: p.width_cm,
  heightCm: p.height_cm,
  costWidthCm: p.mfg_width_cm,
  costHeightCm: p.mfg_height_cm,
  draw: p.draw,
  roomIndex: p.room_position ?? undefined,
  roomLabel: p.room_label,
  itemDetail: p.category_name,
});

type MeshQuoteOrder = {
  id: string;
  display_id: string;
  order_reference: string | null;
  current_status: FulfilmentStatus;
  product_line: ProductLine;
  freight_mode: FreightMode;
  extra_install_sgd_cents: number;
  discount_bps: number;
  price_calc_at_quote_cents: number | null;
};

type MeshQuoteInputs = {
  orders: MeshQuoteOrder[];
  panelsByOrder: Map<string, meshCalc.MeshPanel[]>;
  book: meshCalc.MeshPriceBook;
  assumptions: meshCalc.MeshCalcAssumptions;
};

// Mirrors the orders select in src/lib/pricing/order-quote.ts L638-651, with
// the snapshot scope (mesh + captured baseline) and the operator-facing
// reference/status columns added. No customer columns are selected.
async function loadMeshOrders(db: DbOrTrx, orderIds?: string[]) {
  let query = db
    .selectFrom("orders")
    .select([
      "id",
      "display_id",
      "order_reference",
      "current_status",
      "product_line",
      "freight_mode",
      "extra_install_sgd_cents",
      "discount_bps",
      "price_calc_at_quote_cents",
      "curtain_package_sale_sgd_cents",
      "curtain_package_rules",
    ])
    .where("product_line", "=", "mesh")
    .where("price_calc_at_quote_cents", "is not", null);

  if (orderIds) query = query.where("id", "in", orderIds);
  return query.orderBy("display_id", "asc").execute();
}

// Mirrors the mesh_panels select in src/lib/pricing/order-quote.ts L708-734,
// including the manufacturing dimensions. Panels are ordered in capture order
// as in the single-order path at L583-585.
async function loadMeshPanels(db: DbOrTrx, orderIds: string[]) {
  if (orderIds.length === 0) return [];

  return db
    .selectFrom("mesh_panels")
    .innerJoin("rooms", "rooms.id", "mesh_panels.room_id")
    .leftJoin(
      "mesh_categories",
      "mesh_categories.id",
      "mesh_panels.category_id",
    )
    .leftJoin(
      "manufacture_measurements as mm",
      "mm.mesh_panel_id",
      "mesh_panels.id",
    )
    .select([
      "rooms.order_id as order_id",
      "mesh_panels.category_id as category_id",
      "mesh_panels.colour_id as colour_id",
      "mesh_panels.width_cm as width_cm",
      "mesh_panels.height_cm as height_cm",
      "mm.mfg_width_cm as mfg_width_cm",
      "mm.mfg_height_cm as mfg_height_cm",
      "mesh_panels.draw as draw",
      "rooms.label as room_label",
      "rooms.position as room_position",
      "mesh_categories.name as category_name",
    ])
    .where("rooms.order_id", "in", orderIds)
    .orderBy("rooms.position", "asc")
    .orderBy("mesh_panels.position", "asc")
    .execute();
}

// Input loader shared by snapshot and apply modes.
async function loadMeshQuoteInputs(
  db: DbOrTrx,
  orderIds?: string[],
): Promise<MeshQuoteInputs> {
  const orders =
    orderIds && orderIds.length === 0
      ? []
      : await loadMeshOrders(db, orderIds);
  const scopedOrderIds = orders.map((order) => order.id);

  const [meshPanels, book, assumptionsRow] = await Promise.all([
    loadMeshPanels(db, scopedOrderIds),
    loadMeshPriceBook(db),
    db
      .selectFrom("pricing_assumptions")
      .selectAll()
      .where("singleton", "=", true)
      .executeTakeFirst(),
  ]);

  if (!assumptionsRow) {
    throw new Error("pricing_assumptions singleton row is missing");
  }

  // Mirrors the grouping in src/lib/pricing/order-quote.ts L755-760.
  const panelsByOrder = new Map<string, meshCalc.MeshPanel[]>();
  for (const p of meshPanels) {
    const list = panelsByOrder.get(p.order_id) ?? [];
    list.push(rowToMeshPanel(p));
    panelsByOrder.set(p.order_id, list);
  }

  return {
    orders,
    panelsByOrder,
    book,
    assumptions: assumptionsRowToCalc(assumptionsRow),
  };
}

// Pure live calculation, mirroring the mesh branch of computeStaleFlags in
// src/lib/pricing/stale-flags.ts L50-59.
function liveFor(
  order: MeshQuoteOrder,
  inputs: MeshQuoteInputs,
): ReturnType<typeof meshCalc.computeMeshQuote> {
  return meshCalc.computeMeshQuote(
    inputs.panelsByOrder.get(order.id) ?? [],
    inputs.book,
    inputs.assumptions,
    order.freight_mode,
    order.extra_install_sgd_cents,
    order.discount_bps,
  );
}

type SnapshotOrder = {
  orderId: string;
  orderRef: string;
  currentStatus: FulfilmentStatus;
  baselineCents: number;
  liveCents: number;
  stale: boolean;
};

type Snapshot = {
  takenAt: string;
  rule?: string;
  orders: SnapshotOrder[];
};

function evaluateOrder(
  order: MeshQuoteOrder,
  inputs: MeshQuoteInputs,
): SnapshotOrder {
  if (order.price_calc_at_quote_cents == null) {
    throw new Error(`Order ${order.id} has no captured baseline`);
  }

  const live = liveFor(order, inputs);
  // Mirrors the stale decision in src/lib/pricing/stale-flags.ts L69-72.
  const stale =
    !!live.pricingIssues?.length ||
    quoteStaleness(order.price_calc_at_quote_cents, live.discountedSaleSgdCents)
      .isStale;

  return {
    orderId: order.id,
    orderRef: order.order_reference?.trim() || order.display_id,
    currentStatus: order.current_status,
    baselineCents: order.price_calc_at_quote_cents,
    liveCents: live.discountedSaleSgdCents,
    stale,
  };
}

async function writeSnapshot(db: DbOrTrx, outPath: string): Promise<Snapshot> {
  const inputs = await loadMeshQuoteInputs(db);
  const snapshot: Snapshot = {
    takenAt: new Date().toISOString(),
    rule: calculatorRule(),
    orders: inputs.orders.map((order) => evaluateOrder(order, inputs)),
  };

  await writeFile(outPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
  return snapshot;
}

function printSummary(snapshot: Snapshot, outPath: string): void {
  console.table(
    snapshot.orders.map((order) => ({
      orderRef: order.orderRef,
      status: order.currentStatus,
      baseline: order.baselineCents,
      live: order.liveCents,
      stale: order.stale,
    })),
  );

  const staleCount = snapshot.orders.filter((order) => order.stale).length;
  const freshCount = snapshot.orders.length - staleCount;
  console.log(
    `${snapshot.orders.length} mesh orders with a captured baseline: ` +
      `${freshCount} not stale, ${staleCount} stale.`,
  );
  console.log(`Snapshot written to ${outPath}`);
}

type ApplyRow = {
  orderRef: string;
  status: FulfilmentStatus;
  oldBaseline: number;
  newLive: number | null;
  delta: number | null;
  action: string;
};

class DryRunRollback extends Error {
  constructor(readonly rows: ApplyRow[]) {
    super("dry run rollback");
  }
}

async function orderIsLocked(
  trx: Transaction<DB>,
  orderId: string,
): Promise<boolean> {
  const result = await sql<{ locked: boolean }>`
    select public.order_is_locked(${orderId}::uuid) as locked
  `.execute(trx);
  return result.rows[0]?.locked === true;
}

async function applySnapshot(
  db: Kysely<DB>,
  snapshotPath: string,
  execute: boolean,
): Promise<ApplyRow[]> {
  const snapshot = JSON.parse(await readFile(snapshotPath, "utf8")) as Snapshot;
  if (!Array.isArray(snapshot.orders)) {
    throw new Error(`${snapshotPath} is not a mesh rebaseline snapshot`);
  }
  if (snapshot.rule !== undefined) {
    if (snapshot.rule === DYNAMIC_DOUBLE_DRAW_SNAPSHOT_RULE) {
      throw new Error(
        `Refusing to apply ${snapshotPath}: snapshot was already taken ` +
          "with the dynamic double-draw calculator.",
      );
    }
    if (
      snapshot.rule !== LEGACY_SNAPSHOT_RULE &&
      snapshot.rule !== DOUBLE_DRAW_SNAPSHOT_RULE
    ) {
      throw new Error(
        `Refusing to apply ${snapshotPath}: snapshot rule is ` +
          `${JSON.stringify(snapshot.rule)}, expected ` +
          `${JSON.stringify(DOUBLE_DRAW_SNAPSHOT_RULE)} or ` +
          `${JSON.stringify(LEGACY_SNAPSHOT_RULE)}.`,
      );
    }
  } else {
    console.warn(
      `Warning: ${snapshotPath} has no rule stamp; accepting it as a ` +
        "pre-change snapshot.",
    );
  }

  const candidates = snapshot.orders.filter((order) => !order.stale);
  let candidateRows: ApplyRow[] = [];

  try {
    candidateRows = await db.transaction().execute(async (trx) => {
      const inputs = await loadMeshQuoteInputs(
        trx,
        candidates.map((order) => order.orderId),
      );
      const currentById = new Map(inputs.orders.map((order) => [order.id, order]));
      const rows: ApplyRow[] = [];

      for (const snap of candidates) {
        const current = currentById.get(snap.orderId);
        if (!current) {
          rows.push({
            orderRef: snap.orderRef,
            status: snap.currentStatus,
            oldBaseline: snap.baselineCents,
            newLive: null,
            delta: null,
            action: "skipped-missing-order",
          });
          continue;
        }
        if (current.price_calc_at_quote_cents !== snap.baselineCents) {
          rows.push({
            orderRef: snap.orderRef,
            status: current.current_status,
            oldBaseline: snap.baselineCents,
            newLive: null,
            delta: null,
            action: "skipped-baseline-changed",
          });
          continue;
        }

        const liveQuote = liveFor(current, inputs);
        const live = liveQuote.discountedSaleSgdCents;
        if (liveQuote.pricingIssues?.length) {
          rows.push({
            orderRef: snap.orderRef,
            status: current.current_status,
            oldBaseline: snap.baselineCents,
            newLive: live,
            delta: live - snap.baselineCents,
            action: "skipped-pricing-issues",
          });
          continue;
        }
        if (await orderIsLocked(trx, current.id)) {
          rows.push({
            orderRef: snap.orderRef,
            status: current.current_status,
            oldBaseline: snap.baselineCents,
            newLive: live,
            delta: live - snap.baselineCents,
            action: "skipped-locked",
          });
          continue;
        }
        if (live === snap.baselineCents) {
          rows.push({
            orderRef: snap.orderRef,
            status: current.current_status,
            oldBaseline: snap.baselineCents,
            newLive: live,
            delta: 0,
            action: "unchanged",
          });
          continue;
        }

        // Optimistic concurrency guard: if the agreed calculation changed since
        // this transaction read it, zero rows match and the whole apply fails.
        const updated = await trx
          .updateTable("orders")
          .set({ price_calc_at_quote_cents: live })
          .where("id", "=", current.id)
          .where("price_calc_at_quote_cents", "=", snap.baselineCents)
          .executeTakeFirst();
        if (Number(updated.numUpdatedRows ?? 0) !== 1) {
          throw new Error(
            `Order ${snap.orderRef}: baseline update matched ${updated.numUpdatedRows ?? 0} rows, expected 1`,
          );
        }

        rows.push({
          orderRef: snap.orderRef,
          status: current.current_status,
          oldBaseline: snap.baselineCents,
          newLive: live,
          delta: live - snap.baselineCents,
          action: "update",
        });
      }

      if (!execute) throw new DryRunRollback(rows);
      return rows;
    });
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
    candidateRows = error.rows;
  }

  const rowByOrderId = new Map(
    candidateRows.map((row, index) => [candidates[index]?.orderId, row] as const),
  );
  return snapshot.orders.map((snap) => {
    if (!snap.stale) {
      const row = rowByOrderId.get(snap.orderId);
      if (row) return row;
    }
    return {
      orderRef: snap.orderRef,
      status: snap.currentStatus,
      oldBaseline: snap.baselineCents,
      newLive: null,
      delta: null,
      action: "skipped-stale-in-snapshot",
    };
  });
}

function printApplySummary(rows: ApplyRow[], execute: boolean): void {
  console.table(rows);
  const updates = rows.filter((row) => row.action === "update").length;
  const unchanged = rows.filter((row) => row.action === "unchanged").length;
  const skipped = rows.length - updates - unchanged;
  console.log(
    `${updates} updates, ${unchanged} unchanged, ${skipped} skipped. ` +
      (execute
        ? "Executed in one committed transaction."
        : "DRY RUN: all updates were rolled back; pass --execute to commit."),
  );
}

async function main() {
  const cli = parseArgs(process.argv.slice(2));
  console.log(
    cli.mode === "snapshot"
      ? `Pricing rule: ${calculatorRule()}`
      : APPLY_PRICING_RULE_MESSAGE,
  );
  const db = createDb();

  try {
    if (cli.mode === "snapshot") {
      const snapshot = await writeSnapshot(db, cli.outPath);
      printSummary(snapshot, cli.outPath);
    } else {
      const rows = await applySnapshot(db, cli.snapshotPath, cli.execute);
      printApplySummary(rows, cli.execute);
    }
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
