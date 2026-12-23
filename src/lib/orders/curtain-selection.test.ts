import { describe, expect, it } from "vitest";

import {
  findSelectionViolations,
  selectionViolationMessage,
  type CurtainTypeFacts,
  type PersistedSelections,
  type SeriesFacts,
  type WindowSelectionInput,
} from "./curtain-selection";

const SERIES_DAY = "bbbbbbbb-0000-0000-0000-0000000000d1";
const SERIES_NIGHT = "bbbbbbbb-0000-0000-0000-0000000000n1";
const SERIES_OTHER = "bbbbbbbb-0000-0000-0000-0000000000xx";
const SERIES_DEAD = "bbbbbbbb-0000-0000-0000-0000000000dd";

const DAY = "aaaaaaaa-0000-0000-0000-000000000001";
const NIGHT = "aaaaaaaa-0000-0000-0000-000000000002";
const BLIND = "aaaaaaaa-0000-0000-0000-000000000003";
const DEAD_DAY = "aaaaaaaa-0000-0000-0000-000000000004";
const DEAD_NIGHT = "aaaaaaaa-0000-0000-0000-000000000005";
const GONE = "aaaaaaaa-0000-0000-0000-000000000099";

const types = new Map<string, CurtainTypeFacts>([
  [DAY, { status: "Active", seriesId: SERIES_DAY, category: "Day", productLine: "curtain" }],
  [NIGHT, { status: "Active", seriesId: SERIES_NIGHT, category: "Night", productLine: "curtain" }],
  [BLIND, { status: "Active", seriesId: "blind-series", catalogueGroupKey: "roller", category: null, productLine: "blind" }],
  [DEAD_DAY, { status: "Archived", seriesId: SERIES_DAY, category: "Day", productLine: "curtain" }],
  [DEAD_NIGHT, { status: "Archived", seriesId: SERIES_NIGHT, category: "Night", productLine: "curtain" }],
]);

const series = new Map<string, SeriesFacts>([
  [SERIES_DAY, { isActive: true, productLine: "curtain" }],
  [SERIES_NIGHT, { isActive: true, productLine: "curtain" }],
  [SERIES_OTHER, { isActive: true, productLine: "curtain" }],
  [SERIES_DEAD, { isActive: false, productLine: "curtain" }],
]);

const persisted = (
  partial: Partial<PersistedSelections>,
): PersistedSelections => ({
  day_curtain_type_id: null,
  night_curtain_type_id: null,
  blind_type_id: null,
  ...partial,
});

const room = (windows: WindowSelectionInput[]) => ({ windows });
const check = (
  rooms: { windows: WindowSelectionInput[] }[],
  byWindow: Map<string, PersistedSelections> = new Map(),
) => findSelectionViolations(rooms, types, series, byWindow);

