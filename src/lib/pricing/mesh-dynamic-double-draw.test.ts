import { describe, expect, it } from "vitest";

import { resolveMeshSystem } from "@/lib/orders/mesh-system";
import {
  calculatorDefaults,
  newCalculatorWindow,
  type CalculatorWindow,
} from "@/lib/validation/pricing-calculator";
import { finaliseQuote, type QuoteTotals } from "./calculator";
import type { CurtainRates } from "./curtain-package-rules";
import {
  computeMeshQuote,
  meshDoubleDrawSurcharge,
  minimumKey,
  panelQuote,
  scaleByArea,
  type MeshCalcAssumptions,
  type MeshPanel,
  type MeshPriceBook,
} from "./mesh-calculator";
import { quickQuote, type QuickQuoteData } from "./quick-quote";
import { quoteStaleness } from "./quote-staleness";

const HOME = "cat-homeguard";
const MAX = "cat-maxguard";
const MAX_2IN1 = "cat-maxguard-2in1";
const AIR = "cat-airguard";
const WHITE = "col-white";

const ASSUMPTIONS: MeshCalcAssumptions = {
  fxSgdToRmb: 52500,
  gstBps: 900,
  otherCostBps: 1000,
  groupbuyDiscountBps: 1500,
  bundleDiscountBps: 2000,
  styleMultiplier: 20000,
  handymanSingleSgdCents: 6000,
  handymanDoubleSgdCents: 10000,
  handymanBlindsSgdCents: 8000,
  handymanMeshSgdCents: 6000,
  seaFreightRmbCentsPerM3: 40000,
  airFreightRateBps: 6000,
  airFreightFloorRmbCents: 50000,
  airFreightCapRmbCents: 200000,
  meshAirFreightCapRmbCents: 400000,
  trackCostRmbCentsPerM: 2500,
};

const rulesFor = (
  name: string,
  dynamicEnabled: boolean,
  overLimitAction: "block" | "warn" = "block",
): MeshPriceBook["rules"][string] => ({
  name,
  doubleDrawDynamicEnabled: dynamicEnabled,
  doubleDrawMinSurchargeBps: 1000,
  doubleDrawMarginStepBps: 100,
  singleDrawMaxCm: 300,
  doubleDrawMaxCm: 600,
  overLimitAction,
  allowsSlidingDoor: true,
  allowsLShape: true,
});

function meshMinimums(): Record<string, number> {
  const minimums: Record<string, number> = {};
  for (const category of [HOME, AIR, MAX_2IN1]) {
    for (const system of ["System 55", "System 68", "System 80"]) {
      minimums[minimumKey(category, system)] = 10_000;
    }
  }
  for (const category of [MAX]) {
    minimums[minimumKey(category, "System 55")] = 20_000;
    minimums[minimumKey(category, "System 68")] = 25_000;
    minimums[minimumKey(category, "System 80")] = 30_000;
  }
  return minimums;
}

function liveBook(overrides: Partial<MeshPriceBook> = {}): MeshPriceBook {
  return {
    rules: {
      [HOME]: rulesFor("HomeGuard", true),
      [MAX]: rulesFor("MaxGuard", true, "warn"),
      [MAX_2IN1]: rulesFor("MaxGuard 2-in-1 MeshBlind", false),
      [AIR]: { ...rulesFor("AirGuard", false), singleDrawMaxCm: 150, doubleDrawMaxCm: 300 },
    },
    rates: {
      [HOME]: {
        costRmbCentsPerSqm: 23800,
        saleSgdCentsPerSqm: 24000,
        minimumOrderSgdCents: 60000,
      },
      [MAX]: {
        costRmbCentsPerSqm: 37800,
        saleSgdCentsPerSqm: 30000,
        minimumOrderSgdCents: 65000,
      },
      [MAX_2IN1]: {
        costRmbCentsPerSqm: 37800,
        saleSgdCentsPerSqm: 30000,
        minimumOrderSgdCents: 65000,
      },
      [AIR]: {
        costRmbCentsPerSqm: 17800,
        saleSgdCentsPerSqm: 20000,
        minimumOrderSgdCents: 55000,
      },
    },
    colours: {
      [WHITE]: { costRmbCents: 0, saleSgdCents: 0 },
    },
    costBasis: {
      fxSgdToRmb: ASSUMPTIONS.fxSgdToRmb,
      gstBps: ASSUMPTIONS.gstBps,
      otherCostBps: ASSUMPTIONS.otherCostBps,
      handymanMeshSgdCents: ASSUMPTIONS.handymanMeshSgdCents,
    },
    bands: [
      { maxWidthCm: 150, singleSystem: "System 55", doubleSystem: "System 55" },
      { maxWidthCm: 250, singleSystem: "System 68", doubleSystem: "System 55" },
      { maxWidthCm: 300, singleSystem: "System 80", doubleSystem: "System 55" },
      { maxWidthCm: 380, singleSystem: "System 80", doubleSystem: "System 68" },
      { maxWidthCm: 500, singleSystem: null, doubleSystem: "System 68" },
      { maxWidthCm: 760, singleSystem: null, doubleSystem: "System 80" },
    ],
    doubleSurcharges: {
      "system 55": { costRmbCents: null },
      "system 68": { costRmbCents: null },
      "system 80": { costRmbCents: null },
    },
    ...overrides,
    minimumAreas: { ...meshMinimums(), ...(overrides.minimumAreas ?? {}) },
  };
}

