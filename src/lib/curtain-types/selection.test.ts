import { describe, expect, it } from "vitest";

import {
  curtainOptionGroupKey,
  effectiveSeriesId,
  productsForSeries,
  selectionCompatibleWithSeries,
  seriesFieldNeedsHeal,
  seriesOptionsForLayer,
} from "./selection";

type Opt = {
  id: string;
  seriesId: string | null;
  seriesName: string | null;
  isActive: boolean;
};

const opt = (partial: Partial<Opt>): Opt => ({
  id: Math.random().toString(36).slice(2),
  seriesId: null,
  seriesName: null,
  isActive: true,
  ...partial,
});

describe("seriesOptionsForLayer", () => {
  it("uses the catalogue group for picks and draft recovery despite shared pricing", () => {
    const legacy = opt({ id: "a", seriesId: "s", seriesName: "Original" });
    const added = {
      ...legacy,
      id: "b",
      catalogueGroupKey: "new",
      catalogueGroupLabel: "New range (Day)",
    };
    const options = [legacy, added];
    expect(seriesOptionsForLayer(options, undefined)).toEqual([
      { value: "s", label: "Original" },
      { value: "new", label: "New range" },
    ]);
    expect(productsForSeries(options, "new", undefined)).toEqual([added]);
    expect(selectionCompatibleWithSeries(added, "s")).toBe(false);
    expect(effectiveSeriesId("", curtainOptionGroupKey(added))).toBe("new");
    expect(effectiveSeriesId("s", curtainOptionGroupKey(added))).toBe("s");
  });

  it("dedupes series in first-appearance order with friendly names", () => {
    const options: Opt[] = [
      opt({ id: "a", seriesId: "s-day-ess", seriesName: "Essential (Day)" }),
      opt({ id: "b", seriesId: "s-day-zen", seriesName: "Zen (day)" }),
      opt({ id: "c", seriesId: "s-day-ess", seriesName: "Essential (Day)" }),
      opt({ id: "d", seriesId: "s-day-sig", seriesName: "Signature (day)" }),
    ];
    expect(seriesOptionsForLayer(options, undefined)).toEqual([
      { value: "s-day-ess", label: "Essential" },
      { value: "s-day-zen", label: "Zen" },
      { value: "s-day-sig", label: "Signature" },
    ]);
  });

  it("excludes series that only contain discontinued products — except the selected one's", () => {
    const options: Opt[] = [
      opt({ id: "a", seriesId: "s1", seriesName: "Essential" }),
      opt({ id: "old", seriesId: "s-dead", seriesName: "Legacy", isActive: false }),
    ];
    expect(seriesOptionsForLayer(options, undefined)).toEqual([
      { value: "s1", label: "Essential" },
    ]);
    // On the window that already holds the archived product, its series
    // still renders so the saved selection displays.
    expect(seriesOptionsForLayer(options, "old")).toEqual([
      { value: "s1", label: "Essential" },
      { value: "s-dead", label: "Legacy" },
    ]);
  });

  it("skips options with no series", () => {
    const options: Opt[] = [opt({ id: "a" })];
    expect(seriesOptionsForLayer(options, undefined)).toEqual([]);
  });
});

describe("productsForSeries", () => {
  const options: Opt[] = [
    opt({ id: "a", seriesId: "s1", seriesName: "Essential" }),
    opt({ id: "b", seriesId: "s1", seriesName: "Essential" }),
    opt({ id: "c", seriesId: "s2", seriesName: "Signature" }),
    opt({ id: "dead", seriesId: "s1", seriesName: "Essential", isActive: false }),
  ];

  it("returns only active products of the chosen series, in order", () => {
    expect(productsForSeries(options, "s1", undefined).map((o) => o.id)).toEqual(
      ["a", "b"],
    );
    expect(productsForSeries(options, "s2", undefined).map((o) => o.id)).toEqual(
      ["c"],
    );
  });

  it("appends the selected discontinued product at the end of its own series", () => {
    expect(productsForSeries(options, "s1", "dead").map((o) => o.id)).toEqual([
      "a",
      "b",
      "dead",
    ]);
    // The discontinued product is never offered under another series or
    // another window's selection.
    expect(
      productsForSeries(options, "s1", "a").map((o) => o.id),
    ).toEqual(["a", "b"]);
    expect(
      productsForSeries(options, "s2", "dead").map((o) => o.id),
    ).toEqual(["c"]);
  });
});

describe("selectionCompatibleWithSeries", () => {
  it("clears only an incompatible selection", () => {
    const sel = { seriesId: "s1" };
    expect(selectionCompatibleWithSeries(sel, "s1")).toBe(true);
    expect(selectionCompatibleWithSeries(sel, "s2")).toBe(false);
    // Clearing the series makes any current product incompatible -> cleared.
    expect(selectionCompatibleWithSeries(sel, "")).toBe(false);
    expect(selectionCompatibleWithSeries(undefined, "s2")).toBe(true);
  });
});

describe("effectiveSeriesId / seriesFieldNeedsHeal — legacy recovered drafts", () => {
  it("a missing series field derives the selected fabric's series", () => {
    // The recovered browser draft holds Zen#9 + Performance#2 but no
    // series fields: both pickers must show the fabrics' own series, not
    // None beside an enabled product select.
    expect(effectiveSeriesId(undefined, "s-zen")).toBe("s-zen");
    expect(effectiveSeriesId("", "s-perf")).toBe("s-perf");
    expect(effectiveSeriesId(null, "s-day-ess")).toBe("s-day-ess");
  });

  it("an explicit field value wins over the implied series", () => {
    expect(effectiveSeriesId("s-zen", "s-perf")).toBe("s-zen");
    // No fabric and no field — genuinely None.
    expect(effectiveSeriesId("", undefined)).toBe("");
    expect(effectiveSeriesId(undefined, null)).toBe("");
  });

  it("flags only blank-field-with-fabric for healing, never a deliberate None", () => {
    expect(seriesFieldNeedsHeal("", "s-zen")).toBe(true);
    expect(seriesFieldNeedsHeal(undefined, "s-zen")).toBe(true);
    expect(seriesFieldNeedsHeal(null, "s-zen")).toBe(true);
    // Field already names a series — nothing to heal, even if stale-looking.
    expect(seriesFieldNeedsHeal("s-ess", "s-zen")).toBe(false);
    // A chosen series with no fabric is a real in-progress pick — survives
    // draft restore untouched.
    expect(seriesFieldNeedsHeal("s-zen", undefined)).toBe(false);
    // Bare "" with no fabric is a plain empty layer.
    expect(seriesFieldNeedsHeal("", undefined)).toBe(false);
  });
});
