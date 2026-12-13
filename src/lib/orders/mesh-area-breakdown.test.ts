import { describe, expect, it } from "vitest";

import {
  buildMeshAreaBreakdown,
  type MeshAreaBreakdownPanel,
} from "./mesh-area-breakdown";
import type { MeshCategoryDrawRules } from "./mesh-draw-rules";
import type { MeshPriceBook } from "@/lib/pricing/mesh-calculator";

const AIR = "cat-air";
const HOME = "cat-home";
const MAX = "cat-max";
const WHITE = "col-white";

const rule = (
  name: string,
  overLimitAction: MeshCategoryDrawRules["overLimitAction"],
  singleDrawMaxCm: number | null,
  doubleDrawMaxCm: number | null,
  dynamicEnabled: boolean,
): MeshCategoryDrawRules => ({
  name,
  doubleDrawDynamicEnabled: dynamicEnabled,
  doubleDrawMinSurchargeBps: 1000,
  doubleDrawMarginStepBps: 100,
  singleDrawMaxCm,
  doubleDrawMaxCm,
  overLimitAction,
  allowsSlidingDoor: true,
  allowsLShape: true,
});

const BOOK: MeshPriceBook = {
  rules: {
    [AIR]: { ...rule("AirGuard", "block", 150, 300, false), allowsSlidingDoor: false, allowsLShape: false },
    [HOME]: rule("HomeGuard", "block", 300, 600, true),
    [MAX]: rule("MaxGuard", "warn", 300, 600, true),
  },
  rates: {
    [AIR]: { costRmbCentsPerSqm: 17800, saleSgdCentsPerSqm: 20000, minimumOrderSgdCents: 55000 },
    [HOME]: { costRmbCentsPerSqm: 23800, saleSgdCentsPerSqm: 24000, minimumOrderSgdCents: 60000 },
    [MAX]: { costRmbCentsPerSqm: 37800, saleSgdCentsPerSqm: 30000, minimumOrderSgdCents: 65000 },
  },
  colours: {
    [WHITE]: { costRmbCents: 0, saleSgdCents: 0 },
  },
  costBasis: {
    fxSgdToRmb: 52500,
    gstBps: 900,
    otherCostBps: 1000,
    handymanMeshSgdCents: 6000,
  },
  bands: [
    { maxWidthCm: 380, singleSystem: "System 80", doubleSystem: "System 68" },
    { maxWidthCm: 760, singleSystem: null, doubleSystem: "System 80" },
  ],
  doubleSurcharges: {},
  minimumAreas: {},
};

function panel(over: Partial<MeshAreaBreakdownPanel>): MeshAreaBreakdownPanel {
  return {
    room_id: "room-1",
    position: 0,
    category_id: HOME,
    colour_id: WHITE,
    width_cm: 300,
    height_cm: 100,
    draw: "Double",
    split_left_cm: null,
    split_right_cm: null,
    opening_type: "window",
    is_l_shape: false,
    draw_rules_exempt: false,
    ...over,
  };
}

const labels = new Map([["room-1", "Balcony"]]);
const breakdown = (rows: MeshAreaBreakdownPanel[]) =>
  buildMeshAreaBreakdown(rows, BOOK, labels);

describe("buildMeshAreaBreakdown", () => {
  it("carries the exact dynamic surcharge amount and effective percent shown by the order-page badge", () => {
    const [item] = breakdown([panel({})]);
    expect(item).toMatchObject({
      label: "Balcony · Panel 1",
      dimensions: "300 × 100 cm",
      measuredSqm: 3,
      billableSqm: 3,
      surchargeCents: 8000,
    });
    expect(item.surchargePct).toBeCloseTo((8000 / 72000) * 100, 6);
  });

  it("labels a panel by its window name, keeping Panel N for unnamed ones", () => {
    const items = breakdown([
      panel({ position: 0, label: "Window 1 (smaller window)" }),
      panel({ position: 1, label: null }),
      panel({ position: 2, label: "   " }),
    ]);
    expect(items.map((item) => item.label)).toEqual([
      "Balcony · Window 1 (smaller window)",
      "Balcony · Panel 2",
      "Balcony · Panel 3",
    ]);
  });

  it("carries no surcharge badge data for a zero-surcharge category or a single draw", () => {
    for (const row of [
      panel({ category_id: AIR }),
      panel({ draw: "Single Left" }),
    ]) {
      expect(breakdown([row])[0]).toMatchObject({
        surchargePct: null,
        surchargeCents: 0,
      });
    }
  });

  it("carries vendor-decides notices and the cost-hardware note for the quote card", () => {
    const [item] = breakdown([
      panel({ category_id: MAX, width_cm: 800 }),
    ]);
    expect(item.vendorCostNote).toBe(true);
    expect(item.notices).toEqual(expect.arrayContaining([
      expect.stringContaining("Track system to be decided by vendor — MaxGuard over 3.8 m single / 7.6 m double."),
      expect.stringContaining("Beyond MaxGuard's priced range"),
    ]));
  });

  it("carries the grandfather notice for an exempt over-limit panel", () => {
    const [item] = breakdown([
      panel({
        category_id: AIR,
        width_cm: 239.6,
        draw: "Single Left",
        draw_rules_exempt: true,
      }),
    ]);
    expect(item.notices).toEqual([
      "Saved before the new AirGuard rules — AirGuard single draw is max 1.5 m — this is 2.40 m. Change the category, width or draw to update it.",
    ]);
    expect(item.vendorCostNote).toBe(false);
  });
});
