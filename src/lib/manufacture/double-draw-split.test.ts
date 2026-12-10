import { describe, expect, it } from "vitest";

import { mfgConstrainingLeaf } from "./double-draw-split";

describe("mfgConstrainingLeaf", () => {
  it("scales the save-time constraining leaf onto the manufacturing width", () => {
    expect(mfgConstrainingLeaf(225, 240, 150, 75)).toEqual({
      side: "Left",
      widthCm: 160,
    });
  });

  it("treats a missing split as an even pair before scaling", () => {
    expect(mfgConstrainingLeaf(225, 240, null, null)).toEqual({
      side: "Left",
      widthCm: 120,
    });
  });

  it("chooses a mismatched split's complement on the measured opening before scaling", () => {
    expect(mfgConstrainingLeaf(300, 240, 150, 75)).toEqual({
      side: "Left",
      widthCm: 180,
    });
  });
});
