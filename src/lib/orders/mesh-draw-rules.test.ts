import { describe, expect, it } from "vitest";

import {
  checkMeshPanelRules,
  meshPanelMatchesRuleSnapshot,
  type MeshDrawRuleCheckOptions,
  type MeshDrawRulePanel,
  type MeshDrawRulesByCategory,
  type MeshPanelRuleSnapshot,
} from "./mesh-draw-rules";
import {
  doubleDrawSurcharge,
  meshDoubleDrawSurcharge,
  minimumKey,
  panelBillableArea,
  panelQuote,
  type MeshPanel,
  type MeshPriceBook,
} from "@/lib/pricing/mesh-calculator";

const AIR = "cat-airguard";
const HOME = "cat-homeguard";
const MAX = "cat-maxguard";
const WHITE = "col-white";

const RULES: MeshDrawRulesByCategory = {
  [AIR]: {
    name: "AirGuard",
    doubleDrawDynamicEnabled: false,
    doubleDrawMinSurchargeBps: 1000,
    doubleDrawMarginStepBps: 100,
    singleDrawMaxCm: 150,
    doubleDrawMaxCm: 300,
    overLimitAction: "block",
    allowsSlidingDoor: false,
    allowsLShape: false,
  },
  [HOME]: {
    name: "HomeGuard",
    doubleDrawDynamicEnabled: true,
    doubleDrawMinSurchargeBps: 1000,
    doubleDrawMarginStepBps: 100,
    singleDrawMaxCm: 300,
    doubleDrawMaxCm: 600,
    overLimitAction: "block",
    allowsSlidingDoor: true,
    allowsLShape: true,
  },
  [MAX]: {
    name: "MaxGuard",
    doubleDrawDynamicEnabled: true,
    doubleDrawMinSurchargeBps: 1000,
    doubleDrawMarginStepBps: 100,
    singleDrawMaxCm: 300,
    doubleDrawMaxCm: 600,
    overLimitAction: "warn",
    allowsSlidingDoor: true,
    allowsLShape: true,
  },
};

function panel(over: Partial<MeshDrawRulePanel> = {}): MeshDrawRulePanel {
  return {
    categoryId: AIR,
    widthCm: 100,
    draw: "Single Left",
    openingType: "window",
    isLShape: false,
    exempt: false,
    ...over,
  };
}

function onlyIssue(p: MeshDrawRulePanel) {
  const issues = checkMeshPanelRules(p, RULES);
  expect(issues).toHaveLength(1);
  return issues[0];
}

function onlyIssueWithOptions(
  p: MeshDrawRulePanel,
  options: MeshDrawRuleCheckOptions,
) {
  const issues = checkMeshPanelRules(p, RULES, options);
  expect(issues).toHaveLength(1);
  return issues[0];
}

describe("checkMeshPanelRules — AirGuard width and leaf limits", () => {
  it("blocks a 151 cm single and accepts the inclusive 150 cm maximum", () => {
    expect(onlyIssue(panel({ widthCm: 151 }))).toMatchObject({
      level: "block",
      code: "single-width",
      message: "AirGuard single draw is max 1.5 m — this is 1.51 m.",
    });
    expect(checkMeshPanelRules(panel({ widthCm: 150 }), RULES)).toEqual([]);
  });

  it("uses centimetres when metre rounding makes the over-limit width look identical to the limit", () => {
    expect(onlyIssue(panel({ widthCm: 150.4 }))).toMatchObject({
      level: "block",
      code: "single-width",
      message: "AirGuard single draw is max 1.5 m — this is 150.4 cm.",
    });
  });

  it("accepts a 300 cm double with an even split", () => {
    expect(
      checkMeshPanelRules(
        panel({ widthCm: 300, draw: "Double" }),
        RULES,
      ),
    ).toEqual([]);
  });

  it("accepts a 225 cm double split 150/75 — the largest leaf is exactly at the cap", () => {
    expect(
      checkMeshPanelRules(
        panel({
          widthCm: 225,
          draw: "Double",
          splitLeftCm: 150,
          splitRightCm: 75,
        }),
        RULES,
      ),
    ).toEqual([]);
  });

  it("blocks a 240 cm double split 160/80 on the entered left leaf", () => {
    expect(
      onlyIssue(
        panel({
          widthCm: 240,
          draw: "Double",
          splitLeftCm: 160,
          splitRightCm: 80,
        }),
      ),
    ).toMatchObject({
      level: "block",
      code: "leaf-width",
      message: "Left leaf 1.60 m is over the 1.5 m leaf max.",
    });
  });

  it("uses the complement of a mismatched split: 150/75 across 300 leaves a 225 cm remainder", () => {
    expect(
      onlyIssue(
        panel({
          widthCm: 300,
          draw: "Double",
          splitLeftCm: 150,
          splitRightCm: 75,
        }),
      ),
    ).toMatchObject({
      level: "block",
      code: "leaf-width",
      message: "Left leaf 2.25 m is over the 1.5 m leaf max.",
    });
  });

  it("honours an explicit leaf override instead of deriving from the panel split", () => {
    expect(
      onlyIssueWithOptions(
        panel({ widthCm: 240, draw: "Double" }),
        { leafOverride: { side: "Left", widthCm: 160 } },
      ),
    ).toMatchObject({
      level: "block",
      code: "leaf-width",
      message: "Left leaf 1.60 m is over the 1.5 m leaf max.",
    });
  });
});

