import { describe, expect, it } from "vitest";

import type { CurtainHeightPreference } from "@/lib/curtain-height-preference";

import {
  applyAllowance,
  effectiveAllowance,
  finalManufacturingSize,
  isManufacturable,
  type Allowance,
  type AllowanceBook,
  resolveAllowance,
} from "./allowance";

const BOOK: AllowanceBook = {
  curtain: { widthDeltaCm: -2, heightDeltaCm: -4 },
  blind: null,
  mesh: { widthDeltaCm: 0, heightDeltaCm: -1 },
};

describe("resolveAllowance", () => {
  it("returns the configured allowance for a line", () => {
    expect(resolveAllowance(BOOK, "curtain")).toEqual({
      widthDeltaCm: -2,
      heightDeltaCm: -4,
    });
  });

  it("returns null for an unconfigured line", () => {
    expect(resolveAllowance(BOOK, "blind")).toBeNull();
  });

  it("treats a zero allowance as configured, not missing", () => {
    expect(resolveAllowance(BOOK, "mesh")).toEqual({
      widthDeltaCm: 0,
      heightDeltaCm: -1,
    });
  });
});

describe("applyAllowance", () => {
  const curtain: Allowance = { widthDeltaCm: -2, heightDeltaCm: -4 };

  it("subtracts the delta from both dimensions", () => {
    expect(applyAllowance({ widthCm: 300, heightCm: 240 }, curtain)).toEqual({
      sourceWidthCm: 300,
      sourceHeightCm: 240,
      widthDeltaCm: -2,
      heightDeltaCm: -4,
      mfgWidthCm: 298,
      mfgHeightCm: 236,
    });
  });

  it("leaves dimensions untouched on a zero allowance", () => {
    const zero: Allowance = { widthDeltaCm: 0, heightDeltaCm: 0 };
    const out = applyAllowance({ widthCm: 150, heightCm: 200 }, zero);
    expect(out!.mfgWidthCm).toBe(150);
    expect(out!.mfgHeightCm).toBe(200);
  });

  it("returns null when a source dimension is missing", () => {
    expect(applyAllowance({ widthCm: null, heightCm: 240 }, curtain)).toBeNull();
    expect(applyAllowance({ widthCm: 300, heightCm: null }, curtain)).toBeNull();
  });

  it("returns null when a source dimension is not positive", () => {
    expect(applyAllowance({ widthCm: 0, heightCm: 240 }, curtain)).toBeNull();
    expect(applyAllowance({ widthCm: 300, heightCm: -5 }, curtain)).toBeNull();
  });
});

describe("effectiveAllowance — a saved drop replaces the height allowance", () => {
  // A deliberately unusual configured delta: if any of these results picked
  // up −8 the substitution is not happening.
  const CONFIGURED: Allowance = { widthDeltaCm: -8, heightDeltaCm: -8 };

  it.each([
    ["default", 246],
    ["touch", 248],
    ["sweep", 250],
    ["more_sweep", 252],
    // Cover track is its OWN −2 cm — never an extra −2 on Touch or on the
    // configured allowance.
    ["cover_track", 248],
  ] as [CurtainHeightPreference, number][])(
    "a 250 cm opening manufactures at %s → %i cm",
    (preference, expected) => {
      const effective = effectiveAllowance("curtain", preference, CONFIGURED);
      const applied = applyAllowance(
        { widthCm: 300, heightCm: 250 },
        effective.allowance,
      );
      expect(applied).not.toBeNull();
      expect(applied!.mfgHeightCm).toBe(expected);
      expect(applied!.heightDeltaCm).toBe(expected - 250);
      // Width is untouched by the preference.
      expect(applied!.mfgWidthCm).toBe(292);
      expect(effective.heightSource).toBe("preference");
      expect(effective.heightPreference).toBe(preference);
    },
  );

  it("keeps the configured allowance verbatim on a null (legacy) preference", () => {
    const effective = effectiveAllowance("curtain", null, CONFIGURED);
    expect(effective.allowance).toBe(CONFIGURED);
    expect(effective.heightSource).toBe("configured");
    expect(effective.heightPreference).toBeNull();
    const applied = applyAllowance(
      { widthCm: 300, heightCm: 250 },
      effective.allowance,
    );
    expect(applied!.mfgHeightCm).toBe(242);
  });

  it("ignores a stray preference on blind and mesh lines — the drop is curtain-only", () => {
    for (const line of ["blind", "mesh"] as const) {
      const effective = effectiveAllowance(line, "touch", CONFIGURED);
      expect(effective.allowance).toBe(CONFIGURED);
      expect(effective.heightPreference).toBeNull();
    }
  });
});

