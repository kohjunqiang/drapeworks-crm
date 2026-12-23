import { describe, expect, it } from "vitest";

import {
  blindGroupOptions,
  blindOptionGroupKey,
  blindProductsForGroup,
  blindSelectionCompatibleWithGroup,
  effectiveBlindGroupField,
  shouldClearBlindProductOnGroupChange,
  type BlindSelectableOption,
} from "./blind-selection";

function option(over: Partial<BlindSelectableOption> & Pick<BlindSelectableOption, "id">): BlindSelectableOption {
  return {
    catalogueGroupKey: null,
    seriesId: null,
    seriesName: null,
    isActive: true,
    ...over,
  };
}

describe("blind series-first selection", () => {
  const options = [
    option({ id: "small", catalogueGroupKey: "venetian-maple-vb-polymer-2-5cm", catalogueGroupLabel: "Venetian — Maple VB Polymer 2.5cm" }),
    option({ id: "medium", catalogueGroupKey: "venetian-maple-vb-polymer-3-5cm", catalogueGroupLabel: "Venetian — Maple VB Polymer 3.5cm" }),
    option({ id: "legacy", seriesId: "legacy-pricing", seriesName: "Roller Blind" }),
    option({ id: "dead", catalogueGroupKey: "combi", catalogueGroupLabel: "Combi", isActive: false }),
  ];

  it("isolates a new catalogue group even when it shares pricing", () => {
    const added = option({
      id: "new-blind",
      catalogueGroupKey: "new",
      catalogueGroupLabel: "New blinds",
      seriesId: "legacy-pricing",
    });
    const all = [...options, added];
    expect(blindGroupOptions(all, undefined)).toContainEqual({ value: "new", label: "New blinds" });
    expect(blindProductsForGroup(all, "new", undefined)).toEqual([added]);
    expect(shouldClearBlindProductOnGroupChange(added, "legacy-series:legacy-pricing", added.id)).toBe(true);
  });

  it("keeps canonical and legacy groups distinct", () => {
    expect(blindGroupOptions(options, undefined)).toEqual([
      { value: "venetian-maple-vb-polymer-2-5cm", label: "Venetian — Maple VB Polymer 2.5cm" },
      { value: "venetian-maple-vb-polymer-3-5cm", label: "Venetian — Maple VB Polymer 3.5cm" },
      { value: "legacy-series:legacy-pricing", label: "Roller Blind" },
    ]);
  });

  it("shares no product across groups even when labels are shared", () => {
    const shared = [
      option({ id: "shared-25", catalogueGroupKey: "venetian-maple-vb-polymer-2-5cm" }),
      option({ id: "shared-35", catalogueGroupKey: "venetian-maple-vb-polymer-3-5cm" }),
    ];
    expect(blindProductsForGroup(shared, "venetian-maple-vb-polymer-2-5cm", undefined).map((o) => o.id)).toEqual(["shared-25"]);
    expect(blindProductsForGroup(shared, "venetian-maple-vb-polymer-3-5cm", undefined).map((o) => o.id)).toEqual(["shared-35"]);
    expect(blindSelectionCompatibleWithGroup(shared[0], "venetian-maple-vb-polymer-3-5cm")).toBe(false);
  });

  it("retains the window's own discontinued selection in only its group", () => {
    expect(blindGroupOptions(options, "dead")).toContainEqual({ value: "combi", label: "Combi" });
    expect(blindProductsForGroup(options, "combi", "dead").map((o) => o.id)).toEqual(["dead"]);
    expect(blindProductsForGroup(options, "roller", "dead")).toEqual([]);
  });

  it("derives an empty legacy field from the selected product but never overrides an explicit choice", () => {
    const legacy = options[2];
    expect(blindOptionGroupKey(legacy)).toBe("legacy-series:legacy-pricing");
    expect(effectiveBlindGroupField("", blindOptionGroupKey(legacy))).toBe("legacy-series:legacy-pricing");
    expect(effectiveBlindGroupField("combi", blindOptionGroupKey(legacy))).toBe("combi");
  });

  it("always clears on None and clears an unresolved stored id on a group switch", () => {
    const selected = options[0];
    expect(shouldClearBlindProductOnGroupChange(selected, "", selected.id)).toBe(true);
    expect(shouldClearBlindProductOnGroupChange(undefined, "combi", "missing-id")).toBe(true);
    expect(shouldClearBlindProductOnGroupChange(undefined, "combi", undefined)).toBe(false);
    expect(
      shouldClearBlindProductOnGroupChange(
        selected,
        "venetian-maple-vb-polymer-2-5cm",
        selected.id,
      ),
    ).toBe(false);
  });
});
