import { describe, expect, it } from "vitest";

import {
  allowanceSchema,
  isPlainDecimalCmText,
  isSignedIntegerCmText,
} from "./manufacture";
import {
  bpsToPercentagePoints,
  meshCategoryDrawRulesSchema,
  meshCategoryPoConfigEligible,
  meshCategoryPoConfigSchema,
  meshCategoryPoConfigSchemaForFlags,
  meshCategoryPoUpdateValues,
  meshCategorySchema,
  meshColourSchema,
  percentagePointsToBps,
  type MeshCategoryPoCapabilityFlags,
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
    double_draw_dynamic_enabled: true,
    double_draw_min_surcharge_pct: "10",
    double_draw_margin_step_pts: "1",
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

  it("accepts hundredths of a percent or margin point and rejects a third decimal", () => {
    expect(
      meshCategoryDrawRulesSchema.safeParse(
        drawRules({
          double_draw_min_surcharge_pct: "10.01",
          double_draw_margin_step_pts: "1.25",
        }),
      ).success,
    ).toBe(true);
    expect(
      meshCategoryDrawRulesSchema.safeParse(
        drawRules({ double_draw_min_surcharge_pct: "10.015" }),
      ).success,
    ).toBe(false);
  });

  it("rejects surcharge settings outside their configured bounds", () => {
    expect(
      meshCategoryDrawRulesSchema.safeParse(
        drawRules({ double_draw_min_surcharge_pct: "1000.01" }),
      ).success,
    ).toBe(false);
    expect(
      meshCategoryDrawRulesSchema.safeParse(
        drawRules({ double_draw_margin_step_pts: "10" }),
      ).success,
    ).toBe(true);
    expect(
      meshCategoryDrawRulesSchema.safeParse(
        drawRules({ double_draw_margin_step_pts: "10.01" }),
      ).success,
    ).toBe(false);
  });

  it("converts display percent and margin points to exact basis points and back", () => {
    expect(percentagePointsToBps("10")).toBe(1000);
    expect(percentagePointsToBps("10.01")).toBe(1001);
    expect(percentagePointsToBps("1.25")).toBe(125);
    expect(bpsToPercentagePoints(1000)).toBe("10");
    expect(bpsToPercentagePoints(1001)).toBe("10.01");
    expect(bpsToPercentagePoints(125)).toBe("1.25");
  });
});

describe("meshCategoryPoConfigEligible", () => {
  const eligibilityRow = (over: Record<string, unknown> = {}) => ({
    is_active: true,
    po_product_label: null,
    po_model_code: null,
    po_mesh_type_cn: null,
    po_blinds_cn: null,
    po_track_cn: null,
    po_door_cn: null,
    ...over,
  });

  it("allows an active category even before its wording is configured", () => {
    expect(meshCategoryPoConfigEligible(eligibilityRow())).toBe(true);
  });

  it("excludes an archived category only when every PO wording field is untouched", () => {
    expect(
      meshCategoryPoConfigEligible(eligibilityRow({ is_active: false })),
    ).toBe(false);
  });

  it("does not use category names: any archived row with existing wording stays editable", () => {
    for (const field of [
      "po_product_label",
      "po_model_code",
      "po_mesh_type_cn",
      "po_blinds_cn",
      "po_track_cn",
      "po_door_cn",
    ]) {
      expect(
        meshCategoryPoConfigEligible(
          eligibilityRow({ is_active: false, [field]: "existing" }),
        ),
      ).toBe(true);
    }
  });
});

