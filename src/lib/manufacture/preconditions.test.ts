import { describe, expect, it } from "vitest";

import type { AllowanceBook } from "./allowance";
import type { ManufactureLine } from "./load";
import {
  checkConfirmPreconditions,
  type LineOverride,
  type OverrideMap,
} from "./preconditions";

const BOOK: AllowanceBook = {
  curtain: { widthDeltaCm: -2, heightDeltaCm: -4 },
  blind: { widthDeltaCm: -1, heightDeltaCm: -1 },
  mesh: { widthDeltaCm: 0, heightDeltaCm: 0 },
};

function line(over: Partial<ManufactureLine> = {}): ManufactureLine {
  return {
    lineId: "line-1",
    kind: "window",
    roomLabel: "Living Room",
    roomPosition: 1,
    position: 1,
    line: "curtain",
    description: "Series A #3 — 3021-15",
    widthCm: 200,
    heightCm: 260,
    draw: null,
    sFold: false,
    curtainHeightPreference: null,
    ...over,
  };
}

function overrides(entries: [string, LineOverride][] = []): OverrideMap {
  return new Map(entries);
}

describe("checkConfirmPreconditions", () => {
  it("accepts a well-formed order", () => {
    expect(
      checkConfirmPreconditions([line()], BOOK, "deposit_received", overrides()),
    ).toEqual({ ok: true });
  });

  it("accepts an editable PO split that matches the manufacturing width", () => {
    expect(checkConfirmPreconditions(
      [line({ widthCm: 257, splitLeftCm: 138, splitRightCm: 119 })],
      BOOK,
      "deposit_received",
      overrides([["line-1", { mfgSplitLeftCm: 140, mfgSplitRightCm: 115 }]]),
    )).toEqual({ ok: true });
  });

  it("refuses a PO split that does not match the manufacturing width", () => {
    const result = checkConfirmPreconditions(
      [line({ widthCm: 257, splitLeftCm: 138, splitRightCm: 119 })],
      BOOK,
      "deposit_received",
      overrides([["line-1", { mfgSplitLeftCm: 140, mfgSplitRightCm: 118 }]]),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join(" ")).toContain("must add up to its 255 cm");
  });

  it("refuses a status other than deposit_received, naming the current one", () => {
    const result = checkConfirmPreconditions(
      [line()],
      BOOK,
      "order_recorded",
      overrides(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join(" ")).toContain("Order Recorded");
  });

  // Null is UNCONFIGURED, not zero. Confirming against it would silently
  // manufacture at the measured size.
  it("refuses a line whose allowance is unconfigured, naming which line", () => {
    const result = checkConfirmPreconditions(
      [line({ line: "blind" })],
      { ...BOOK, blind: null },
      "deposit_received",
      overrides(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join(" ")).toMatch(/blind allowance/i);
  });

  it("refuses a line with no measured width, naming the room and position", () => {
    const result = checkConfirmPreconditions(
      [line({ widthCm: null, roomLabel: "Master Bedroom", position: 2 })],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const joined = result.reasons.join(" ");
    expect(joined).toContain("Master Bedroom");
    // position 2 in the database is "Window 3" on screen. The message has to
    // match what the reader is looking at, not the storage index.
    expect(joined).toContain("Window 3");
  });

  it("refuses a line whose measured height is zero", () => {
    const result = checkConfirmPreconditions(
      [line({ heightCm: 0 })],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(result.ok).toBe(false);
  });

  it("refuses a computed dimension of zero or less when nothing is overridden", () => {
    const result = checkConfirmPreconditions(
      [line({ widthCm: 2 })],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons).toHaveLength(1);
  });

  // The whole point of an override: a human has looked at the impossible
  // number and said what to build instead.
  it("accepts an impossible computed dimension when an override with a reason fixes it", () => {
    const result = checkConfirmPreconditions(
      [line({ widthCm: 2 })],
      BOOK,
      "deposit_received",
      overrides([
        [
          "line-1",
          { overrideWidthCm: 180, overrideReason: "Vendor confirmed 180cm" },
        ],
      ]),
    );
    expect(result).toEqual({ ok: true });
  });

  it("still refuses when the override leaves the other dimension impossible", () => {
    const result = checkConfirmPreconditions(
      [line({ widthCm: 2, heightCm: 3 })],
      BOOK,
      "deposit_received",
      overrides([
        [
          "line-1",
          { overrideWidthCm: 180, overrideReason: "Vendor confirmed 180cm" },
        ],
      ]),
    );
    expect(result.ok).toBe(false);
  });

  // A reason is optional now that the allowance is editable per line, so an
  // adjustment without one is a normal, buildable order — not an error.
  it("accepts an override with no reason", () => {
    const result = checkConfirmPreconditions(
      [line()],
      BOOK,
      "deposit_received",
      overrides([["line-1", { overrideWidthCm: 180 }]]),
    );
    expect(result.ok).toBe(true);
  });

  // Fixing one problem at a time, with a round trip to the server between
  // each, is a miserable way to correct an order.
  it("reports every failing reason, not just the first", () => {
    const result = checkConfirmPreconditions(
      [
        line({ lineId: "line-1", widthCm: null }),
        line({ lineId: "line-2", line: "blind", position: 2 }),
      ],
      { ...BOOK, blind: null },
      "deposit_received",
      overrides(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons).toHaveLength(2);
  });

  it("accepts a line whose saved drop replaces the configured height allowance", () => {
    // heightCm 4 + configured −4 would be 0 — unbuildable. With the "sweep"
    // drop the height delta is 0, so the line is fine. The preference
    // replaces the allowance; it never stacks with it.
    const result = checkConfirmPreconditions(
      [line({ heightCm: 4, curtainHeightPreference: "sweep" })],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(result).toEqual({ ok: true });
  });

  it("still refuses a saved drop that leaves an unbuildable height", () => {
    const result = checkConfirmPreconditions(
      [line({ heightCm: 3, curtainHeightPreference: "default" })],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(result.ok).toBe(false);
  });

  it("keeps a null preference on the configured allowance — no silent change to legacy windows", () => {
    // heightCm 4 + configured −4 = 0 on a legacy (null-preference) window,
    // but the same window is buildable on "sweep" — the two differ, which is
    // the point: null must not behave like a preference.
    const legacy = checkConfirmPreconditions(
      [line({ heightCm: 4 })],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(legacy.ok).toBe(false);
  });

  it("names a mesh panel as a panel, not a window", () => {
    const result = checkConfirmPreconditions(
      [
        line({
          kind: "mesh_panel",
          line: "mesh",
          widthCm: null,
          roomLabel: "Balcony",
          position: 3,
        }),
      ],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join(" ")).toMatch(/Balcony Panel 4/);
  });

  it("names a mesh panel by its window name when the consultant gave one", () => {
    const result = checkConfirmPreconditions(
      [
        line({
          kind: "mesh_panel",
          line: "mesh",
          widthCm: null,
          roomLabel: "Balcony",
          position: 3,
          windowName: "Window 2 (bigger window)",
        }),
      ],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join(" ")).toMatch(/Balcony Window 2 \(bigger window\)/);
    expect(result.reasons.join(" ")).not.toMatch(/Panel 4/);
  });
});

describe("checkConfirmPreconditions — mesh draw rules", () => {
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
    max: {
      name: "MaxGuard",
      doubleDrawDynamicEnabled: true,
      doubleDrawMinSurchargeBps: 1000,
      doubleDrawMarginStepBps: 100,
      singleDrawMaxCm: 300,
      doubleDrawMaxCm: 600,
      overLimitAction: "warn" as const,
      allowsSlidingDoor: true,
      allowsLShape: true,
    },
  };

  const mesh = (over: Partial<ManufactureLine> = {}): ManufactureLine =>
    line({
      kind: "mesh_panel",
      line: "mesh",
      widthCm: 149,
      heightCm: 240,
      meshCategoryId: "air",
      meshDraw: "Single Left",
      openingType: "window",
      isLShape: false,
      drawRulesExempt: false,
      ...over,
    });

  it("blocks confirm when the manufacturing width override takes a non-exempt AirGuard panel over 150 cm", () => {
    const result = checkConfirmPreconditions(
      [mesh()],
      BOOK,
      "deposit_received",
      overrides([["line-1", { overrideWidthCm: 151 }]]),
      rules,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join(" ")).toContain(
      "AirGuard single draw is max 1.5 m — this is 1.51 m.",
    );
  });

  it("lets the same over-limit width confirm on an exempt grandfathered panel", () => {
    expect(
      checkConfirmPreconditions(
        [mesh({ drawRulesExempt: true })],
        BOOK,
        "deposit_received",
        overrides([["line-1", { overrideWidthCm: 151 }]]),
        rules,
      ),
    ).toEqual({ ok: true });
  });

  it("uses the scaled manufacturing split for the leaf check, without requiring a PO split", () => {
    const result = checkConfirmPreconditions(
      [
        mesh({
          widthCm: 225,
          meshDraw: "Double",
          meshSplitLeftCm: 150,
          meshSplitRightCm: 75,
        }),
      ],
      BOOK,
      "deposit_received",
      overrides([["line-1", { overrideWidthCm: 240 }]]),
      rules,
    );
    expect(result).toEqual({
      ok: false,
      reasons: [
        "Living Room Panel 2: Left leaf 1.60 m is over the 1.5 m leaf max.",
      ],
    });
  });

  it("does not block a warn category over its priced range", () => {
    expect(
      checkConfirmPreconditions(
        [mesh({ meshCategoryId: "max", widthCm: 350 })],
        BOOK,
        "deposit_received",
        overrides(),
        rules,
      ),
    ).toEqual({ ok: true });
  });
});

describe("checkConfirmPreconditions — track-only rails", () => {
  it("confirms a rail on width alone — no fabric panel means no height to require", () => {
    expect(
      checkConfirmPreconditions(
        [
          line({
            trackOnly: true,
            windowName: "Balcony",
            heightCm: null,
            description: "Track only — double track",
          }),
        ],
        BOOK,
        "deposit_received",
        overrides(),
      ),
    ).toEqual({ ok: true });
  });

  it("names a missing-width rail by its window label, not a positional fallback", () => {
    const result = checkConfirmPreconditions(
      [
        line({
          trackOnly: true,
          windowName: "Balcony",
          widthCm: null,
          heightCm: null,
        }),
      ],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join(" ")).toContain("Living Room Balcony");
  });

  it("refuses a rail whose width works out to nothing after the allowance", () => {
    // Curtain widthDelta is −2: a 2 cm source cuts to a 0 cm rail.
    const result = checkConfirmPreconditions(
      [line({ trackOnly: true, widthCm: 2, heightCm: null })],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join(" ")).toContain("buildable rail");
  });

  it("accepts a width override on a rail — the cut width is what the vendor needs", () => {
    const result = checkConfirmPreconditions(
      [line({ trackOnly: true, widthCm: 2, heightCm: null })],
      BOOK,
      "deposit_received",
      overrides([["line-1", { overrideWidthCm: 298 }]]),
    );
    expect(result).toEqual({ ok: true });
  });

  it("ignores a stray curtain drop on a rail — no fabric means no deduction", () => {
    // A saved drop only ever reaches manufacturing through effectiveAllowance
    // on a covered line. A rail short-circuits to its width before that path,
    // so a stale value must neither gate nor move the confirmation.
    const result = checkConfirmPreconditions(
      [
        line({
          trackOnly: true,
          curtainHeightPreference: "more_sweep",
          heightCm: null,
        }),
      ],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(result).toEqual({ ok: true });
  });
});