function panel(
  categoryId: string,
  widthCm: number,
  heightCm: number,
  draw: MeshPanel["draw"] = "Double",
  overrides: Partial<MeshPanel> = {},
): MeshPanel {
  return { categoryId, colourId: WHITE, widthCm, heightCm, draw, ...overrides };
}

function baseSale(categoryId: string, widthCm: number, heightCm: number): number {
  const rate = liveBook().rates[categoryId].saleSgdCentsPerSqm;
  if (rate == null) return 0;
  return scaleByArea(widthCm * heightCm, rate);
}

describe("dynamic double-draw surcharge acceptance table", () => {
  it.each([
    [HOME, "HomeGuard", 80, 90, 19200, 10000],
    [HOME, "HomeGuard", 120, 120, 36000, 9000],
    [HOME, "HomeGuard", 300, 240, 172800, 18000],
    [HOME, "HomeGuard", 450, 240, 259200, 26000],
    [MAX, "MaxGuard", 100, 100, 30000, 23000],
    [MAX, "MaxGuard", 140, 120, 51000, 40000],
    [MAX, "MaxGuard", 200, 150, 90000, 28000],
    [MAX, "MaxGuard", 300, 240, 216000, 22000],
    [MAX, "MaxGuard", 400, 70, 84000, 49000],
    [MAX, "MaxGuard", 150, 130, 60000, 48000],
    [MAX, "MaxGuard", 151, 130, 60000, 31000],
  ] as const)("%s %s×%s prices the authoritative surcharge", (categoryId, _name, width, height, expectedBase, expectedSurcharge) => {
    const book = liveBook();
    const p = panel(categoryId, width, height);
    const surcharge = meshDoubleDrawSurcharge(p, book);

    expect(baseSale(categoryId, width, height)).toBe(expectedBase);
    expect(surcharge.surchargeCents).toBe(expectedSurcharge);
    expect(panelQuote(p, book).saleSgdCents).toBe(expectedBase + expectedSurcharge);
  });

  it("keeps singles and disabled categories at zero", () => {
    const book = liveBook();
    expect(meshDoubleDrawSurcharge(panel(HOME, 300, 240, "Single Left"), book).surchargeCents).toBe(0);
    expect(meshDoubleDrawSurcharge(panel(AIR, 300, 240), book).surchargeCents).toBe(0);
    expect(meshDoubleDrawSurcharge(panel(MAX_2IN1, 300, 240), book).surchargeCents).toBe(0);
  });

  it("turning HomeGuard off makes its doubles zero", () => {
    const book = liveBook();
    book.rules[HOME] = { ...book.rules[HOME], doubleDrawDynamicEnabled: false };
    expect(meshDoubleDrawSurcharge(panel(HOME, 300, 240), book).surchargeCents).toBe(0);
    expect(panelQuote(panel(HOME, 300, 240), book).saleSgdCents).toBe(172800);
  });

  it("raising HomeGuard's minimum to 20% makes 300×240 surcharge S$345.60 rounded up to S$350", () => {
    const book = liveBook();
    book.rules[HOME] = { ...book.rules[HOME], doubleDrawMinSurchargeBps: 2000 };
    expect(meshDoubleDrawSurcharge(panel(HOME, 300, 240), book).surchargeCents).toBe(35000);
  });

  it("is invariant under the no-installation tick and manufacturing dimensions", () => {
    const book = liveBook();
    const standard = meshDoubleDrawSurcharge(panel(MAX, 140, 120), book);
    const noInstall = meshDoubleDrawSurcharge(
      panel(MAX, 140, 120, "Double", { noInstallation: true }),
      book,
    );
    const manufactured = meshDoubleDrawSurcharge(
      panel(MAX, 140, 120, "Double", { costWidthCm: 132, costHeightCm: 112 }),
      book,
    );

    expect(noInstall).toEqual(standard);
    expect(manufactured).toEqual(standard);
    expect(
      panelQuote(panel(MAX, 140, 120, "Double", { costWidthCm: 132, costHeightCm: 112 }), book).saleSgdCents,
    ).toBe(panelQuote(panel(MAX, 140, 120), book).saleSgdCents);
  });

  it("uses minimum-only pricing when the enabled category has no cost rate", () => {
    const book = liveBook();
    book.rates[MAX] = { ...book.rates[MAX], costRmbCentsPerSqm: null };
    expect(meshDoubleDrawSurcharge(panel(MAX, 100, 100), book).surchargeCents).toBe(3000);
  });

  it("is zero for an unpriced category and for a zero sale base", () => {
    const unpriced = liveBook();
    unpriced.rates[MAX] = { ...unpriced.rates[MAX], saleSgdCentsPerSqm: null };
    expect(meshDoubleDrawSurcharge(panel(MAX, 100, 100), unpriced).surchargeCents).toBe(0);

    const zero = liveBook();
    zero.rates[MAX] = { ...zero.rates[MAX], saleSgdCentsPerSqm: 0 };
    expect(meshDoubleDrawSurcharge(panel(MAX, 100, 100), zero).surchargeCents).toBe(0);
  });

  it("uses minimum-only pricing when MaxGuard is vendor-decides beyond the bands", () => {
    // 800 × 70 bills 5.6 m² at S$300/m²: base S$1,680, minimum 10% S$168,
    // rounded up to the S$10 step. No system exists to price protection from.
    expect(meshDoubleDrawSurcharge(panel(MAX, 800, 70), liveBook()).surchargeCents).toBe(17000);
  });

  it("returns no surcharge without throwing when the width is not finite", () => {
    const run = () => meshDoubleDrawSurcharge(panel(HOME, Infinity, 100), liveBook());
    expect(run).not.toThrow();
    expect(run()).toEqual({ surchargeCents: 0, effectiveBps: 0 });
  });

  it("uses minimum-only pricing without throwing when a zero FX rate makes protection costs non-finite", () => {
    const book = liveBook();
    book.costBasis = { ...book.costBasis, fxSgdToRmb: 0 };
    const run = () => meshDoubleDrawSurcharge(panel(MAX, 100, 100), book);
    expect(run).not.toThrow();
    expect(run().surchargeCents).toBe(3000);
  });

  it("returns the amount and effective percentage used by every badge", () => {
    const book = liveBook();
    const p = panel(HOME, 80, 90);
    const surcharge = meshDoubleDrawSurcharge(p, book);
    expect(surcharge.surchargeCents).toBe(10000);
    expect(surcharge.effectiveBps).toBeCloseTo((10000 / 19200) * 10000, 6);
    expect((surcharge.effectiveBps / 100).toFixed(1)).toBe("52.1");

    const disabled = liveBook();
    disabled.rules[HOME] = { ...disabled.rules[HOME], doubleDrawDynamicEnabled: false };
    expect(panelQuote(p, book).saleSgdCents - panelQuote(p, disabled).saleSgdCents).toBe(
      surcharge.surchargeCents,
    );
  });

  it("excludes colour from the surcharge base and adds colour after it", () => {
    const book = liveBook({
      colours: { [WHITE]: { costRmbCents: 500, saleSgdCents: 1200 } },
    });
    const p = panel(HOME, 80, 90);
    expect(meshDoubleDrawSurcharge(p, book).surchargeCents).toBe(10000);
    expect(panelQuote(p, book).saleSgdCents).toBe(19200 + 10000 + 1200);
  });
});

