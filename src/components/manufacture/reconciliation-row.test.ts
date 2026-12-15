import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  ReconciliationRow,
  allowsDecimalDeltas,
  deltaTone,
  draftFor,
  evaluateRow,
  expectsPoSplit,
  insetCaptionForAxis,
  parseDelta,
  syncDraft,
  visibleInsetCaption,
  type ReconLine,
} from "./reconciliation-row";

// 300 × 260 measured, curtain allowance −2 / −4.
function line(over: Partial<ReconLine> = {}): ReconLine {
  return {
    lineId: "line-1",
    kind: "window",
    label: "Window 1",
    description: "Essential #4 — 常青藤-4",
    sourceWidthCm: 300,
    sourceHeightCm: 260,
    mfgWidthCm: 298,
    mfgHeightCm: 256,
    sFold: false,
    draw: null,
    heightBasisLabel: null,
    ...over,
  };
}

describe("draftFor", () => {
  it("seeds both views of the number from the computed candidate", () => {
    expect(draftFor(line())).toEqual({
      width: "298",
      height: "256",
      widthDelta: "-2",
      heightDelta: "-4",
      splitLeft: "",
      splitRight: "",
      beadCount: "",
      beadLeft: "",
      beadRight: "",
      reason: "",
    });
  });
});

describe("S-fold bead counts", () => {
  const single = line({ sFold: true, draw: "Single Left", sourceWidthCm: 150 });
  const dbl = line({ sFold: true, draw: "Double", sourceWidthCm: 300 });
  const asymmetric = line({
    sFold: true,
    draw: "Double",
    sourceWidthCm: 336,
    splitLeftCm: 120,
    splitRightCm: 216,
  });

  it("seeds the single-draw default from the MEASURED width, not the mfg width", () => {
    // ceil(150 / 12) * 2 = 26 — the −2 allowance must not move it.
    expect(draftFor(single).beadCount).toBe("26");
    expect(draftFor(single).beadLeft).toBe("");
  });

  it("seeds a symmetric double draw as measured-width halves", () => {
    const d = draftFor(dbl);
    expect(d.beadLeft).toBe("26");
    expect(d.beadRight).toBe("26");
    expect(d.beadCount).toBe("");
  });

  it("seeds an asymmetric double draw from the measured split", () => {
    const d = draftFor(asymmetric);
    expect(d.beadLeft).toBe("20");
    expect(d.beadRight).toBe("36");
  });

  it("does not flag the row at the seeded default", () => {
    for (const l of [single, dbl, asymmetric]) {
      const s = evaluateRow(l, draftFor(l));
      expect(s.beadsOverridden).toBe(false);
      expect(s.errors).toEqual([]);
    }
  });

  it("flags a typed even count that differs from the default", () => {
    const s = evaluateRow(single, { ...draftFor(single), beadCount: "28" });
    expect(s.beadCount).toBe(28);
    expect(s.beadsOverridden).toBe(true);
    expect(s.overridden).toBe(true);
    expect(s.errors).toEqual([]);
  });

  it("flags a changed left/right pair", () => {
    const s = evaluateRow(asymmetric, {
      ...draftFor(asymmetric),
      beadLeft: "22",
      beadRight: "38",
    });
    expect(s.beadsOverridden).toBe(true);
    expect(s.errors).toEqual([]);
  });

  it.each(["25", "0", "-2", "2.5", "", "abc", "2e2"])(
    "rejects %j as a single-draw count and blocks confirmation",
    (beadCount) => {
      const s = evaluateRow(single, { ...draftFor(single), beadCount });
      expect(s.errors).toContain(
        "The S-fold bead count must be a positive even whole number.",
      );
    },
  );

  it.each(["25", "0", "-2", "2.5", "", "abc"])(
    "rejects %j on a pair side and blocks confirmation",
    (bad) => {
      const s = evaluateRow(dbl, {
        ...draftFor(dbl),
        beadLeft: bad,
      });
      expect(s.errors).toContain(
        "Enter a positive even whole number for both the left and right bead counts.",
      );
    },
  );

  it("ignores manufacturing edits — the bead default tracks measured width", () => {
    const s = evaluateRow(
      single,
      syncDraft(single, draftFor(single), { widthDelta: "-10" }),
    );
    expect(s.beadCount).toBe(26);
    expect(s.beadsOverridden).toBe(false);
  });
});

