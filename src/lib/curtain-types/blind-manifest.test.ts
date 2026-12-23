import { describe, expect, it } from "vitest";

import {
  BLIND_CATALOGUE,
  BLIND_GROUPS,
  blindCanonicalDisplayLabel,
  blindCatalogueOrdinal,
  blindOptionDisplayLabel,
  blindProcurementLabel,
  CEDAR_SPECIAL_ALIASES,
  compareBlindCatalogueRows,
} from "./blind-manifest";
import { CURTAIN_CATALOGUE } from "./manifest";

describe("blind catalogue manifest", () => {
  it("contains 467 rows in the 12 supplied groups", () => {
    expect(BLIND_GROUPS).toHaveLength(12);
    expect(BLIND_CATALOGUE).toHaveLength(467);
  });

  it("keeps the supplied Roller codes in catalogue order", () => {
    const roller = BLIND_CATALOGUE.filter((entry) => entry.groupKey === "roller");
    expect(roller.map((entry) => entry.label)).toEqual([
      "1077-1", "1077-2", "1077-3", "1077-4", "1078-1", "1078-2", "1078-3",
      "1079-1", "1079-2", "1079-3", "1079-4", "1079-5", "1079-6",
      "1079-8", "1079-9", "1079-11", "1079-12", "1079-13",
      "1080-1", "1080-2", "1080-3", "1080-4", "1080-5", "1080-6", "1080-7",
      "1080-8", "1080-9", "1080-10", "1080-11", "1080-12", "1080-13", "1080-14",
      "1081-1", "1081-2", "1081-3", "1084-1", "1084-2", "1084-3", "1084-4",
      "1085-1", "1085-4", "1086-1", "1086-2", "1086-3", "1086-4", "1086-5", "1086-6",
      "2232-1", "2232-2", "2232-3",
    ]);
  });

  it("keeps every group's supplied product count and contiguous order", () => {
    const counts = new Map<string, number>();
    for (const entry of BLIND_CATALOGUE) {
      counts.set(entry.groupKey, (counts.get(entry.groupKey) ?? 0) + 1);
    }
    expect(Object.fromEntries(counts)).toEqual({
      "venetian-maple-vb-polymer-2-5cm": 92,
      "venetian-maple-vb-polymer-3-5cm": 42,
      "venetian-maple-vb-polymer-5-0cm": 15,
      "venetian-cedar-vb-wood": 42,
      roller: 50,
      combi: 67,
      "roman-day-essential": 26,
      "roman-day-signature": 27,
      "roman-day-zen": 30,
      "roman-night-performance": 16,
      "roman-night-signature": 33,
      "roman-night-ultimate": 27,
    });
    expect(BLIND_CATALOGUE.map((entry) => entry.order)).toEqual(
      BLIND_CATALOGUE.map((_, index) => index),
    );
    expect(new Set(BLIND_CATALOGUE.map((entry) => `${entry.groupKey}\0${entry.label}`)).size).toBe(
      BLIND_CATALOGUE.length,
    );
  });

  it("retains exactly the 24 shared YH25 labels as distinct entries in both sizes", () => {
    const small = BLIND_CATALOGUE.filter((entry) => entry.groupKey === "venetian-maple-vb-polymer-2-5cm").map((entry) => entry.label);
    const medium = BLIND_CATALOGUE.filter((entry) => entry.groupKey === "venetian-maple-vb-polymer-3-5cm").map((entry) => entry.label);
    const shared = medium.filter((label) => small.includes(label));
    expect(shared).toHaveLength(24);
    expect(shared[0]).toBe("YH25-S601");
    expect(shared.at(-1)).toBe("YH25-S93013");
    expect(new Set(shared).size).toBe(24);
  });

  it("keeps both YH35-S503 and the corrected YH35-厂503 at their exact positions", () => {
    const medium = BLIND_CATALOGUE.filter(
      (entry) => entry.groupKey === "venetian-maple-vb-polymer-3-5cm",
    ).map((entry) => entry.label);
    expect(medium[36]).toBe("YH35-S503");
    expect(medium[40]).toBe("YH35-厂503");
    expect(medium[41]).toBe("YH35-厂509");
    expect(medium.filter((label) => label === "YH35-S503")).toHaveLength(1);
    expect(medium.filter((label) => label === "YH35-厂503")).toHaveLength(1);
  });

  it("reuses Roman product codes/pages/order exactly from the curtain manifest", () => {
    const cases: [string, string][] = [
      ["roman-day-essential", "Essential (Day)"],
      ["roman-day-signature", "Signature (day)"],
      ["roman-day-zen", "Zen (day)"],
      ["roman-night-performance", "Performance"],
      ["roman-night-signature", "Signature"],
      ["roman-night-ultimate", "Ultimate"],
    ];
    for (const [groupKey, curtainSeries] of cases) {
      const blindRows = BLIND_CATALOGUE.filter((entry) => entry.groupKey === groupKey).map(
        ({ label, page }) => ({ label, page }),
      );
      const curtainRows = CURTAIN_CATALOGUE.filter((entry) => entry.series === curtainSeries).map(
        ({ label, page }) => ({ label, page }),
      );
      expect(blindRows).toEqual(curtainRows);
    }
  });

  it("keeps display ordinals independent from stable series_index values", () => {
    expect(blindCatalogueOrdinal("roller", "1077-1")).toBe(1);
    expect(blindCatalogueOrdinal("roller", "2232-3")).toBe(50);
    expect(blindCatalogueOrdinal("venetian-cedar-vb-wood", "807")).toBe(42);
  });

  it("bounds Cedar aliases to explicit row-id plus full legacy label pairs", () => {
    expect(Object.keys(CEDAR_SPECIAL_ALIASES).sort()).toEqual([
      "087",
      "302-1",
      "302-2",
      "307",
      "307-2",
      "316",
      "591",
      "807",
    ]);
    expect(CEDAR_SPECIAL_ALIASES["391"]).toBeUndefined();
    expect(CEDAR_SPECIAL_ALIASES["302-2"].legacyLabel).toBe("302-2木纹实木百叶窗");
  });

  it("orders all eight aliased Cedar rows and exact Wood 391 by canonical user order", () => {
    const rows = [
      // Deliberately shuffled raw historical rows. The comparator input is the
      // bounded canonical display label, while the raw DB label remains unchanged.
      ...Object.entries(CEDAR_SPECIAL_ALIASES).map(([canonical, alias]) => ({
        id: alias.rowId,
        canonical,
        raw: alias.legacyLabel,
      })),
      {
        id: "b6e2fc82-66bf-4fd7-9f22-cd00351ee669",
        canonical: "391",
        raw: "391",
      },
    ].reverse();
    const sorted = [...rows].sort((a, b) =>
      compareBlindCatalogueRows(
        {
          groupKey: "venetian-cedar-vb-wood",
          seriesName: null,
          seriesIndex: null,
          label: blindCanonicalDisplayLabel({ id: a.id, label: a.raw }),
        },
        {
          groupKey: "venetian-cedar-vb-wood",
          seriesName: null,
          seriesIndex: null,
          label: blindCanonicalDisplayLabel({ id: b.id, label: b.raw }),
        },
      ),
    );
    expect(sorted.map((row) => row.canonical)).toEqual([
      "302-2",
      "087",
      "307-2",
      "391",
      "302-1",
      "307",
      "316",
      "591",
      "807",
    ]);
  });

  it("renders Roman picker labels as canonical code plus sample-book page", () => {
    expect(blindOptionDisplayLabel({ label: "155333-02", page: "P34" })).toBe(
      "155333-02 P34",
    );
    expect(blindOptionDisplayLabel({ label: "世无双-1木棉白", page: null })).toBe(
      "世无双-1木棉白",
    );
  });

  it("adds size only when a bare procurement code is ambiguous", () => {
    expect(
      blindProcurementLabel({
        groupKey: "venetian-maple-vb-polymer-3-5cm",
        label: "YH25-S601",
      }),
    ).toBe("YH25-S601 (3.5cm)");
    expect(
      blindProcurementLabel({ groupKey: "roller", label: "1077-1" }),
    ).toBe("1077-1");
  });
});
