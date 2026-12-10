import { describe, expect, it } from "vitest";
import {
  computeMeshQuote,
  minimumKey,
  panelQuote,
  type MeshPanel,
  type MeshPriceBook,
} from "./mesh-calculator";

const HOME = "cat-homeguard";
const MAX = "cat-maxguard";
const AIR = "cat-airguard";
const WHITE = "col-white";

const ASSUMPTIONS = {
  fxSgdToRmb: 53000,
  gstBps: 900,
  otherCostBps: 1000,
  groupbuyDiscountBps: 1500,
  styleMultiplier: 20000,
  handymanSingleSgdCents: 6000,
  handymanDoubleSgdCents: 10000,
  handymanBlindsSgdCents: 8000,
  handymanMeshSgdCents: 6000,
  seaFreightRmbCentsPerM3: 40000,
  airFreightRateBps: 6000,
  airFreightFloorRmbCents: 50000,
  airFreightCapRmbCents: 140000,
  trackCostRmbCentsPerM: 2500,
};

function meshMinimums(): Record<string, number> {
  const minimums: Record<string, number> = {};
  for (const category of [HOME, AIR]) {
    for (const system of ["System 55", "System 68", "System 80"]) {
      minimums[minimumKey(category, system)] = 10_000;
    }
  }
  minimums[minimumKey(MAX, "System 55")] = 20_000;
  minimums[minimumKey(MAX, "System 68")] = 25_000;
  minimums[minimumKey(MAX, "System 80")] = 30_000;
  return minimums;
}

const rulesFor = (
  name: string,
  doubleDrawSurchargeBps: number,
): MeshPriceBook["rules"][string] => ({
  name,
  doubleDrawSurchargeBps,
  singleDrawMaxCm: null,
  doubleDrawMaxCm: null,
  overLimitAction: "block",
  allowsSlidingDoor: true,
  allowsLShape: true,
});

function liveBook(overrides: Partial<MeshPriceBook> = {}): MeshPriceBook {
  return {
    rules: {
      [HOME]: rulesFor("HomeGuard", 6000),
      [MAX]: rulesFor("MaxGuard", 6000),
      [AIR]: rulesFor("AirGuard", 0),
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
      [AIR]: {
        costRmbCentsPerSqm: 17800,
        saleSgdCentsPerSqm: 20000,
        minimumOrderSgdCents: 55000,
      },
    },
    colours: {
      [WHITE]: { costRmbCents: 0, saleSgdCents: 0 },
    },
    bands: [
      { maxWidthCm: 150, singleSystem: "System 55", doubleSystem: "System 55" },
      { maxWidthCm: 250, singleSystem: "System 68", doubleSystem: "System 55" },
      { maxWidthCm: 300, singleSystem: "System 80", doubleSystem: "System 55" },
      { maxWidthCm: 400, singleSystem: "System 80", doubleSystem: "System 68" },
      { maxWidthCm: 500, singleSystem: "System 80", doubleSystem: "System 80" },
      { maxWidthCm: 760, singleSystem: "System 80", doubleSystem: null },
    ],
    doubleSurcharges: {},
    ...overrides,
    minimumAreas: { ...meshMinimums(), ...(overrides.minimumAreas ?? {}) },
  };
}

function livePanel(
  categoryId: string,
  widthCm: number,
  heightCm: number,
  draw: MeshPanel["draw"] = "Double",
): MeshPanel {
  return { categoryId, colourId: WHITE, widthCm, heightCm, draw };
}

