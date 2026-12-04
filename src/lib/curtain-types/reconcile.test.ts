import { describe, expect, it } from "vitest";

import { CURTAIN_CATALOGUE, CURTAIN_SERIES } from "./manifest";
import {
  planCatalogueReconcile,
  type ExistingCurtainRow,
  type ExistingSeriesRow,
  type ReconcilePlan,
} from "./reconcile";

// Fixture series: the seven curtain series + one blind series that must stay
// untouched.
const SERIES: ExistingSeriesRow[] = [
  ...CURTAIN_SERIES.Night.map((name, i) => ({
    id: `series-night-${i}`,
    name,
    productLine: "curtain",
    isActive: true,
  })),
  ...CURTAIN_SERIES.Day.map((name, i) => ({
    id: `series-day-${i}`,
    name,
    productLine: "curtain",
    isActive: true,
  })),
  { id: "series-blind-0", name: "Zebra", productLine: "blind", isActive: true },
];

const seriesId = (name: string) =>
  SERIES.find((s) => s.name === name)!.id;

let seq = 0;
function row(partial: Partial<ExistingCurtainRow>): ExistingCurtainRow {
  seq += 1;
  return {
    id: `row-${seq}`,
    label: "?",
    category: "Night",
    status: "Active",
    seriesId: null,
    seriesIndex: null,
    page: null,
    productLine: "curtain",
    ...partial,
  };
}

function applyPlanToRows(
  rows: ExistingCurtainRow[],
  plan: ReconcilePlan,
): ExistingCurtainRow[] {
  const out = rows.map((r) => ({ ...r }));
  for (const u of plan.updates) {
    const r = out.find((x) => x.id === u.id)!;
    if (u.label !== undefined) r.label = u.label;
    if (u.page !== undefined) r.page = u.page;
    if (u.reactivate) r.status = "Active";
  }
  for (const i of plan.inserts) {
    seq += 1;
    out.push({
      id: `inserted-${seq}`,
      label: i.label,
      category: i.category,
      status: "Active",
      seriesId: i.seriesId,
      seriesIndex: i.seriesIndex,
      page: i.page,
      productLine: "curtain",
    });
  }
  for (const a of plan.archives) {
    out.find((x) => x.id === a.id)!.status = "Archived";
  }
  return out;
}