describe("checkMeshPanelRules — opening shapes and category limits", () => {
  it.each([
    [{ openingType: "sliding_door" as const }, "sliding-door", "AirGuard can't be used for a sliding door."],
    [{ isLShape: true }, "l-shape", "AirGuard can't be used for an L shape."],
  ] as const)("blocks AirGuard for %s", (shape, code, message) => {
    expect(onlyIssue(panel(shape))).toMatchObject({
      level: "block",
      code,
      message,
    });
  });

  it.each([HOME, MAX])("allows HomeGuard/MaxGuard for a sliding door and an L shape", (categoryId) => {
    expect(
      checkMeshPanelRules(
        panel({ categoryId, openingType: "sliding_door", isLShape: true }),
        RULES,
      ),
    ).toEqual([]);
  });

  it("blocks HomeGuard at 301 cm single and 601 cm double", () => {
    expect(
      onlyIssue(panel({ categoryId: HOME, widthCm: 301 })),
    ).toMatchObject({ level: "block", code: "single-width" });
    expect(
      checkMeshPanelRules(
        panel({ categoryId: HOME, widthCm: 601, draw: "Double" }),
        RULES,
      ).some((issue) => issue.level === "block" && issue.code === "double-width"),
    ).toBe(true);
  });

  it("warns only for MaxGuard at 350 cm single, priced at the normal rate", () => {
    expect(
      onlyIssue(panel({ categoryId: MAX, widthCm: 350 })),
    ).toMatchObject({
      level: "warn",
      code: "single-width",
      message:
        "MaxGuard single draw is max 3 m — this is 3.50 m. Beyond MaxGuard's priced range — priced at the normal rate, confirm with the vendor.",
    });
  });

  it("warns only for a MaxGuard 650 cm double, including its even 325 cm leaves", () => {
    const issues = checkMeshPanelRules(
      panel({ categoryId: MAX, widthCm: 650, draw: "Double" }),
      RULES,
    );
    expect(issues.map((issue) => issue.code)).toEqual([
      "double-width",
      "leaf-width",
    ]);
    expect(issues.every((issue) => issue.level === "warn")).toBe(true);
    expect(issues[0].message).toContain("priced at the normal rate");
  });

  it("prices those warned MaxGuard panels at the normal category rates", () => {
    expect(
      panelQuote(pricedPanel(MAX, 350, 100, "Single Left"), priceBook()).saleSgdCents,
    ).toBe(105_000);
    expect(
      panelQuote(pricedPanel(MAX, 650, 100, "Double"), priceBook()).saleSgdCents,
    ).toBe(215_000);
  });

  it("never downgrades a sliding-door prohibition on a warn category", () => {
    const rules: MeshDrawRulesByCategory = {
      ...RULES,
      [MAX]: { ...RULES[MAX], allowsSlidingDoor: false },
    };
    expect(
      checkMeshPanelRules(
        panel({ categoryId: MAX, openingType: "sliding_door" }),
        rules,
      ),
    ).toMatchObject([{ level: "block", code: "sliding-door" }]);
  });
});

describe("checkMeshPanelRules — grandfathering", () => {
  const grandfathered = panel({ widthCm: 239.6, exempt: true });

  it("turns a block into the exact amber saved-before notice", () => {
    expect(onlyIssue(grandfathered)).toMatchObject({
      level: "warn",
      code: "single-width",
      message:
        "Saved before the new AirGuard rules — AirGuard single draw is max 1.5 m — this is 2.40 m. Change the category, width or draw to update it.",
    });
  });

  it("matches the saved shape only while every rule-relevant field is unchanged", () => {
    const snapshot: MeshPanelRuleSnapshot = {
      exempt: true,
      categoryId: AIR,
      widthCm: 239.6,
      draw: "Single Left",
      splitLeftCm: null,
      splitRightCm: null,
      openingType: "window",
      isLShape: false,
    };
    expect(meshPanelMatchesRuleSnapshot(grandfathered, snapshot)).toBe(true);
    expect(
      meshPanelMatchesRuleSnapshot(
        { ...grandfathered, widthCm: 240 },
        snapshot,
      ),
    ).toBe(false);
    expect(
      meshPanelMatchesRuleSnapshot(
        { ...grandfathered, openingType: "sliding_door" },
        snapshot,
      ),
    ).toBe(false);
    expect(meshPanelMatchesRuleSnapshot(grandfathered, {
      ...snapshot,
      exempt: false,
    })).toBe(false);
  });
});