function landedCostSgdCents(rmbCents: number): number {
  const other = Math.round((rmbCents * ASSUMPTIONS.otherCostBps) / 10000);
  const gst = Math.round((rmbCents * ASSUMPTIONS.gstBps) / 10000);
  return Math.round(((rmbCents + other + gst) * 10000) / ASSUMPTIONS.fxSgdToRmb);
}

function singleReferenceSystem(widthCm: number, book: MeshPriceBook): string | null {
  const resolved = resolveMeshSystem({ widthCm, draw: "Single Left" }, book.bands);
  if (resolved.status === "resolved") return resolved.system;
  const widest = book.bands
    .filter((band) => band.singleSystem != null)
    .reduce((largest, band) => Math.max(largest, band.maxWidthCm), 0);
  const band = book.bands.find((candidate) => candidate.maxWidthCm === widest && candidate.singleSystem != null);
  return band && widthCm > widest ? band.singleSystem : null;
}

function referenceCosts(categoryId: string, widthCm: number, heightCm: number, book: MeshPriceBook) {
  const measuredCm2 = widthCm * heightCm;
  const costRate = book.rates[categoryId].costRmbCentsPerSqm;
  if (costRate == null) throw new Error("reference cost test requires a cost rate");
  const doubleSystem = resolveMeshSystem({ widthCm, draw: "Double" }, book.bands);
  if (doubleSystem.status !== "resolved") throw new Error("reference cost test requires a resolved double");
  const singleSystem = singleReferenceSystem(widthCm, book);
  const singleMinimum = singleSystem ? book.minimumAreas[minimumKey(categoryId, singleSystem)] ?? 0 : 0;
  const doubleMinimum = book.minimumAreas[minimumKey(categoryId, doubleSystem.system)] ?? 0;
  const hardware = book.doubleSurcharges[doubleSystem.system.trim().toLowerCase()]?.costRmbCents ?? 0;
  const install = book.costBasis.handymanMeshSgdCents;
  return {
    single: landedCostSgdCents(scaleByArea(Math.max(measuredCm2, singleMinimum), costRate)) + install,
    double:
      landedCostSgdCents(scaleByArea(Math.max(measuredCm2, 2 * doubleMinimum), costRate) + hardware) + install,
  };
}