describe("double-draw split", () => {
  const splitLine = line({
      splitLeftCm: 138,
      splitRightCm: 119,
      mfgWidthCm: 255,
    });

  it("seeds editable PO sides scaled to the manufacturing width", () => {
    expect(draftFor(splitLine)).toMatchObject({
      splitLeft: "137",
      splitRight: "118",
    });
  });

  it("accepts an edited split when it adds up to the manufacturing width", () => {
    const state = evaluateRow(splitLine, {
      ...draftFor(splitLine),
      splitLeft: "140",
      splitRight: "115",
    });
    expect(state.errors).toEqual([]);
    expect(state.splitOverridden).toBe(true);
    expect(state.overridden).toBe(true);
  });

  it("blocks confirmation when the edited split does not match the total", () => {
    const state = evaluateRow(splitLine, {
      ...draftFor(splitLine),
      splitLeft: "140",
    });
    expect(state.errors).toContain(
      "The PO split must add up to the 255 cm manufacturing width.",
    );
  });
});

describe("mesh measured splits", () => {
  const meshDouble = line({
    kind: "mesh_panel",
    sourceWidthCm: 225,
    mfgWidthCm: 225,
    splitLeftCm: null,
    splitRightCm: null,
    meshSplitLeftCm: 150,
    meshSplitRightCm: 75,
    meshCategoryId: "air",
    meshDraw: "Double",
  });

  const rules = {
    air: {
      name: "AirGuard",
      doubleDrawDynamicEnabled: false,
      doubleDrawMinSurchargeBps: 1000,
      doubleDrawMarginStepBps: 100,
      singleDrawMaxCm: 150,
      doubleDrawMaxCm: 300,
      overLimitAction: "block" as const,
      allowsSlidingDoor: false,
      allowsLShape: false,
    },
  };

  it("does not expect or seed PO split inputs", () => {
    expect(expectsPoSplit(meshDouble)).toBe(false);
    const draft = draftFor(meshDouble);
    expect(draft.splitLeft).toBe("");
    expect(draft.splitRight).toBe("");
    const state = evaluateRow(meshDouble, draft);
    expect(state.splitLeftCm).toBeNull();
    expect(state.splitRightCm).toBeNull();
    expect(state.errors).not.toContain(
      "Enter positive centimetres with up to 2 decimal places for both PO split widths.",
    );
  });

  it("uses the scaled measured leaf in the client-side rule check", () => {
    const state = evaluateRow(
      meshDouble,
      { ...draftFor(meshDouble), width: "240" },
      rules,
    );
    expect(state.errors).toContain(
      "Left leaf 1.60 m is over the 1.5 m leaf max.",
    );
    expect(state.errors).toHaveLength(1);
  });
});

describe("parseDelta", () => {
  it("accepts a negative, a zero and a positive", () => {
    expect(parseDelta("-4")).toBe(-4);
    expect(parseDelta("0")).toBe(0);
    expect(parseDelta("3")).toBe(3);
  });

  // Typing "-12" passes through "-", which must not be read as a number or the
  // paired field would be rewritten from a value the person never finished.
  it("rejects a lone minus and other part-typed input", () => {
    expect(parseDelta("-")).toBeNull();
    expect(parseDelta("")).toBeNull();
    expect(parseDelta("2 8")).toBeNull();
  });

  // Allowances are whole centimetres — a fraction is a mistake, not a precision.
  it("rejects fractions, exponents and non-numeric input", () => {
    for (const d of ["1.5", "-2.5", "2e2", "abc", "1,5"]) {
      expect(parseDelta(d)).toBeNull();
    }
  });

  it("rejects integers beyond safe precision", () => {
    expect(parseDelta("9007199254740993")).toBeNull();
  });
});

describe("syncDraft — editing the allowance drives the manufacturing size", () => {
  const l = line();

  it("recomputes the width from a new delta", () => {
    const out = syncDraft(l, draftFor(l), { widthDelta: "-5" });
    expect(out.widthDelta).toBe("-5");
    expect(out.width).toBe("295");
  });

  it("recomputes the height from a new delta", () => {
    const out = syncDraft(l, draftFor(l), { heightDelta: "-10" });
    expect(out.heightDelta).toBe("-10");
    expect(out.height).toBe("250");
  });

  it("handles a positive delta — the sign is meaningful", () => {
    const out = syncDraft(l, draftFor(l), { widthDelta: "6" });
    expect(out.width).toBe("306");
  });

  it("handles a zero delta as manufacture-at-measured", () => {
    const out = syncDraft(l, draftFor(l), { widthDelta: "0" });
    expect(out.width).toBe("300");
  });

  it("leaves the width alone while the delta is still being typed", () => {
    const out = syncDraft(l, draftFor(l), { widthDelta: "-" });
    expect(out.widthDelta).toBe("-");
    expect(out.width).toBe("298");
  });

  it("touches only the axis that changed", () => {
    const out = syncDraft(l, draftFor(l), { widthDelta: "-5" });
    expect(out.height).toBe("256");
    expect(out.heightDelta).toBe("-4");
  });
});

