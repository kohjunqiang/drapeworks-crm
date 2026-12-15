import { describe, expect, it } from "vitest";

import { poContentSuffix, poFileName, type PoWindowFlags } from "./file-name";

const flags = (over: Partial<PoWindowFlags> = {}): PoWindowFlags => ({
  day_curtain_type_id: null,
  night_curtain_type_id: null,
  blind_type_id: null,
  ...over,
});

const DAY = flags({ day_curtain_type_id: "ct-day" });
const NIGHT = flags({ night_curtain_type_id: "ct-night" });
const BLIND = flags({ blind_type_id: "ct-blind" });

describe("poFileName", () => {
  it("includes the order customer independently of CUST REF", () => {
    expect(poFileName("100151", "Kenny", "day", "Rising")).toBe(
      "PO-100151-Kenny-Day-Rising.pdf",
    );
  });

  it("makes every segment safe for a Content-Disposition filename", () => {
    expect(poFileName("PO / 52", "Kenny Tan", "night", "Rising (SG)")).toBe(
      "PO-PO-52-Kenny-Tan-Night-Rising-SG.pdf",
    );
  });

  it("appends the order-content suffix after the vendor name", () => {
    expect(poFileName("100151", "Kenny", "day", "Rising", "DN")).toBe(
      "PO-100151-Kenny-Day-Rising-DN.pdf",
    );
  });

  it("leaves the name unchanged when the suffix is empty", () => {
    expect(poFileName("100151", "Kenny", "blind", "Rising", "")).toBe(
      "PO-100151-Kenny-Blinds-Rising.pdf",
    );
  });

  it("prints the mesh category as Mesh", () => {
    expect(poFileName("10142", "Tan", "mesh", "HMER")).toBe(
      "PO-10142-Tan-Mesh-HMER.pdf",
    );
  });
});

describe("poContentSuffix", () => {
  it.each([
    [[DAY], "D"],
    [[NIGHT], "N"],
    [[BLIND], "B"],
    [[DAY, NIGHT], "DN"],
    [[DAY, BLIND], "DB"],
    [[NIGHT, BLIND], "NB"],
    [[DAY, NIGHT, BLIND], "DNB"],
  ])("flags %j produce %s", (windows, expected) => {
    expect(poContentSuffix(windows)).toBe(expected);
  });

  it("keeps DNB order regardless of window order or duplicates", () => {
    expect(poContentSuffix([BLIND, NIGHT, DAY, BLIND, NIGHT])).toBe("DNB");
  });

  it("reads a day+night pair on a single window as both letters", () => {
    expect(
      poContentSuffix([
        flags({ day_curtain_type_id: "ct-day", night_curtain_type_id: "ct-night" }),
      ]),
    ).toBe("DN");
  });

  it("omits the suffix when no window carries a covering", () => {
    expect(poContentSuffix([flags(), flags()])).toBe("");
    expect(poContentSuffix([])).toBe("");
  });
});
