import { describe, expect, it } from "vitest";

import { BLIND_CATALOGUE, CEDAR_SPECIAL_ALIASES } from "./blind-manifest";
import {
  BLIND_SERIES_NAMES,
  blindCatalogueVerificationProblems,
  planBlindCatalogueReconcile,
  type ExistingBlindSeriesRow,
  type ExistingBlindTypeRow,
} from "./blind-reconcile";

const series = Object.values(BLIND_SERIES_NAMES).map((name, index): ExistingBlindSeriesRow => ({
  id: `series-${index}`,
  name,
  productLine: "blind",
  isActive: name !== BLIND_SERIES_NAMES.newVenetian,
}));
const idOf = (name: string) => series.find((row) => row.name === name)!.id;

function row(over: Partial<ExistingBlindTypeRow> & Pick<ExistingBlindTypeRow, "id" | "label">): ExistingBlindTypeRow {
  return {
    status: "Active",
    seriesId: null,
    seriesIndex: null,
    page: null,
    catalogueGroupKey: null,
    productLine: "blind",
    ...over,
  };
}

function oneEntry(label: string, groupKey: string) {
  const entry = BLIND_CATALOGUE.find(
    (candidate) => candidate.label === label && candidate.groupKey === groupKey,
  );
  if (!entry) throw new Error(`missing fixture entry ${groupKey}/${label}`);
  return [entry];
}

describe("planBlindCatalogueReconcile", () => {
  it("reuses an exact in-scope product without touching id, pricing series, label or series_index", () => {
    const existing = row({
      id: "existing-1077",
      label: "1077-1",
      seriesId: idOf(BLIND_SERIES_NAMES.roller),
      seriesIndex: 3,
    });
    const plan = planBlindCatalogueReconcile(series, [existing], {}, oneEntry("1077-1", "roller"));
    expect(plan.conflicts).toEqual([]);
    expect(plan.inserts).toEqual([]);
    expect(plan.updates).toEqual([
      expect.objectContaining({ id: "existing-1077", assignGroup: true, reactivate: false }),
    ]);
    expect(plan.archives).toEqual([]);
  });

  it("requires the confirmed Large choice and rejects the superseded Standard choice", () => {
    const entries = oneEntry("YH35-厂501", "venetian-maple-vb-polymer-3-5cm");
    const undecided = planBlindCatalogueReconcile(series, [], {}, entries);
    expect(undecided.conflicts.join("\n")).toContain("confirmed --map-35=large");
    expect(undecided.inserts).toEqual([]);

    const standard = planBlindCatalogueReconcile(series, [], { maple35Pricing: "standard" }, entries);
    expect(standard.conflicts.join("\n")).toContain("--map-35=standard is rejected");
    expect(standard.inserts).toEqual([]);

    const large = planBlindCatalogueReconcile(series, [], { maple35Pricing: "large" }, entries);
    expect(large.conflicts).toEqual([]);
    expect(large.inserts).toEqual([
      expect.objectContaining({
        label: "YH35-厂501",
        seriesName: BLIND_SERIES_NAMES.mapleLarge,
      }),
    ]);
  });

  it("matches Cedar Special aliases only by the bounded row-id plus full-label pair", () => {
    const alias = CEDAR_SPECIAL_ALIASES["302-2"];
    const existing = row({
      id: alias.rowId,
      label: alias.legacyLabel,
      seriesId: idOf(BLIND_SERIES_NAMES.cedarSpecial),
      seriesIndex: 17,
    });
    const plan = planBlindCatalogueReconcile(series, [existing], {}, oneEntry("302-2", "venetian-cedar-vb-wood"));
    expect(plan.conflicts).toEqual([]);
    expect(plan.updates).toEqual([
      expect.objectContaining({ id: alias.rowId, groupKey: "venetian-cedar-vb-wood" }),
    ]);
    expect(plan.inserts).toEqual([]);
  });

  it("never normalises 67 to 067 or 竹502 to 502", () => {
    const rows = [
      row({ id: "old-067", label: "067木纹实木百叶窗", seriesId: idOf(BLIND_SERIES_NAMES.cedarSpecial) }),
      row({ id: "old-502", label: "502UV烤漆竹百叶窗", seriesId: idOf(BLIND_SERIES_NAMES.cedarSpecial) }),
    ];
    const entries = [
      ...oneEntry("67", "venetian-cedar-vb-wood"),
      ...oneEntry("竹502", "venetian-cedar-vb-wood"),
    ];
    const plan = planBlindCatalogueReconcile(series, rows, {}, entries);
    expect(plan.conflicts).toEqual([]);
    expect(plan.inserts.map((insert) => insert.label)).toEqual(["67", "竹502"]);
    expect(plan.archives.map((archive) => archive.id).sort()).toEqual(["old-067", "old-502"]);
  });

  it("fails ambiguity rather than guessing between exact matches", () => {
    const rows = [
      row({ id: "a", label: "1077-1", seriesId: idOf(BLIND_SERIES_NAMES.roller) }),
      row({ id: "b", label: "1077-1", seriesId: idOf(BLIND_SERIES_NAMES.roller) }),
    ];
    const plan = planBlindCatalogueReconcile(series, rows, {}, oneEntry("1077-1", "roller"));
    expect(plan.conflicts.join("\n")).toContain("matches 2 existing blind rows");
    expect(plan.updates).toEqual([]);
    expect(plan.inserts).toEqual([]);
    // Both ambiguous rows are protected from archival pending operator review.
    expect(plan.archives).toEqual([]);
  });

  it("is stable by group+label once inserted, independent of generated UUIDs", () => {
    const inserted = row({
      id: "generated-1",
      label: "YH25-S601",
      seriesId: idOf(BLIND_SERIES_NAMES.mapleStandard),
      seriesIndex: 99,
      catalogueGroupKey: "venetian-maple-vb-polymer-2-5cm",
    });
    const plan = planBlindCatalogueReconcile(
      series,
      [inserted],
      {},
      oneEntry("YH25-S601", "venetian-maple-vb-polymer-2-5cm"),
    );
    expect(plan.conflicts).toEqual([]);
    expect(plan.unchanged).toBe(1);
    expect(plan.updates).toEqual([]);
    expect(plan.inserts).toEqual([]);
  });

  it("explicitly corrects a matched row's wrong authoritative page", () => {
    const entry = BLIND_CATALOGUE.find((candidate) => candidate.groupKey === "roman-day-essential")!;
    const existing = row({
      id: "roman-existing",
      label: entry.label,
      page: "P999",
      seriesId: idOf(BLIND_SERIES_NAMES.roman),
      seriesIndex: 4,
    });
    const plan = planBlindCatalogueReconcile(series, [existing], {}, [entry]);
    expect(plan.conflicts).toEqual([]);
    expect(plan.updates).toEqual([
      expect.objectContaining({
        id: "roman-existing",
        correctPage: true,
        page: entry.page,
      }),
    ]);
  });
});