describe("syncDraft — editing the manufacturing size drives the allowance", () => {
  const l = line();

  it("recomputes the delta from a new width", () => {
    const out = syncDraft(l, draftFor(l), { width: "290" });
    expect(out.width).toBe("290");
    expect(out.widthDelta).toBe("-10");
  });

  it("recomputes the delta from a new height", () => {
    const out = syncDraft(l, draftFor(l), { height: "250" });
    expect(out.heightDelta).toBe("-10");
  });

  it("leaves the delta alone while the size is still being typed", () => {
    const out = syncDraft(l, draftFor(l), { width: "" });
    expect(out.width).toBe("");
    expect(out.widthDelta).toBe("-2");
  });

  it("round-trips: a delta edit then a size edit back agrees", () => {
    const a = syncDraft(l, draftFor(l), { widthDelta: "-5" });
    const b = syncDraft(l, a, { width: "298" });
    expect(b.widthDelta).toBe("-2");
  });
});

describe("syncDraft — the reason rides along untouched", () => {
  it("keeps a typed reason when a dimension changes", () => {
    const l = line();
    const withReason = syncDraft(l, draftFor(l), { reason: "site re-measure" });
    const out = syncDraft(l, withReason, { widthDelta: "-5" });
    expect(out.reason).toBe("site re-measure");
  });
});

describe("evaluateRow", () => {
  it("flags a row whose size differs from the configured allowance", () => {
    const l = line();
    const s = evaluateRow(l, syncDraft(l, draftFor(l), { widthDelta: "-5" }));
    expect(s.widthOverridden).toBe(true);
    expect(s.overridden).toBe(true);
    // The delta shown is measured against the SOURCE, so the row reconciles.
    expect(s.widthDeltaCm).toBe(-5);
    expect(s.widthCm).toBe(295);
  });

  it("does not flag a row left at the configured allowance", () => {
    const l = line();
    expect(evaluateRow(l, draftFor(l)).overridden).toBe(false);
  });

  // Retyping the same number is not a change, and must not mark the row.
  it("does not flag retyping the computed value", () => {
    const l = line();
    const s = evaluateRow(l, syncDraft(l, draftFor(l), { width: "298" }));
    expect(s.widthOverridden).toBe(false);
  });

  it("errors on a size that is not a positive number with up to two decimals", () => {
    const l = line();
    for (const width of ["0", "-3", "29.555", "", "abc"]) {
      expect(evaluateRow(l, { ...draftFor(l), width }).errors.length).toBe(1);
    }
  });

  // A reason is no longer required, so an adjusted row with none is valid.
  it("does not error on an adjusted row with no reason", () => {
    const l = line();
    const s = evaluateRow(l, syncDraft(l, draftFor(l), { widthDelta: "-5" }));
    expect(s.errors).toEqual([]);
  });
});

