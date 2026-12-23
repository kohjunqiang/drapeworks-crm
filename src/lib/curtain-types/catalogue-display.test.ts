import { describe, expect, it } from "vitest";

import { catalogueDisplayRows, catalogueOptionLabel } from "./catalogue-display";

function product(id: string, group: number, position: number | null) {
  return {
    id,
    status: "Active",
    product_line: "curtain",
    series_name: "Pricing",
    series_index: 42,
    label: id,
    page: "P2",
    catalogue_group_key: String(group),
    catalogue_group_label: "Linen",
    catalogue_sort_order: group,
    catalogue_position: position,
    catalogue_display_label: null,
  };
}

describe("catalogue display in admin and consultation", () => {
  it("keeps printed numbers for gaps, archived selections and a partial book", () => {
    const first = product("A", 1, 10);
    const archived = { ...product("B", 1, 15), status: "Archived" };
    const last = product("C", 1, 20);
    const rows = catalogueDisplayRows([last, archived, first]);
    expect(rows.map((row) => row.display_index)).toEqual([10, 15, 20]);
    expect(rows.map(catalogueOptionLabel)).toEqual([
      "Linen #10 · P2 — A",
      "Linen #15 · P2 — B",
      "Linen #20 · P2 — C",
    ]);
    expect(catalogueDisplayRows([last]).map(catalogueOptionLabel)).toEqual([
      "Linen #20 · P2 — C",
    ]);
  });

  it("appends unpositioned curtains by physical series, index and label", () => {
    const rows = catalogueDisplayRows([
      { ...product("Z", 1, null), series_name: "Zen" },
      product("B", 2, null),
      product("A", 2, null),
      { ...product("C", 2, null), series_index: 2 },
      product("later", 3, 1),
      product("first", 1, 20),
    ]);
    expect(rows.map((row) => row.id)).toEqual(["first", "later", "C", "A", "B", "Z"]);
    expect(rows.map((row) => row.display_index)).toEqual([20, 1, 2, 42, 42, 42]);
  });

  it("appends legacy blinds by group after positioned blinds and before curtains", () => {
    const blind = (id: string, group: number, position: number | null) => ({
      ...product(id, group, position),
      product_line: "blind",
    });
    const rows = catalogueDisplayRows([
      blind("A", 2, null),
      product("curtain", 1, 1),
      blind("Z", 1, null),
      { ...blind("raw", 3, 10), catalogue_display_label: "Alias" },
    ]);
    expect(rows.map((row) => row.id)).toEqual(["raw", "Z", "A", "curtain"]);
    expect(catalogueOptionLabel(rows[0])).toBe("Alias P2");
  });
});