describe("mesh category PO config validation", () => {
  const fixedFlags: MeshCategoryPoCapabilityFlags = {
    allowsTrackChoice: false,
    allowsDoorChoice: false,
    poRequiresBlindChoice: false,
  };
  const chosenFlags: MeshCategoryPoCapabilityFlags = {
    allowsTrackChoice: true,
    allowsDoorChoice: true,
    poRequiresBlindChoice: true,
  };
  const poConfig = (over: Record<string, unknown> = {}) => ({
    id: UUID,
    po_product_label: "AirGuard",
    po_model_code: "YX25",
    po_mesh_type_cn: "PET 宠物",
    po_blinds_cn: "N/A",
    po_track_cn: "上下轨",
    po_door_cn: "N/A",
    ...over,
  });

  it("accepts the fixed wording fixture and keeps every label verbatim", () => {
    const input = poConfig({
      po_product_label: " AirGuard  ",
      po_mesh_type_cn: "PET 宠物 Mesh",
    });
    const schema = meshCategoryPoConfigSchemaForFlags(fixedFlags);
    const parsed = schema.parse(input);
    const values = meshCategoryPoUpdateValues(parsed, fixedFlags);

    expect(values).toEqual({
      po_product_label: " AirGuard  ",
      po_model_code: "YX25",
      po_mesh_type_cn: "PET 宠物 Mesh",
      po_blinds_cn: "N/A",
      po_track_cn: "上下轨",
      po_door_cn: "N/A",
    });
  });

  it("rejects empty and whitespace-only fixed wording", () => {
    const schema = meshCategoryPoConfigSchemaForFlags(fixedFlags);
    for (const field of [
      "po_product_label",
      "po_model_code",
      "po_mesh_type_cn",
      "po_blinds_cn",
      "po_track_cn",
      "po_door_cn",
    ]) {
      expect(schema.safeParse(poConfig({ [field]: "" })).success).toBe(false);
      expect(schema.safeParse(poConfig({ [field]: "   " })).success).toBe(false);
    }
  });

  it("accepts Chinese punctuation and N/A as fixed words without normalising them", () => {
    const input = poConfig({
      po_track_cn: "上下轨 ",
      po_door_cn: "配纱门下轨",
      po_blinds_cn: "N/A",
    });
    const schema = meshCategoryPoConfigSchemaForFlags(fixedFlags);
    const parsed = schema.parse(input);
    const values = meshCategoryPoUpdateValues(parsed, fixedFlags);

    expect(values.po_track_cn).toBe("上下轨 ");
    expect(values.po_door_cn).toBe("配纱门下轨");
    expect(values.po_blinds_cn).toBe("N/A");
  });

  it("requires fixed track, door and blinds text only when the authoritative flags say it is fixed", () => {
    const schema = meshCategoryPoConfigSchemaForFlags(chosenFlags);
    const valid = schema.safeParse(
      poConfig({ po_track_cn: "", po_door_cn: "", po_blinds_cn: "" }),
    );
    expect(valid.success).toBe(true);

    for (const field of ["po_track_cn", "po_door_cn", "po_blinds_cn"]) {
      expect(schema.safeParse(poConfig({ [field]: "craft" })).success).toBe(false);
    }
  });

  it("stores null track and door text when they are chosen on the form", () => {
    const schema = meshCategoryPoConfigSchemaForFlags(chosenFlags);
    const parsed = schema.parse(
      poConfig({ po_track_cn: "", po_door_cn: "", po_blinds_cn: "" }),
    );
    const values = meshCategoryPoUpdateValues(parsed, chosenFlags);

    expect(values.po_track_cn).toBeNull();
    expect(values.po_door_cn).toBeNull();
    expect("po_blinds_cn" in values).toBe(false);
  });

  it("applies the track, door and blind source flags independently", () => {
    const flags: MeshCategoryPoCapabilityFlags = {
      allowsTrackChoice: true,
      allowsDoorChoice: false,
      poRequiresBlindChoice: false,
    };
    const schema = meshCategoryPoConfigSchemaForFlags(flags);
    const parsed = schema.parse(poConfig({ po_track_cn: "" }));
    const values = meshCategoryPoUpdateValues(parsed, flags);

    expect(values.po_track_cn).toBeNull();
    expect(values.po_door_cn).toBe("N/A");
    expect(values.po_blinds_cn).toBe("N/A");
    expect(schema.safeParse(poConfig()).success).toBe(false);
  });

  it("keeps fixed blinds text and never treats the legacy TBD seed as form-chosen", () => {
    const schema = meshCategoryPoConfigSchemaForFlags(fixedFlags);
    const parsed = schema.parse(poConfig({ po_blinds_cn: "TBD" }));
    const values = meshCategoryPoUpdateValues(parsed, fixedFlags);

    expect(values.po_blinds_cn).toBe("TBD");
  });

  it("rejects crafted capability flags instead of letting a client change them", () => {
    expect(
      meshCategoryPoConfigSchema.safeParse(
        poConfig({
          allows_track_choice: true,
          allows_door_choice: true,
          po_requires_blind_choice: true,
        }),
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

// Run 8 may edit only this test file, so the allowance schema's inset-deduction
// decimal cases live beside the mesh catalogue fixtures rather than in
// manufacture.test.ts.
describe("allowanceSchema mesh inset deduction", () => {
  const meshAllowance = (over: Record<string, unknown> = {}) => ({
    productLine: "mesh",
    widthDeltaCm: 0,
    heightDeltaCm: -1,
    ...over,
  });

  it.each([0.01, 1.15, 1.5, 2.25, 100.01])("accepts %s cm as a positive two-decimal deduction", (mfgInsetDeductionCm) => {
    const result = allowanceSchema.safeParse(
      meshAllowance({ mfgInsetDeductionCm }),
    );
    expect(result.success).toBe(true);
  });

  it("allows the setting to be omitted so an older admin payload preserves it", () => {
    const result = allowanceSchema.safeParse(meshAllowance());
    expect(result.success).toBe(true);
    if (result.success) {
      expect("mfgInsetDeductionCm" in result.data).toBe(false);
    }
  });

  it.each([
    0,
    -0.01,
    0.009,
    1e-11,
    1.155,
    1.234,
    0.1 + 0.2,
    Number.MAX_SAFE_INTEGER,
    Number.MAX_VALUE,
    Number.POSITIVE_INFINITY,
  ])(
    "rejects %s cm as non-positive, unsafe, non-finite or too precise",
    (mfgInsetDeductionCm) => {
      expect(
        allowanceSchema.safeParse(meshAllowance({ mfgInsetDeductionCm })).success,
      ).toBe(false);
    },
  );

  it("rejects a non-numeric or null deduction", () => {
    for (const mfgInsetDeductionCm of ["1.5", null, Number.NaN]) {
      expect(
        allowanceSchema.safeParse(meshAllowance({ mfgInsetDeductionCm })).success,
      ).toBe(false);
    }
  });

  it("prevents curtain and blind rows from writing the mesh-only deduction", () => {
    for (const productLine of ["curtain", "blind"]) {
      expect(
        allowanceSchema.safeParse(
          meshAllowance({ productLine, mfgInsetDeductionCm: 1.5 }),
        ).success,
      ).toBe(false);
    }
  });

  it("accepts plain decimal inset text and rejects hex, exponent and negative syntax before numeric conversion", () => {
    for (const value of ["0.01", "1.15", "1.5", ".5", "1."]) {
      expect(isPlainDecimalCmText(value)).toBe(true);
    }
    for (const value of ["0x1.5", "1e-1", "1E2", "-1.5", "abc", ""]) {
      expect(isPlainDecimalCmText(value)).toBe(false);
    }
  });

  it("accepts signed integer allowance text and rejects hex, exponent and decimal syntax", () => {
    for (const value of ["-2", "0", "+3", "100"]) {
      expect(isSignedIntegerCmText(value)).toBe(true);
    }
    for (const value of ["-2.5", "0x10", "1e2", "abc", ""]) {
      expect(isSignedIntegerCmText(value)).toBe(false);
    }
  });
});