describe("evaluateRow — the allowance is validated in its own right", () => {
  const l = line();

  // An unparseable draft leaves the paired Make untouched, so a lone "-"
  // would otherwise confirm a stale size the person never finished changing.
  it.each(["-", "", "1.5", "-2.5", "2e2", "abc"])(
    "flags allowance %j and blocks confirmation while keeping the typed Make",
    (widthDelta) => {
      const draft = syncDraft(l, draftFor(l), { widthDelta });
      expect(draft.width).toBe("298");
      const s = evaluateRow(l, draft);
      expect(s.errors).toContain(
        "The width allowance must be a whole number of centimetres.",
      );
      expect(s.widthDeltaInvalid).toBe(true);
      expect(s.widthCm).toBe(298);
    },
  );

  it("flags the height axis the same way", () => {
    const s = evaluateRow(l, { ...draftFor(l), heightDelta: "-2.5" });
    expect(s.errors).toContain(
      "The height allowance must be a whole number of centimetres.",
    );
    expect(s.heightDeltaInvalid).toBe(true);
  });

  it("clears the error when a whole number is finished", () => {
    const s = evaluateRow(l, syncDraft(l, draftFor(l), { widthDelta: "-5" }));
    expect(s.errors).toEqual([]);
    expect(s.widthDeltaInvalid).toBe(false);
    expect(s.widthCm).toBe(295);
  });

  // A delta recomputed from the stale paired size would count as a resize the
  // person never asked for; the invalid axis reports null until it parses.
  it("nulls the recomputed delta on the invalid axis only", () => {
    const s = evaluateRow(l, { ...draftFor(l), widthDelta: "-2.5" });
    expect(s.widthDeltaCm).toBeNull();
    expect(s.heightDeltaCm).toBe(-4);
    expect(s.widthCm).toBe(298);
    const h = evaluateRow(l, { ...draftFor(l), heightDelta: "abc" });
    expect(h.heightDeltaCm).toBeNull();
    expect(h.widthDeltaCm).toBe(-2);
    expect(h.heightCm).toBe(256);
  });

  it("restores the recomputed delta once the draft parses again", () => {
    const s = evaluateRow(l, syncDraft(l, draftFor(l), { widthDelta: "-5" }));
    expect(s.widthDeltaCm).toBe(-5);
  });

  // A Make edit can imply a fractional allowance; the typed size stands and
  // the allowance constraint is surfaced, never silently rounded away.
  it("flags a fractional allowance derived from a Make edit", () => {
    const decimal = line({ sourceWidthCm: 120.25, mfgWidthCm: 118.25 });
    const draft = syncDraft(decimal, draftFor(decimal), { width: "118" });
    expect(draft.widthDelta).toBe("-2.25");
    const s = evaluateRow(decimal, draft);
    expect(s.widthDeltaInvalid).toBe(true);
    expect(s.widthCm).toBe(118);
  });

  // 126.2 - 128.2 is -1.9999999999999858 in binary float; seeding must round
  // to display precision or an integer allowance reads as a fraction.
  it("seeds an integer allowance from decimal sources without float noise", () => {
    const l = line({ sourceWidthCm: 128.2, mfgWidthCm: 126.2 });
    expect(draftFor(l).widthDelta).toBe("-2");
    expect(evaluateRow(l, draftFor(l)).errors).toEqual([]);
  });
});

describe("deltaTone — the allowance box is coloured by sign", () => {
  it("is red when material comes off the opening", () => {
    expect(deltaTone("-2")).toMatch(/rose/);
    expect(deltaTone("-40")).toMatch(/rose/);
  });

  it("is green when material is added", () => {
    expect(deltaTone("3")).toMatch(/emerald/);
  });

  // A zero allowance changes nothing, so it should not shout either way.
  it("is quiet at zero", () => {
    const t = deltaTone("0");
    expect(t).not.toMatch(/rose|emerald/);
  });

  it("stays neutral while a value is still being typed", () => {
    expect(deltaTone("-")).not.toMatch(/rose|emerald/);
    expect(deltaTone("")).not.toMatch(/rose|emerald/);
  });
});

it("keeps a decimal mesh panel ready for manufacture", () => {
  const panel = line({ kind: "mesh_panel", sourceWidthCm: 120.25, mfgWidthCm: 118.25 });
  expect(evaluateRow(panel, draftFor(panel)).errors).toEqual([]);
});