describe("blindCatalogueVerificationProblems", () => {
  const entry = BLIND_CATALOGUE.find((candidate) => candidate.groupKey === "roman-day-essential")!;
  const correct = row({
    id: "roman-correct",
    label: entry.label,
    page: entry.page,
    catalogueGroupKey: entry.groupKey,
  });

  it("accepts the exact active canonical tuple", () => {
    expect(blindCatalogueVerificationProblems([correct], [entry])).toEqual([]);
  });

  it("rejects a wrong page, a missing row, a duplicate and an extra active row", () => {
    expect(
      blindCatalogueVerificationProblems([{ ...correct, page: "P999" }], [entry]).join("\n"),
    ).toContain("active tuple sequence mismatch");
    expect(blindCatalogueVerificationProblems([], [entry]).join("\n")).toContain(
      "active tuple sequence mismatch",
    );
    expect(
      blindCatalogueVerificationProblems([correct, { ...correct, id: "duplicate" }], [entry]).join("\n"),
    ).toContain("active grouped blind count is 2, expected 1");
    const extra = row({
      id: "extra",
      label: "EXTRA",
      catalogueGroupKey: entry.groupKey,
    });
    const extraProblems = blindCatalogueVerificationProblems([correct, extra], [entry]).join("\n");
    expect(extraProblems).toContain("not present in the manifest");
    expect(extraProblems).toContain("active grouped blind count is 2, expected 1");
  });
});
