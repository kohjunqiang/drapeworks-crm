import { describe, expect, it } from "vitest";

import {
  catalogueOrder,
  catalogueOrdinal,
  compareCatalogueRows,
  CURTAIN_CATALOGUE,
  friendlySeriesName,
} from "./manifest";

const bySeries = (series: string) =>
  CURTAIN_CATALOGUE.filter((e) => e.series === series);

describe("CURTAIN_CATALOGUE manifest", () => {
  it("holds the supplied per-series counts", () => {
    // NOTE: the supplied list contains 94 Night + 83 Day = 177 rows. The
    // handoff text states 104 Night / 187 total — the discrepancy is
    // reported to the orchestrator; these assertions pin the actual data.
    expect(bySeries("Essential").length).toBe(18);
    expect(bySeries("Performance").length).toBe(16);
    expect(bySeries("Signature").length).toBe(33);
    expect(bySeries("Ultimate").length).toBe(27);
    expect(bySeries("Essential (Day)").length).toBe(26);
    expect(bySeries("Signature (day)").length).toBe(27);
    expect(bySeries("Zen (day)").length).toBe(30);
    expect(
      CURTAIN_CATALOGUE.filter((e) => e.category === "Night").length,
    ).toBe(94);
    expect(
      CURTAIN_CATALOGUE.filter((e) => e.category === "Day").length,
    ).toBe(83);
    expect(CURTAIN_CATALOGUE.length).toBe(177);
  });

  it("has unique category+series+label keys", () => {
    const keys = CURTAIN_CATALOGUE.map(
      (e) => `${e.category} ${e.series} ${e.label}`,
    );
    expect(new Set(keys).size).toBe(CURTAIN_CATALOGUE.length);
  });

  it("splits the trailing Pxx page off Day rows, code preserved verbatim", () => {
    const zen = bySeries("Zen (day)");
    const entry = zen.find((e) => e.label === "285233-01");
    expect(entry?.page).toBe("P25");
    const discontinued = zen.find((e) => e.label === "285223-01");
    expect(discontinued).toBeUndefined();
    for (const e of CURTAIN_CATALOGUE.filter((x) => x.category === "Day")) {
      expect(e.page).toMatch(/^P\d+$/);
      expect(e.label).not.toMatch(/\sP\d+$/);
    }
  });

  it("keeps Night labels verbatim, internal spaces included", () => {
    expect(
      bySeries("Essential")[0].label,
    ).toBe("常青籐-1 轻经茉莉");
    expect(
      bySeries("Ultimate").find((e) => e.label.startsWith("173-2"))?.label,
    ).toBe("173-2 灰棕");
  });

  it("orders 104-11/104-12 before 104-8 exactly as supplied", () => {
    const ultimate = bySeries("Ultimate");
    const idx = (label: string) =>
      ultimate.findIndex((e) => e.label === label);
    expect(idx("104-11")).toBeLessThan(idx("104-8"));
    expect(idx("104-12")).toBeLessThan(idx("104-8"));
    expect(idx("104-8")).toBeLessThan(idx("104-9"));
  });

  it("preserves the Signature interleaved sequence", () => {
    const signature = bySeries("Signature").map((e) => e.label);
    expect(signature.slice(0, 6)).toEqual([
      "1288-3",
      "1288-5",
      "1288-6",
      "1288-7",
      "1288-8",
      "1288-9",
    ]);
    expect(signature.indexOf("154-1")).toBeLessThan(
      signature.indexOf("1288-10"),
    );
    expect(signature.indexOf("163-5")).toBeLessThan(
      signature.indexOf("1288-10"),
    );
    expect(signature.slice(-4)).toEqual(["163-6", "163-7", "163-8", "163-9"]);
  });
});

describe("catalogueOrdinal", () => {
  it("numbers each series 1..N in the supplied display order", () => {
    // Ultimate's supplied order puts 104-11/12 ahead of 104-8..10.
    expect(catalogueOrdinal("Night", "Ultimate", "104-1")).toBe(1);
    expect(catalogueOrdinal("Night", "Ultimate", "104-11")).toBe(8);
    expect(catalogueOrdinal("Night", "Ultimate", "104-12")).toBe(9);
    expect(catalogueOrdinal("Night", "Ultimate", "104-8")).toBe(10);
    expect(catalogueOrdinal("Night", "Ultimate", "173-12 栗茶")).toBe(27);
    expect(catalogueOrdinal("Night", "Signature", "1288-3")).toBe(1);
    expect(catalogueOrdinal("Day", "Essential (Day)", "155333-02")).toBe(1);
    expect(catalogueOrdinal("Day", "Zen (day)", "205290-04")).toBe(30);
  });

  it("returns undefined for rows not in the manifest", () => {
    expect(catalogueOrdinal("Night", "Ultimate", "104-1W")).toBeUndefined();
    expect(catalogueOrdinal("Night", "Signature", "1188-3")).toBeUndefined();
    expect(catalogueOrdinal(null, null, "104-1")).toBeUndefined();
  });
});

describe("catalogueOrder / compareCatalogueRows", () => {
  it("finds manifest positions by exact key only", () => {
    expect(catalogueOrder("Night", "Ultimate", "104-11")).toBeDefined();
    expect(catalogueOrder("Night", "Ultimate", "104-8")).toBeDefined();
    // 163-1W is a different product from 163-1 — never a manifest hit.
    expect(catalogueOrder("Night", "Signature", "163-1W")).toBeUndefined();
    expect(catalogueOrder("Night", "Signature", "1188-3")).toBeUndefined();
  });

  it("sorts manifest rows by supplied order and appends unknown rows", () => {
    const rows = [
      {
        category: "Night" as const,
        seriesName: "Ultimate",
        seriesIndex: 8,
        label: "104-8",
      },
      {
        category: "Night" as const,
        seriesName: "Ultimate",
        seriesIndex: 99,
        label: "999-1", // not in manifest
      },
      {
        category: "Night" as const,
        seriesName: "Ultimate",
        seriesIndex: 11,
        label: "104-11",
      },
    ];
    rows.sort(compareCatalogueRows);
    expect(rows.map((r) => r.label)).toEqual(["104-11", "104-8", "999-1"]);
  });
});

describe("friendlySeriesName", () => {
  it("strips the Day suffix and leaves Night names alone", () => {
    expect(friendlySeriesName("Essential (Day)")).toBe("Essential");
    expect(friendlySeriesName("Signature (day)")).toBe("Signature");
    expect(friendlySeriesName("Zen (day)")).toBe("Zen");
    expect(friendlySeriesName("Ultimate")).toBe("Ultimate");
  });
});