describe("Phase 19 flagged mesh decimal allowances", () => {
  const flaggedMesh = (over: Partial<ReconLine> = {}): ReconLine =>
    line({
      kind: "mesh_panel",
      label: "Panel 1",
      sourceWidthCm: 185,
      sourceHeightCm: 130,
      mfgWidthCm: 183.5,
      mfgHeightCm: 128.5,
      meshPoEnabled: true,
      hasInsetHorizontal: true,
      hasInsetVertical: true,
      insetDeductionCm: 1.5,
      ...over,
    });

  it("allows decimal deltas only on a Phase 19 mesh panel", () => {
    expect(allowsDecimalDeltas(flaggedMesh())).toBe(true);
    expect(allowsDecimalDeltas(flaggedMesh({ meshPoEnabled: false }))).toBe(false);
    expect(allowsDecimalDeltas(line())).toBe(false);
  });

  it("parseDelta accepts up to two decimal places only when decimal deltas are enabled", () => {
    expect(parseDelta("-1.5", true)).toBe(-1.5);
    expect(parseDelta("0", true)).toBe(0);
    expect(parseDelta("2.25", true)).toBe(2.25);
    expect(parseDelta("-1.555", true)).toBeNull();
    expect(parseDelta("1.555", true)).toBeNull();
    expect(parseDelta("9007199254740993", true)).toBeNull();
    expect(parseDelta("-9007199254740993", true)).toBeNull();
    expect(parseDelta("abc", true)).toBeNull();
    expect(parseDelta("-", true)).toBeNull();
    expect(parseDelta("-1.5")).toBeNull();
  });

  it("seeds the automatic inset deduction as a valid −1.5 cm allowance", () => {
    const panel = flaggedMesh();
    const draft = draftFor(panel);
    expect(draft.widthDelta).toBe("-1.5");
    expect(draft.heightDelta).toBe("-1.5");
    const state = evaluateRow(panel, draft);
    expect(state.errors).toEqual([]);
    expect(state.widthDeltaInvalid).toBe(false);
    expect(state.heightDeltaInvalid).toBe(false);
    expect(state.widthDeltaCm).toBe(-1.5);
    expect(state.heightDeltaCm).toBe(-1.5);
  });

  it("syncs a manual decimal delta to the manufacturing size in both directions", () => {
    const panel = flaggedMesh();
    const smaller = syncDraft(panel, draftFor(panel), { widthDelta: "-2.25" });
    expect(smaller.width).toBe("182.75");

    const larger = syncDraft(panel, draftFor(panel), { widthDelta: "1.5" });
    expect(larger.width).toBe("186.5");

    const fromSize = syncDraft(panel, draftFor(panel), { width: "182.75" });
    expect(fromSize.widthDelta).toBe("-2.25");
  });

  it("syncs a manual decimal height delta to the manufacturing height", () => {
    const panel = flaggedMesh();
    const out = syncDraft(panel, draftFor(panel), { heightDelta: "-2.25" });
    expect(out.height).toBe("127.75");
    const back = syncDraft(panel, draftFor(panel), { height: "127.75" });
    expect(back.heightDelta).toBe("-2.25");
  });

  it("accepts a manual two-decimal adjustment without an error", () => {
    const panel = flaggedMesh();
    const state = evaluateRow(
      panel,
      syncDraft(panel, draftFor(panel), { widthDelta: "-2.25" }),
    );
    expect(state.errors).toEqual([]);
    expect(state.widthCm).toBe(182.75);
    expect(state.widthDeltaCm).toBe(-2.25);
    expect(state.widthOverridden).toBe(true);
  });

  it("rejects more than two decimal places with decimal-specific copy on flagged mesh", () => {
    const panel = flaggedMesh();
    const state = evaluateRow(panel, { ...draftFor(panel), widthDelta: "-1.555" });
    expect(state.widthDeltaInvalid).toBe(true);
    expect(state.errors).toContain(
      "The width allowance must be a number of centimetres with up to 2 decimal places.",
    );
  });

  it("preserves whole-centimetre validation and copy on legacy mesh and other lines", () => {
    for (const legacy of [
      flaggedMesh({ meshPoEnabled: false }),
      line(),
    ]) {
      const state = evaluateRow(legacy, { ...draftFor(legacy), widthDelta: "-1.5" });
      expect(state.widthDeltaInvalid).toBe(true);
      expect(state.errors).toContain(
        "The width allowance must be a whole number of centimetres.",
      );
    }
  });

  it("colours decimal allowances by sign", () => {
    expect(deltaTone("-1.5", true)).toMatch(/rose/);
    expect(deltaTone("1.5", true)).toMatch(/emerald/);
    expect(deltaTone("0", true)).not.toMatch(/rose|emerald/);
  });

  it("keeps signed allowance inputs on text mode and unsigned sizes on decimal mode", () => {
    const renderRow = (reconLine: ReconLine) => {
      const draft = draftFor(reconLine);
      return renderToStaticMarkup(
        ReconciliationRow({
          line: reconLine,
          roomLabel: "Balcony",
          draft,
          state: evaluateRow(reconLine, draft),
          disabled: false,
          onChange: () => undefined,
          onReset: () => undefined,
        }),
      );
    };

    for (const html of [
      renderRow(flaggedMesh()),
      renderRow(flaggedMesh({ meshPoEnabled: false })),
      renderRow(line()),
    ]) {
      expect(html).toMatch(
        /<input(?=[^>]*id="line-1-width-delta")(?=[^>]*inputmode="text")/i,
      );
      expect(html).toMatch(
        /<input(?=[^>]*id="line-1-height-delta")(?=[^>]*inputmode="text")/i,
      );
      expect(html).toMatch(
        /<input(?=[^>]*id="line-1-width")(?=[^>]*inputmode="decimal")/i,
      );
      expect(html).toMatch(
        /<input(?=[^>]*id="line-1-height")(?=[^>]*inputmode="decimal")/i,
      );
    }
  });
});