describe("effectiveAllowance — Phase 19 mesh inset deductions", () => {
  const ZERO: Allowance = { widthDeltaCm: 0, heightDeltaCm: 0 };
  const horizontal = {
    meshPoEnabled: true,
    hasInsetHorizontal: true,
    hasInsetVertical: false,
    mfgInsetDeductionCm: 1.5,
  };

  function manufactureWidth(
    widthCm: number,
    allowance: Allowance,
    inset: typeof horizontal,
  ) {
    const effective = effectiveAllowance("mesh", null, allowance, inset);
    return applyAllowance(
      { widthCm, heightCm: 130 },
      effective.allowance,
    )!;
  }

  it("horizontal inset turns a 185 cm opening into a 183.5 cm manufacturing width", () => {
    const applied = manufactureWidth(185, ZERO, horizontal);
    expect(applied.mfgWidthCm).toBe(183.5);
    expect(applied.widthDeltaCm).toBe(-1.5);
    expect(applied.mfgHeightCm).toBe(130);
  });

  it("vertical inset touches the height only", () => {
    const applied = manufactureWidth(185, ZERO, {
      ...horizontal,
      hasInsetHorizontal: false,
      hasInsetVertical: true,
    });
    expect(applied.mfgWidthCm).toBe(185);
    expect(applied.widthDeltaCm).toBe(0);
    expect(applied.mfgHeightCm).toBe(128.5);
    expect(applied.heightDeltaCm).toBe(-1.5);
  });

  it("deducts once on each axis when both insets are flagged", () => {
    const applied = manufactureWidth(185, ZERO, {
      ...horizontal,
      hasInsetVertical: true,
    });
    expect(applied.mfgWidthCm).toBe(183.5);
    expect(applied.mfgHeightCm).toBe(128.5);
    expect(applied.widthDeltaCm).toBe(-1.5);
    expect(applied.heightDeltaCm).toBe(-1.5);
  });

  it("leaves a flagged order unchanged when neither inset is flagged", () => {
    const applied = manufactureWidth(185, ZERO, {
      ...horizontal,
      hasInsetHorizontal: false,
    });
    expect(applied.mfgWidthCm).toBe(185);
    expect(applied.mfgHeightCm).toBe(130);
  });

  it("stacks on a non-zero mesh allowance instead of replacing it", () => {
    const applied = manufactureWidth(
      185,
      { widthDeltaCm: -0.5, heightDeltaCm: -1 },
      { ...horizontal, hasInsetVertical: true },
    );
    expect(applied.mfgWidthCm).toBe(183);
    expect(applied.widthDeltaCm).toBe(-2);
    expect(applied.mfgHeightCm).toBe(127.5);
    expect(applied.heightDeltaCm).toBe(-2.5);
  });

  it("an override replaces the calculated size and is not deducted again", () => {
    const applied = manufactureWidth(185, ZERO, horizontal);
    expect(applied.mfgWidthCm).toBe(183.5);

    const finalSize = finalManufacturingSize({
      sourceWidthCm: applied.sourceWidthCm,
      sourceHeightCm: applied.sourceHeightCm,
      calculatedWidthCm: applied.mfgWidthCm,
      calculatedHeightCm: applied.mfgHeightCm,
      overrideWidthCm: 184,
      roundDeltasToHundredths: true,
    });

    expect(finalSize).toEqual({
      mfgWidthCm: 184,
      mfgHeightCm: 130,
      widthDeltaCm: -1,
      heightDeltaCm: 0,
    });
    expect(finalSize.mfgWidthCm).not.toBe(182.5);
  });

  it("rounds flagged-mesh stored source differences to exact hundredths", () => {
    const finalSize = finalManufacturingSize({
      sourceWidthCm: 185.2,
      sourceHeightCm: 130.2,
      calculatedWidthCm: 183.55,
      calculatedHeightCm: 128.55,
      roundDeltasToHundredths: true,
    });

    expect(finalSize.widthDeltaCm).toBe(-1.65);
    expect(finalSize.heightDeltaCm).toBe(-1.65);
  });

  it("keeps legacy unrounded difference arithmetic when the mesh order is not flagged", () => {
    const finalSize = finalManufacturingSize({
      sourceWidthCm: 185.2,
      sourceHeightCm: 130.2,
      calculatedWidthCm: 183.55,
      calculatedHeightCm: 128.55,
      roundDeltasToHundredths: false,
    });

    expect(finalSize.widthDeltaCm).toBe(183.55 - 185.2);
    expect(finalSize.heightDeltaCm).toBe(128.55 - 130.2);
  });

  it("an unflagged mesh order keeps the legacy manufacturing size", () => {
    const applied = manufactureWidth(185, ZERO, {
      ...horizontal,
      meshPoEnabled: false,
    });
    expect(applied.mfgWidthCm).toBe(185);
    expect(applied.mfgHeightCm).toBe(130);
  });

  it("uses a configured non-default deduction", () => {
    const applied = manufactureWidth(185, ZERO, {
      ...horizontal,
      mfgInsetDeductionCm: 2.25,
    });
    expect(applied.mfgWidthCm).toBe(182.75);
    expect(applied.widthDeltaCm).toBe(-2.25);
  });

  it("reports a missing deduction setting on each affected axis instead of silently deducting zero", () => {
    const effective = effectiveAllowance("mesh", null, ZERO, {
      ...horizontal,
      hasInsetVertical: true,
      mfgInsetDeductionCm: null,
    });
    expect(effective.missingInsetDeductionAxes).toEqual(["width", "height"]);
    expect(effective.allowance).toEqual(ZERO);
  });

  it("does not require or apply the setting when no inset axis is flagged", () => {
    const effective = effectiveAllowance("mesh", null, ZERO, {
      ...horizontal,
      hasInsetHorizontal: false,
      mfgInsetDeductionCm: null,
    });
    expect(effective.missingInsetDeductionAxes).toEqual([]);
    expect(effective.allowance).toEqual(ZERO);
  });

  it("ignores inset inputs on non-mesh lines", () => {
    for (const line of ["curtain", "blind"] as const) {
      const effective = effectiveAllowance(line, null, ZERO, horizontal);
      expect(effective.allowance).toEqual(ZERO);
      expect(effective.missingInsetDeductionAxes).toEqual([]);
    }
  });
});

describe("applyAllowance — the allowance can exceed the opening", () => {
  it("reports a non-manufacturable result rather than a negative dimension", () => {
    // A 3cm-wide window minus a 4cm allowance is not something a vendor can
    // build. It must surface as a problem for a human, not as -1.
    const out = applyAllowance(
      { widthCm: 3, heightCm: 240 },
      { widthDeltaCm: -4, heightDeltaCm: -4 },
    );
    expect(out).not.toBeNull();
    expect(out!.mfgWidthCm).toBe(-1);
    expect(isManufacturable(out!)).toBe(false);
  });

  it("accepts a result where both dimensions stay positive", () => {
    const out = applyAllowance(
      { widthCm: 300, heightCm: 240 },
      { widthDeltaCm: -2, heightDeltaCm: -4 },
    );
    expect(isManufacturable(out!)).toBe(true);
  });
});