describe("dynamic double-draw margin property", () => {
  it("holds over the live band-edge grid for both enabled categories", () => {
    const book = liveBook();
    const widths = [80, 100, 140, 150, 151, 200, 250, 251, 300, 301, 380, 381, 400, 500, 501, 600, 760];
    const heights = [70, 90, 100, 120, 130, 150, 240];

    for (const categoryId of [HOME, MAX]) {
      for (const width of widths) {
        for (const height of heights) {
          const p = panel(categoryId, width, height);
          const surcharge = meshDoubleDrawSurcharge(p, book).surchargeCents;
          const base = baseSale(categoryId, width, height);
          const costs = referenceCosts(categoryId, width, height, book);

          // 1 − Cd/(B+S) must be at least (1 − Cs/B) + step/10000.
          // Rearranged and cross-multiplied so the check is exact integer arithmetic.
          const b = BigInt(base);
          const s = BigInt(surcharge);
          const cs = BigInt(costs.single);
          const cd = BigInt(costs.double);
          const step = BigInt(book.rules[categoryId].doubleDrawMarginStepBps);
          const left = BigInt(10000) * (cs * (b + s) - cd * b);
          const right = step * b * (b + s);
          if (left < right) {
            throw new Error(
              `${book.rules[categoryId].name} ${width}×${height}: margin step not protected ` +
                `(B=${base}, S=${surcharge}, Cs=${costs.single}, Cd=${costs.double})`,
            );
          }
        }
      }
    }
  });
});

function freightTotals(curtainRmbCents: number, meshRmbCents = 0): QuoteTotals {
  return {
    cogsRmbCents: curtainRmbCents + meshRmbCents,
    cogsRooms: [],
    cogsExtras: [],
    freightBaseRmbCents: curtainRmbCents + meshRmbCents,
    meshFreightBaseRmbCents: meshRmbCents,
    saleSgdCents: 100000,
    installSgdCents: 0,
  };
}

function airFreight(curtainRmbCents: number, meshRmbCents = 0): number {
  return finaliseQuote(freightTotals(curtainRmbCents, meshRmbCents), ASSUMPTIONS, "air").freightRmbCents;
}