describe("Phase 19 inset captions", () => {
  const captioned = (over: Partial<ReconLine> = {}): ReconLine =>
    line({
      kind: "mesh_panel",
      meshPoEnabled: true,
      hasInsetHorizontal: true,
      hasInsetVertical: false,
      insetDeductionCm: 1.5,
      ...over,
    });

  it("shows the horizontal caption with the actual configured deduction", () => {
    expect(insetCaptionForAxis(captioned(), "width")).toBe(
      "Includes inset left & right (−1.5 cm)",
    );
    expect(insetCaptionForAxis(captioned({ insetDeductionCm: 2.25 }), "width")).toBe(
      "Includes inset left & right (−2.25 cm)",
    );
  });

  it("shows the vertical caption only when the vertical inset is flagged", () => {
    expect(insetCaptionForAxis(captioned(), "height")).toBeNull();
    expect(insetCaptionForAxis(captioned({ hasInsetVertical: true }), "height")).toBe(
      "Includes inset top & bottom (−1.5 cm)",
    );
  });

  it("shows no caption on legacy mesh, non-mesh lines, or a missing setting", () => {
    expect(insetCaptionForAxis(captioned({ meshPoEnabled: false }), "width")).toBeNull();
    expect(insetCaptionForAxis(line(), "width")).toBeNull();
    expect(insetCaptionForAxis(captioned({ insetDeductionCm: null }), "width")).toBeNull();
  });

  it("hides the caption while its axis is overridden and restores it at the computed draft", () => {
    const panel = captioned({
      sourceWidthCm: 185,
      mfgWidthCm: 183.5,
    });
    expect(visibleInsetCaption(panel, "width", false)).toBe(
      "Includes inset left & right (−1.5 cm)",
    );
    expect(visibleInsetCaption(panel, "width", true)).toBeNull();

    const adjusted = evaluateRow(
      panel,
      syncDraft(panel, draftFor(panel), { widthDelta: "-2" }),
    );
    expect(adjusted.widthOverridden).toBe(true);
    expect(visibleInsetCaption(panel, "width", adjusted.widthOverridden)).toBeNull();

    const reset = evaluateRow(panel, draftFor(panel));
    expect(reset.widthOverridden).toBe(false);
    expect(visibleInsetCaption(panel, "width", reset.widthOverridden)).toBe(
      "Includes inset left & right (−1.5 cm)",
    );
  });
});

describe("track-only rail — width-only confirm", () => {
  // A rail has no fabric panel to cut: no measured height, no manufacturing
  // height. The height column is absent, not invalid.
  const rail = line({
    trackOnly: true,
    description: "Track only — double track",
    sourceWidthCm: 300,
    sourceHeightCm: null,
    mfgWidthCm: 298,
    mfgHeightCm: null,
  });

  it("seeds a blank height and evaluates clean on width alone", () => {
    expect(draftFor(rail)).toMatchObject({ width: "298", height: "", heightDelta: "" });
    const s = evaluateRow(rail, draftFor(rail));
    expect(s.errors).toEqual([]);
    expect(s.widthCm).toBe(298);
    expect(s.heightCm).toBeNull();
  });

  it("cannot flag a height override or error — there is no height axis", () => {
    const s = evaluateRow(rail, { ...draftFor(rail), height: "250" });
    expect(s.heightOverridden).toBe(false);
    expect(s.heightDeltaInvalid).toBe(false);
    expect(s.errors).toEqual([]);
  });

  it("still reconciles the width like any other line", () => {
    const s = evaluateRow(rail, syncDraft(rail, draftFor(rail), { widthDelta: "-10" }));
    expect(s.widthCm).toBe(290);
    expect(s.widthOverridden).toBe(true);
    expect(s.errors).toEqual([]);
  });
});
