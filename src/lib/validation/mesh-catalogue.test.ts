import { describe, expect, it } from "vitest";

import {
  meshCategoryDrawRulesSchema,
  meshCategorySchema,
  meshColourSchema,
} from "./mesh-catalogue";

const UUID = "11111111-1111-4111-8111-111111111111";

const category = (over: Record<string, unknown> = {}) => ({
  isNew: true,
  name: "AirGuard",
  ...over,
});

describe("meshCategorySchema", () => {
  it("accepts a fully priced category", () => {
    const r = meshCategorySchema.safeParse(
      category({
        description: "Insect mesh",
        vendor_id: UUID,
        cost_rmb_per_sqm: "40",
        sale_sgd_per_sqm: "85.00",
      }),
    );
    expect(r.success).toBe(true);
  });

  it("accepts a category with no rates — created before it is priced", () => {
    const r = meshCategorySchema.safeParse(
      category({ cost_rmb_per_sqm: "", sale_sgd_per_sqm: "" }),
    );
    expect(r.success).toBe(true);
  });

  it("accepts a sale rate with the cost still blank", () => {
    // A real state: the calculator reports it via missingCostPanels rather
    // than rejecting it, so the quote is still usable.
    const r = meshCategorySchema.safeParse(
      category({ cost_rmb_per_sqm: "", sale_sgd_per_sqm: "80" }),
    );
    expect(r.success).toBe(true);
  });

  it("rejects a rate with three decimal places", () => {
    const r = meshCategorySchema.safeParse(
      category({ sale_sgd_per_sqm: "85.005" }),
    );
    expect(r.success).toBe(false);
  });

  it("rejects a non-numeric rate", () => {
    const r = meshCategorySchema.safeParse(
      category({ sale_sgd_per_sqm: "eighty" }),
    );
    expect(r.success).toBe(false);
  });

  it("requires a name", () => {
    expect(meshCategorySchema.safeParse(category({ name: "  " })).success).toBe(
      false,
    );
  });
});

describe("meshCategoryDrawRulesSchema", () => {
  const drawRules = (over: Record<string, unknown> = {}) => ({
    id: UUID,
    double_draw_surcharge_pct: "60",
    single_draw_max_m: "3",
    double_draw_max_m: "6",
    over_limit_action: "block",
    allows_sliding_door: true,
    allows_l_shape: true,
    ...over,
  });

  it("accepts blank limits as no limit", () => {
    const r = meshCategoryDrawRulesSchema.safeParse(
      drawRules({ single_draw_max_m: "", double_draw_max_m: "" }),
    );
    expect(r.success).toBe(true);
  });

  it("rejects a double max below the single max", () => {
    const r = meshCategoryDrawRulesSchema.safeParse(
      drawRules({ single_draw_max_m: "3", double_draw_max_m: "2.99" }),
    );
    expect(r.success).toBe(false);
    if (!r.success) {
      expect(r.error.issues[0].message).toBe(
        "Double-draw max must be at least the single-draw max.",
      );
    }
  });

  it("rejects a fractional surcharge percentage", () => {
    expect(
      meshCategoryDrawRulesSchema.safeParse(
        drawRules({ double_draw_surcharge_pct: "60.5" }),
      ).success,
    ).toBe(false);
  });
});

describe("meshColourSchema", () => {
  it("accepts a flat per-panel surcharge", () => {
    const r = meshColourSchema.safeParse({
      isNew: true,
      name: "Bronze",
      surcharge_rmb: "20",
      surcharge_sgd: "35.00",
    });
    expect(r.success).toBe(true);
  });

  it("accepts a colour with no surcharge", () => {
    const r = meshColourSchema.safeParse({
      isNew: true,
      name: "White",
      surcharge_rmb: "",
      surcharge_sgd: "",
    });
    expect(r.success).toBe(true);
  });

  it("requires a name", () => {
    expect(
      meshColourSchema.safeParse({ isNew: true, name: "  " }).success,
    ).toBe(false);
  });
});