describe("findSelectionViolations", () => {
  it("checks the declared group separately from its physical pricing series", () => {
    const group = "bbbbbbbb-0000-0000-0000-000000000012";
    const grouped = new Map(types);
    grouped.set(DAY, { ...types.get(DAY)!, catalogueGroupKey: group });
    const validate = (day_series_id: string, pricing = series) =>
      findSelectionViolations(
        [room([{ variant: "regular", day_curtain_type_id: DAY, day_series_id }])],
        grouped,
        pricing,
        new Map(),
      );
    expect(validate(group)).toEqual([]);
    expect(validate(SERIES_DAY)).toMatchObject([{ reason: "series_mismatch" }]);
    const inactive = new Map(series);
    inactive.set(SERIES_DAY, { isActive: false, productLine: "curtain" });
    expect(validate(group, inactive)).toMatchObject([{ reason: "inactive_series" }]);
  });

  it("accepts active selections anywhere, with or without declared series", () => {
    const rooms = [
      room([{
        variant: "regular",
        day_curtain_type_id: DAY,
        day_series_id: SERIES_DAY,
        night_curtain_type_id: NIGHT,
      }]),
      room([{ variant: "blind", blind_type_id: BLIND }]),
    ];
    expect(check(rooms)).toEqual([]);
  });

  it("rejects an archived type on a brand-new window", () => {
    const violations = check([
      room([{ variant: "regular", day_curtain_type_id: DEAD_DAY }]),
    ]);
    expect(violations).toEqual([
      { windowId: undefined, field: "day_curtain_type_id", curtainTypeId: DEAD_DAY, reason: "archived" },
    ]);
  });

  it("allows an archived type unchanged on its own persisted window — declared series exempted too", () => {
    const rooms = [
      room([{
        id: "win-1",
        variant: "regular",
        day_curtain_type_id: DEAD_DAY,
        day_series_id: SERIES_DAY,
      }]),
    ];
    const byWindow = new Map([
      ["win-1", persisted({ day_curtain_type_id: DEAD_DAY })],
    ]);
    expect(check(rooms, byWindow)).toEqual([]);
  });

  it("rejects the same archived type on a different window or a changed field", () => {
    const rooms = [
      // Same id, different window -> rejected.
      room([{ id: "win-2", variant: "regular", night_curtain_type_id: DEAD_NIGHT }]),
      // Same window, but moved to a field that never held it -> rejected.
      room([{ id: "win-1", variant: "regular", night_curtain_type_id: DEAD_NIGHT }]),
    ];
    const byWindow = new Map([
      ["win-1", persisted({ day_curtain_type_id: DEAD_NIGHT })],
      ["win-2", persisted({})],
    ]);
    const violations = check(rooms, byWindow);
    expect(violations.filter((v) => v.reason === "archived")).toHaveLength(2);
  });

  it("flags an id that no longer exists at all", () => {
    const violations = check([
      room([{ variant: "blind", blind_type_id: GONE }]),
    ]);
    expect(violations).toEqual([
      { windowId: undefined, field: "blind_type_id", curtainTypeId: GONE, reason: "unknown" },
    ]);
  });

  it("ignores day/night fields on blind windows and vice versa", () => {
    // A payload can't smuggle an archived day curtain through a blind window.
    const rooms = [
      room([{ variant: "blind", blind_type_id: BLIND, day_curtain_type_id: DEAD_DAY } as WindowSelectionInput]),
    ];
    expect(check(rooms)).toEqual([]);
  });

  it("ignores latent curtain/series ids on a track-only window entirely", () => {
    // Toggling "Track only" on a previously-configured curtain window leaves
    // the fabric fields in draft form state — archived ids, half-picked
    // series, everything. windowValues() strips them before persistence, so
    // the guard must not block a track-only save on any of it.
    const violations = check([
      room([{
        id: "win-3",
        variant: "track",
        day_curtain_type_id: DEAD_DAY,
        night_curtain_type_id: NIGHT,
        day_series_id: SERIES_DAY,
        night_series_id: SERIES_DEAD,
        blind_type_id: GONE,
      }]),
    ]);
    expect(violations).toEqual([]);
  });

  it("rejects a Day fabric in the Night slot and a curtain in the blind slot", () => {
    const violations = check([
      room([{
        variant: "regular",
        night_curtain_type_id: DAY,
      }]),
      room([{ variant: "blind", blind_type_id: DAY }]),
    ]);
    expect(violations.map((v) => v.reason)).toEqual([
      "wrong_category",
      "wrong_category",
    ]);
  });

  it("rejects a declared series with no product — the incomplete layer", () => {
    const violations = check([
      room([{ variant: "regular", night_series_id: SERIES_NIGHT }]),
    ]);
    expect(violations).toEqual([
      { windowId: undefined, field: "night_curtain_type_id", seriesId: SERIES_NIGHT, reason: "series_without_product" },
    ]);
  });

  it("rejects a declared series that does not own the chosen product", () => {
    const violations = check([
      room([{
        variant: "regular",
        day_curtain_type_id: DAY,
        day_series_id: SERIES_OTHER,
      }]),
    ]);
    expect(violations).toEqual([
      {
        windowId: undefined,
        field: "day_curtain_type_id",
        curtainTypeId: DAY,
        seriesId: SERIES_OTHER,
        reason: "series_mismatch",
      },
    ]);
  });

  it("rejects an inactive series even when it owns the product", () => {
    const deadSeriesTypes = new Map<string, CurtainTypeFacts>([
      ["prod-x", { status: "Active", seriesId: SERIES_DEAD, category: "Day", productLine: "curtain" }],
    ]);
    const violations = findSelectionViolations(
      [room([{ variant: "regular", day_curtain_type_id: "prod-x", day_series_id: SERIES_DEAD }])],
      deadSeriesTypes,
      series,
      new Map(),
    );
    expect(violations).toEqual([
      {
        windowId: undefined,
        field: "day_curtain_type_id",
        curtainTypeId: "prod-x",
        seriesId: SERIES_DEAD,
        reason: "inactive_series",
      },
    ]);
  });

  it("accepts a blind in its declared catalogue group independently of parent pricing-series active state", () => {
    const violations = check([
      room([{ variant: "blind", blind_type_id: BLIND, blind_series_key: "roller" }]),
    ]);
    expect(violations).toEqual([]);
  });

  it("rejects a blind chosen under the wrong catalogue group", () => {
    const violations = check([
      room([{ variant: "blind", blind_type_id: BLIND, blind_series_key: "combi" }]),
    ]);
    expect(violations).toEqual([
      {
        windowId: undefined,
        field: "blind_type_id",
        curtainTypeId: BLIND,
        seriesId: "combi",
        reason: "series_mismatch",
      },
    ]);
  });

  it("rejects a blind series chosen with no product", () => {
    const violations = check([
      room([{ variant: "blind", blind_series_key: "roller" }]),
    ]);
    expect(violations).toEqual([
      { windowId: undefined, field: "blind_type_id", seriesId: "roller", reason: "series_without_product" },
    ]);
  });

  it("accepts a pre-refresh blind through its legacy physical-series group", () => {
    const legacyTypes = new Map<string, CurtainTypeFacts>([
      ["legacy-blind", { status: "Active", seriesId: "legacy-pricing", category: null, productLine: "blind" }],
    ]);
    const violations = findSelectionViolations(
      [room([{
        variant: "blind",
        blind_type_id: "legacy-blind",
        blind_series_key: "legacy-series:legacy-pricing",
      }])],
      legacyTypes,
      series,
      new Map(),
    );
    expect(violations).toEqual([]);
  });
});

describe("selectionViolationMessage", () => {
  it("summarises every reason distinctly", () => {
    const violations = findSelectionViolations(
      [room([
        { variant: "regular", day_curtain_type_id: DEAD_DAY },
        { variant: "regular", day_curtain_type_id: DAY, day_series_id: SERIES_OTHER },
        { variant: "regular", night_series_id: SERIES_NIGHT },
        { variant: "blind", blind_type_id: GONE },
      ])],
      types,
      series,
      new Map(),
    );
    const msg = selectionViolationMessage(violations);
    expect(msg).toContain("discontinued");
    expect(msg).toContain("no longer exists");
    expect(msg).toContain("does not belong to");
    expect(msg).toContain("no curtain");
  });
});