function priceBook(overrides: Partial<MeshPriceBook> = {}): MeshPriceBook {
  return {
    rates: {
      [AIR]: { costRmbCentsPerSqm: 17800, saleSgdCentsPerSqm: 20000 },
      [HOME]: { costRmbCentsPerSqm: 23800, saleSgdCentsPerSqm: 24000 },
      [MAX]: { costRmbCentsPerSqm: 37800, saleSgdCentsPerSqm: 30000 },
    },
    colours: { [WHITE]: { costRmbCents: 0, saleSgdCents: 0 } },
    costBasis: {
      fxSgdToRmb: 53000,
      gstBps: 900,
      otherCostBps: 1000,
      handymanMeshSgdCents: 6000,
    },
    rules: RULES,
    bands: [
      { maxWidthCm: 380, singleSystem: "System 80", doubleSystem: "System 68" },
      { maxWidthCm: 760, singleSystem: null, doubleSystem: "System 80" },
    ],
    doubleSurcharges: {
      "system 68": { costRmbCents: 4000 },
      "system 80": { costRmbCents: 5000 },
    },
    minimumAreas: {
      [minimumKey(MAX, "System 68")]: 20_000,
      [minimumKey(MAX, "System 80")]: 30_000,
    },
    ...overrides,
  };
}

function pricedPanel(
  categoryId: string,
  widthCm: number,
  heightCm: number,
  draw: MeshPanel["draw"] = "Double",
): MeshPanel {
  return { categoryId, colourId: WHITE, widthCm, heightCm, draw };
}

describe("per-category dynamic double-draw surcharge amounts", () => {
  it("prices HomeGuard 300×100 double at 80000 cents with an 8000-cent badge amount", () => {
    const p = pricedPanel(HOME, 300, 100);
    expect(panelQuote(p, priceBook()).saleSgdCents).toBe(80_000);
    expect(meshDoubleDrawSurcharge(p, priceBook()).surchargeCents).toBe(8_000);
  });

  it("prices AirGuard 300×100 double at 60000 cents with no badge amount", () => {
    const p = pricedPanel(AIR, 300, 100);
    expect(panelQuote(p, priceBook()).saleSgdCents).toBe(60_000);
    expect(meshDoubleDrawSurcharge(p, priceBook()).surchargeCents).toBe(0);
  });

  it("gives singles no badge amount", () => {
    const p = pricedPanel(HOME, 300, 100, "Single Left");
    expect(panelQuote(p, priceBook()).saleSgdCents).toBe(72_000);
    expect(meshDoubleDrawSurcharge(p, priceBook()).surchargeCents).toBe(0);
  });

  it("changing HomeGuard's minimum reprices only HomeGuard; MaxGuard keeps its own dynamic amount", () => {
    const book = priceBook();
    book.rules[HOME] = { ...book.rules[HOME], doubleDrawMinSurchargeBps: 5000 };
    expect(panelQuote(pricedPanel(HOME, 300, 100), book).saleSgdCents).toBe(108_000);
    expect(book.rules[MAX].doubleDrawMinSurchargeBps).toBe(1000);
    expect(panelQuote(pricedPanel(MAX, 300, 100), book).saleSgdCents).toBe(121_000);
  });
});

describe("vendor-decides cost arithmetic", () => {
  it("leaves the double sale calculation intact but contributes no system floor or double-draw hardware", () => {
    const book = priceBook();
    const p = pricedPanel(MAX, 800, 100);

    expect(panelBillableArea(p, book)).toMatchObject({ minimumCm2: 0 });
    expect(doubleDrawSurcharge(p, book)).toBe(0);
    expect(panelQuote(p, book)).toEqual({
      costRmbCents: 302_400,
      saleSgdCents: 264_000,
    });
  });

  it("gives a vendor-decides single no system floor while keeping its normal sale", () => {
    const book = priceBook();
    const p = pricedPanel(MAX, 400, 100, "Single Left");

    expect(panelBillableArea(p, book)).toMatchObject({ minimumCm2: 0 });
    expect(panelQuote(p, book)).toEqual({
      costRmbCents: 151_200,
      saleSgdCents: 120_000,
    });
  });
});