describe("mesh double-draw uplift acceptance scenarios", () => {
  it("A1: HomeGuard 300×100 single is measured-area sale and unfloored vendor cost", () => {
    expect(panelQuote(livePanel(HOME, 300, 100, "Single Left"), liveBook())).toEqual({
      saleSgdCents: 72000,
      costRmbCents: 71400,
    });
  });

  it("A2: HomeGuard 300×100 double gets the 60% uplift", () => {
    expect(panelQuote(livePanel(HOME, 300, 100), liveBook())).toEqual({
      saleSgdCents: 115200,
      costRmbCents: 71400,
    });
  });

  it("A3: MaxGuard 300×100 double keeps vendor cost at the System 55 floor", () => {
    expect(panelQuote(livePanel(MAX, 300, 100), liveBook())).toEqual({
      saleSgdCents: 144000,
      costRmbCents: 151200,
    });
  });

  it("A4: MaxGuard 140×120 double rounds customer area while vendor cost stays floored", () => {
    expect(panelQuote(livePanel(MAX, 140, 120), liveBook())).toEqual({
      saleSgdCents: 81600,
      costRmbCents: 151200,
    });
  });

  it("A5: AirGuard is unflagged, so a double gets no uplift", () => {
    expect(panelQuote(livePanel(AIR, 300, 100), liveBook())).toEqual({
      saleSgdCents: 60000,
      costRmbCents: 53400,
    });
  });

  it("A6: HomeGuard 180×120 double rounds 2.16 m² up to 2.2 m² before uplift", () => {
    expect(panelQuote(livePanel(HOME, 180, 120), liveBook())).toEqual({
      saleSgdCents: 84480,
      costRmbCents: 52360,
    });
  });

  it("A7: zero category surcharge makes a double price exactly like the area-only single charge", () => {
    const book = liveBook();
    book.rules[HOME] = { ...book.rules[HOME], doubleDrawSurchargeBps: 0 };
    expect(panelQuote(livePanel(HOME, 300, 100), book).saleSgdCents).toBe(72000);
    expect(panelQuote(livePanel(HOME, 300, 100), book).saleSgdCents).toBe(
      panelQuote(livePanel(HOME, 300, 100, "Single Left"), book).saleSgdCents,
    );
  });

  it("A8: a stale flat sale surcharge is ignored while the vendor hardware cost is kept", () => {
    const legacySurcharge = { costRmbCents: 1200, saleSgdCents: 9900 };
    const book = liveBook({
      doubleSurcharges: { "system 55": legacySurcharge },
    });
    expect(panelQuote(livePanel(HOME, 300, 100), book)).toEqual({
      saleSgdCents: 115200,
      costRmbCents: 72600,
    });
  });

  it("A9: colour sale surcharge is added flat after the uplift, never uplifted", () => {
    const book = liveBook({
      colours: {
        [WHITE]: { costRmbCents: 800, saleSgdCents: 1000 },
      },
    });
    expect(panelQuote(livePanel(HOME, 300, 100), book)).toEqual({
      saleSgdCents: 116200,
      costRmbCents: 72200,
    });
  });

  it("A10: manufacturing dimensions change vendor cost only, never customer price", () => {
    expect(
      panelQuote(
        { ...livePanel(HOME, 300, 100), costWidthCm: 295, costHeightCm: 95 },
        liveBook(),
      ),
    ).toEqual({
      saleSgdCents: 115200,
      costRmbCents: 69020,
    });
  });

  it("A15: HomeGuard 80×90 single sale is measured 0.8 m² while cost uses the 1.0 m² vendor floor", () => {
    expect(panelQuote(livePanel(HOME, 80, 90, "Single Left"), liveBook())).toEqual({
      saleSgdCents: 19200,
      costRmbCents: 23800,
    });
  });

  it("single draws are never uplifted, even when the category flag is on", () => {
    expect(
      panelQuote(livePanel(HOME, 300, 100, "Single Right"), liveBook()).saleSgdCents,
    ).toBe(72000);
  });

  it("computeMeshQuote carries A2 through with install added separately", () => {
    const quote = computeMeshQuote(
      [livePanel(HOME, 300, 100)],
      liveBook(),
      ASSUMPTIONS,
      "sea",
    );
    expect(quote.saleSgdCents).toBe(115200);
    expect(quote.discountedSaleSgdCents).toBe(115200);
    expect(quote.automaticInstallSgdCents).toBe(6000);
  });
});