describe("planCatalogueReconcile", () => {
  it("matches exact labels, retains ids, and archives only unlisted curtains", () => {
    const existing: ExistingCurtainRow[] = [
      row({
        label: "1288-3",
        seriesId: seriesId("Signature"),
        seriesIndex: 1,
      }),
      row({
        label: "1188-3", // different product — never maps onto "1288-3"
        seriesId: seriesId("Signature"),
        seriesIndex: 2,
      }),
      row({
        label: "163-1W", // different product — never maps onto "163-1"
        seriesId: seriesId("Signature"),
        seriesIndex: 30,
      }),
      row({
        label: "Zebra White",
        category: null,
        productLine: "blind",
        seriesId: seriesId("Zebra"),
        seriesIndex: 1,
      }),
      // Already-archived curtain: unlisted but untouched.
      row({
        label: "old-thing",
        status: "Archived",
        seriesId: seriesId("Signature"),
        seriesIndex: 40,
      }),
    ];

    const plan = planCatalogueReconcile(SERIES, existing);

    expect(plan.conflicts).toEqual([]);
    // 1288-3 is the only unchanged match.
    expect(plan.unchanged).toBe(1);
    expect(plan.updates).toEqual([]);

    // 1188-3 + 163-1W are unlisted Active curtains -> archived. The blind
    // row and the already-archived row are untouched.
    expect(plan.archives.map((a) => a.label).sort()).toEqual([
      "1188-3",
      "163-1W",
    ]);

    // Every manifest row except 1288-3 is inserted, with per-series
    // series_index allocated above the existing maxima.
    expect(plan.inserts.length).toBe(CURTAIN_CATALOGUE.length - 1);
    const sigInserts = plan.inserts.filter((i) => i.seriesName === "Signature");
    const taken = new Set(sigInserts.map((i) => i.seriesIndex));
    expect(taken.size).toBe(sigInserts.length); // unique per series
    for (const i of sigInserts) {
      expect(i.seriesIndex).toBeGreaterThan(40);
    }
  });

  it("code-maps Ultimate 104-* onto same-code rows with old Chinese labels", () => {
    const ultimate = seriesId("Ultimate");
    const existing: ExistingCurtainRow[] = [
      row({
        label: "104-1 旧款米白",
        seriesId: ultimate,
        seriesIndex: 1,
        page: "P9", // existing metadata — not supplied -> preserved
      }),
      row({
        label: "104-11老款",
        seriesId: ultimate,
        seriesIndex: 11,
      }),
      // Must NOT match "104-1" despite the prefix.
      row({ label: "104-10", seriesId: ultimate, seriesIndex: 10 }),
    ];

    const plan = planCatalogueReconcile(SERIES, existing);

    const l1 = plan.updates.find((u) => u.label === "104-1");
    expect(l1?.id).toBe(existing[0].id);
    expect(l1?.page).toBeUndefined(); // no supplied page -> no page write

    const l11 = plan.updates.find((u) => u.label === "104-11");
    expect(l11?.id).toBe(existing[1].id);

    // 104-10 matched exactly — unchanged, and "104-1" did not claim it.
    expect(plan.unchanged).toBe(1);
    expect(
      plan.updates.find((u) => u.id === existing[2].id),
    ).toBeUndefined();
    expect(plan.inserts.filter((i) => i.label.startsWith("104-")).length).toBe(
      12, // 15 listed minus 1, 10 and 11 already present
    );
  });

  it("never code-maps a W-suffixed code — 104-1W is a different product", () => {
    const ultimate = seriesId("Ultimate");
    const existing: ExistingCurtainRow[] = [
      row({ label: "104-1W", seriesId: ultimate, seriesIndex: 50 }),
      // And the code fallback never reaches OUTSIDE Ultimate: a 104-coded
      // row elsewhere is simply unlisted.
      row({
        label: "104-2 旧款",
        seriesId: seriesId("Signature"),
        seriesIndex: 60,
      }),
    ];

    const plan = planCatalogueReconcile(SERIES, existing);

    // 104-1W is not claimed by "104-1": it is archived and "104-1" is
    // inserted fresh.
    expect(plan.updates.find((u) => u.id === existing[0].id)).toBeUndefined();
    expect(plan.archives.map((a) => a.id).sort()).toEqual(
      [existing[0].id, existing[1].id].sort(),
    );
    expect(plan.inserts.some((i) => i.label === "104-1")).toBe(true);
  });

  it("updates a Day row's page while keeping its id", () => {
    const zen = seriesId("Zen (day)");
    const existing: ExistingCurtainRow[] = [
      row({
        label: "285233-01",
        category: "Day",
        seriesId: zen,
        seriesIndex: 9,
        page: "P27", // becomes P25
      }),
      row({
        label: "285223-01", // discontinued — not in the list
        category: "Day",
        seriesId: zen,
        seriesIndex: 10,
      }),
    ];

    const plan = planCatalogueReconcile(SERIES, existing);

    const upd = plan.updates.find((u) => u.id === existing[0].id);
    expect(upd?.page).toBe("P25");
    expect(upd?.label).toBeUndefined(); // exact label — no rewrite
    expect(plan.archives.map((a) => a.id)).toEqual([existing[1].id]);
  });

  it("reactivates a matched row that is currently archived", () => {
    const existing: ExistingCurtainRow[] = [
      row({
        label: "104-5",
        seriesId: seriesId("Ultimate"),
        seriesIndex: 5,
        status: "Archived",
      }),
    ];
    const plan = planCatalogueReconcile(SERIES, existing);
    const upd = plan.updates.find((u) => u.id === existing[0].id);
    expect(upd?.reactivate).toBe(true);
    expect(upd?.label).toBeUndefined();
    expect(plan.archives).toEqual([]);
  });

  it("is idempotent: applying the plan leaves an empty second plan", () => {
    const existing: ExistingCurtainRow[] = [
      row({
        label: "104-1 旧款米白",
        seriesId: seriesId("Ultimate"),
        seriesIndex: 1,
      }),
      row({
        label: "163-1W",
        seriesId: seriesId("Signature"),
        seriesIndex: 3,
      }),
      row({
        label: "285233-01",
        category: "Day",
        seriesId: seriesId("Zen (day)"),
        seriesIndex: 9,
        page: "P27",
      }),
    ];

    const first = planCatalogueReconcile(SERIES, existing);
    const after = applyPlanToRows(existing, first);
    const second = planCatalogueReconcile(SERIES, after);

    expect(second.conflicts).toEqual([]);
    expect(second.updates).toEqual([]);
    expect(second.inserts).toEqual([]);
    expect(second.archives).toEqual([]);
    expect(second.unchanged).toBe(CURTAIN_CATALOGUE.length);
    // Ids preserved: the code-mapped row kept its id.
    expect(after.find((r) => r.label === "104-1")?.id).toBe(existing[0].id);
    // Inserts produced globally unique (series, index) pairs.
    const keys = after
      .filter((r) => r.seriesIndex != null)
      .map((r) => `${r.seriesId}:${r.seriesIndex}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("reports a missing series as a conflict and still plans the rest", () => {
    const partial = SERIES.filter((s) => s.name !== "Ultimate");
    const plan = planCatalogueReconcile(partial, []);
    expect(plan.conflicts.some((c) => c.includes('"Ultimate"'))).toBe(true);
    expect(
      plan.inserts.some((i) => i.seriesName === "Essential"),
    ).toBe(true);
    expect(plan.inserts.some((i) => i.seriesName === "Ultimate")).toBe(false);
  });

  it("protects rows of a series that exists but is inactive", () => {
    const inactive = SERIES.map((s) =>
      s.name === "Ultimate" ? { ...s, isActive: false } : s,
    );
    const orphan = row({
      label: "999-9 not in manifest",
      seriesId: seriesId("Ultimate"),
      seriesIndex: 77,
    });
    const plan = planCatalogueReconcile(inactive, [orphan]);
    expect(plan.conflicts.some((c) => c.includes('"Ultimate"'))).toBe(true);
    // The unresolved series' rows are protected from the archive sweep.
    expect(plan.archives).toEqual([]);
  });

  it("flags duplicate existing rows matching one manifest entry", () => {
    const existing: ExistingCurtainRow[] = [
      row({ label: "104-2", seriesId: seriesId("Ultimate"), seriesIndex: 2 }),
      row({ label: "104-2", seriesId: seriesId("Ultimate"), seriesIndex: 60 }),
    ];
    const plan = planCatalogueReconcile(SERIES, existing);
    expect(plan.conflicts.some((c) => c.includes("104-2"))).toBe(true);
    // Both candidates are protected from the archive sweep.
    expect(plan.archives).toEqual([]);
  });
});
