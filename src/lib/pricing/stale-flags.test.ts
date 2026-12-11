import { describe, expect, it } from "vitest";

import type { CalcWindow } from "./calculator";
import {
  type MeshCalcAssumptions,
  type MeshPanel,
  type MeshPriceBook,
} from "./mesh-calculator";
import { computeStaleFlags, type StaleOrderRow } from "./stale-flags";

const ASSUMPTIONS: MeshCalcAssumptions = {
  fxSgdToRmb: 53000,
  gstBps: 900,
  otherCostBps: 1000,
  groupbuyDiscountBps: 1500,
  bundleDiscountBps: 2000,
  styleMultiplier: 20000,
  handymanSingleSgdCents: 6000,
  handymanDoubleSgdCents: 10000,
  handymanBlindsSgdCents: 8000,
  handymanMeshSgdCents: 4500,
  seaFreightRmbCentsPerM3: 40000,
  airFreightRateBps: 6000,
  airFreightFloorRmbCents: 50000,
  airFreightCapRmbCents: 140000,
  meshAirFreightCapRmbCents: 400000,
  trackCostRmbCentsPerM: 2500,
};

const CAT = "cat-airguard";

const MESH_BOOK: MeshPriceBook = {
  rules: {
    [CAT]: {
      name: "AirGuard",
      doubleDrawDynamicEnabled: false,
      doubleDrawMinSurchargeBps: 1000,
      doubleDrawMarginStepBps: 100,
      singleDrawMaxCm: null,
      doubleDrawMaxCm: null,
      overLimitAction: "block",
      allowsSlidingDoor: true,
      allowsLShape: true,
    },
  },
  rates: {
    [CAT]: { costRmbCentsPerSqm: 4000, saleSgdCentsPerSqm: 8000 },
  },
  colours: {},
  costBasis: {
    fxSgdToRmb: 53000,
    gstBps: 900,
    otherCostBps: 1000,
    handymanMeshSgdCents: 4500,
  },
  bands: [
    { maxWidthCm: 760, singleSystem: "System 68", doubleSystem: "System 55" },
  ],
  doubleSurcharges: {},
  minimumAreas: {},
};

const MESH_PANEL: MeshPanel = {
  categoryId: CAT,
  colourId: null,
  widthCm: 100,
  heightCm: 150,
  draw: "Single Left",
};

const CURTAIN_WINDOW: CalcWindow = {
  widthCm: 280,
  dayPrice: { costRmbCents: 5100, saleSgdCents: 9000 },
  nightPrice: null,
  addons: [],
};

const order = (over: Partial<StaleOrderRow> = {}): StaleOrderRow => ({
  id: "order-1",
  product_line: "curtain",
  freight_mode: "air",
  extra_install_sgd_cents: 0,
  discount_bps: 0,
  price_calc_at_quote_cents: null,
  ...over,
});

const run = (
  orders: StaleOrderRow[],
  windowsByOrder = new Map<string, CalcWindow[]>(),
  panelsByOrder = new Map<string, MeshPanel[]>(),
) =>
  computeStaleFlags({
    orders,
    windowsByOrder,
    panelsByOrder,
    meshBook: MESH_BOOK,
    assumptions: ASSUMPTIONS,
  });

describe("computeStaleFlags — mesh routing", () => {
  it("does NOT flag a quoted mesh order whose baseline still matches", () => {
    // The regression this test exists for: routing a mesh order through the
    // curtain engine finds zero `windows` rows, quotes $0, compares that to a
    // non-null baseline, and flags a re-quote banner that can never clear.
    const panels = new Map([["order-1", [MESH_PANEL]]]);
    // One 100 × 150 cm panel: 1.5 m² × S$80.00/m², no discount.
    const baseline = 12000;

    const flags = run(
      [
        order({
          product_line: "mesh",
          price_calc_at_quote_cents: baseline,
        }),
      ],
      new Map(),
      panels,
    );

    expect(flags.get("order-1")).toBe(false);
  });

  it("still flags a mesh order when the calculation has genuinely drifted", () => {
    const panels = new Map([["order-1", [MESH_PANEL]]]);
    const flags = run(
      [order({ product_line: "mesh", price_calc_at_quote_cents: 13000 })],
      new Map(),
      panels,
    );
    expect(flags.get("order-1")).toBe(true);
  });

  it("applies the order discount before comparing to the baseline", () => {
    const panels = new Map([["order-1", [MESH_PANEL]]]);
    const flags = run(
      [
        order({
          product_line: "mesh",
          discount_bps: 1500,
          price_calc_at_quote_cents: 10200, // 12000 − 15%
        }),
      ],
      new Map(),
      panels,
    );
    expect(flags.get("order-1")).toBe(false);
  });

  it("never flags an order with no baseline captured, either product line", () => {
    const flags = run([
      order({ id: "c", price_calc_at_quote_cents: null }),
      order({ id: "m", product_line: "mesh", price_calc_at_quote_cents: null }),
    ]);
    expect(flags.get("c")).toBe(false);
    expect(flags.get("m")).toBe(false);
  });
});

describe("computeStaleFlags — curtain routing", () => {
  it("does not flag a curtain order whose baseline matches", () => {
    const windows = new Map([["order-1", [CURTAIN_WINDOW]]]);
    // 2.8 m × S$90/m = S$252.00, raised to the S$500 order minimum.
    const flags = run(
      [order({ price_calc_at_quote_cents: 50_000 })],
      windows,
      new Map(),
    );
    expect(flags.get("order-1")).toBe(false);
  });

  it("flags a curtain order whose baseline has drifted", () => {
    const windows = new Map([["order-1", [CURTAIN_WINDOW]]]);
    const flags = run(
      [order({ price_calc_at_quote_cents: 24000 })],
      windows,
      new Map(),
    );
    expect(flags.get("order-1")).toBe(true);
  });

  it("routes a mixed batch to the right engine per order", () => {
    const windows = new Map([["c", [CURTAIN_WINDOW]]]);
    const panels = new Map([["m", [MESH_PANEL]]]);
    const flags = run(
      [
        order({ id: "c", price_calc_at_quote_cents: 50_000 }),
        order({
          id: "m",
          product_line: "mesh",
          price_calc_at_quote_cents: 12000,
        }),
      ],
      windows,
      panels,
    );
    expect(flags.get("c")).toBe(false);
    expect(flags.get("m")).toBe(false);
  });
});