function mixedWorksheetFreight(curtainWidth: string): number {
  const book = liveBook();
  // Exactly RMB 1,000 of mesh COGS for the 1 m² panel below.
  book.rates[HOME] = { ...book.rates[HOME], costRmbCentsPerSqm: 100000 };
  const curtain: CalculatorWindow = {
    ...newCalculatorWindow("curtain-row", "day"),
    active: true,
    width: curtainWidth,
    dayId: "day",
  };
  const mesh: CalculatorWindow = {
    ...newCalculatorWindow("mesh-row", "mesh"),
    active: true,
    width: "100",
    height: "100",
    meshCategoryId: HOME,
    meshColourId: WHITE,
    meshDraw: "Single Left",
  };
  const data: QuickQuoteData = {
    options: [{
      id: "day",
      name: "Freight test day",
      category: "Day",
      productLine: "curtain",
      // RMB 1,000/m before the 2× style multiplier.
      costRmbCents: 100000,
      saleSgdCents: 6000,
    }],
    config: {
      assumptions: ASSUMPTIONS,
      curtainRates: {} as CurtainRates,
      minMarginBps: 3500,
      minMarginCarousellBps: 3000,
      addonCatalogue: [],
    },
    packages: [],
    combos: [],
    mesh: {
      assumptions: ASSUMPTIONS,
      minMarginBps: 3500,
      minMarginCarousellBps: 3000,
      categories: [{ id: HOME, name: "HomeGuard", selectable: true }],
      colours: [{ id: WHITE, name: "White", selectable: true }],
      book,
    },
  };
  const values = {
    ...calculatorDefaults,
    rooms: [{ id: "living", label: "Living Room", windows: [curtain, mesh] }],
  };
  return quickQuote(values, data).quote.freightRmbCents;
}

describe("separate mesh air-freight cap", () => {
  it("uses the RMB 4,000 mesh cap rather than the curtain cap on a pure mesh order", () => {
    expect(airFreight(0, 500000)).toBe(300000); // RMB 5,000 COGS → uncapped RMB 3,000
    expect(airFreight(0, 800000)).toBe(400000); // RMB 8,000 COGS → capped at RMB 4,000
  });

  it("propagates the full mesh COGS as the mesh freight leg through computeMeshQuote", () => {
    const quoteForCostRate = (costRmbCentsPerSqm: number) => {
      const book = liveBook();
      book.rates[HOME] = { ...book.rates[HOME], costRmbCentsPerSqm };
      return computeMeshQuote(
        [panel(HOME, 100, 100, "Single Left")],
        book,
        ASSUMPTIONS,
        "air",
      );
    };

    // Exactly 1 m² at RMB 5,000/m² and RMB 8,000/m² respectively.
    expect(quoteForCostRate(500000).cogsRmbCents).toBe(500000);
    expect(quoteForCostRate(500000).freightRmbCents).toBe(300000);
    expect(quoteForCostRate(800000).cogsRmbCents).toBe(800000);
    expect(quoteForCostRate(800000).freightRmbCents).toBe(400000);
  });

  it("keeps a pure curtain order on the RMB 2,000 curtain cap", () => {
    expect(airFreight(800000)).toBe(200000);
  });

  it("matches the old combined formula exactly when both mixed legs are under their caps", () => {
    const actual = airFreight(100000, 100000);
    const oldCombined = Math.max(
      Math.round(((100000 + 100000) * ASSUMPTIONS.airFreightRateBps) / 10000),
      ASSUMPTIONS.airFreightFloorRmbCents,
    );
    expect(actual).toBe(oldCombined);
    expect(actual).toBe(120000);

    // Worksheet integration: RMB 2,000 curtain COGS + RMB 1,000 mesh COGS.
    expect(mixedWorksheetFreight("100")).toBe(180000);
  });

  it("caps only the curtain leg when a mixed order exceeds it", () => {
    // Curtain leg: 60% of RMB 5,000 = RMB 3,000 → capped at RMB 2,000.
    // Mesh leg: 60% of RMB 1,000 = RMB 600, under its own cap.
    expect(airFreight(500000, 100000)).toBe(260000);

    // Worksheet integration: RMB 6,000 curtain COGS + RMB 1,000 mesh COGS.
    expect(mixedWorksheetFreight("300")).toBe(260000);
  });

  it("does not make freight-only drift stale: staleness compares sale only", () => {
    const sale = 250000;
    expect(quoteStaleness(sale, sale).isStale).toBe(false);
    expect(airFreight(500000)).toBe(200000);
    expect(airFreight(0, 500000)).toBe(300000);
  });
});
