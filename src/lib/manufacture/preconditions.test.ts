import { beforeEach, describe, expect, it, vi } from "vitest";

const poFixtureState = vi.hoisted(() => ({
  rows: {} as Record<string, Record<string, unknown>[]>,
  queriedTables: [] as string[],
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/window-addons", () => ({
  loadWindowCalcAddons: async () => new Map(),
}));
vi.mock("@/lib/db/kysely", () => ({
  db: {
    selectFrom(table: string) {
      poFixtureState.queriedTables.push(table);
      const chain: Record<string, unknown> = {};
      chain.innerJoin = () => chain;
      chain.leftJoin = () => chain;
      chain.select = () => chain;
      chain.selectAll = () => chain;
      chain.where = () => chain;
      chain.orderBy = () => chain;
      chain.execute = async () => poFixtureState.rows[table] ?? [];
      chain.executeTakeFirst = async () => poFixtureState.rows[table]?.[0];
      return chain;
    },
  },
}));

import { meshPoInputItems } from "@/components/manufacture/reconciliation-row";

import type { AllowanceBook } from "./allowance";
import {
  loadManufactureLines,
  type ManufactureLine,
} from "./load";
import {
  checkConfirmPreconditions,
  meshPoBlockerPresentation,
  meshPoReadinessForLine,
  type LineOverride,
  type OverrideMap,
} from "./preconditions";
import { loadMeshPoInput } from "@/lib/po/load";

const BOOK: AllowanceBook = {
  curtain: { widthDeltaCm: -2, heightDeltaCm: -4 },
  blind: { widthDeltaCm: -1, heightDeltaCm: -1 },
  mesh: { widthDeltaCm: 0, heightDeltaCm: 0 },
};

function line(over: Partial<ManufactureLine> = {}): ManufactureLine {
  return {
    lineId: "line-1",
    kind: "window",
    roomLabel: "Living Room",
    roomPosition: 1,
    position: 1,
    line: "curtain",
    description: "Series A #3 — 3021-15",
    widthCm: 200,
    heightCm: 260,
    draw: null,
    sFold: false,
    curtainHeightPreference: null,
    ...over,
  };
}

function overrides(entries: [string, LineOverride][] = []): OverrideMap {
  return new Map(entries);
}

describe("checkConfirmPreconditions", () => {
  it("accepts a well-formed order", () => {
    expect(
      checkConfirmPreconditions([line()], BOOK, "deposit_received", overrides()),
    ).toEqual({ ok: true });
  });

  it("accepts an editable PO split that matches the manufacturing width", () => {
    expect(checkConfirmPreconditions(
      [line({ widthCm: 257, splitLeftCm: 138, splitRightCm: 119 })],
      BOOK,
      "deposit_received",
      overrides([["line-1", { mfgSplitLeftCm: 140, mfgSplitRightCm: 115 }]]),
    )).toEqual({ ok: true });
  });

  it("refuses a PO split that does not match the manufacturing width", () => {
    const result = checkConfirmPreconditions(
      [line({ widthCm: 257, splitLeftCm: 138, splitRightCm: 119 })],
      BOOK,
      "deposit_received",
      overrides([["line-1", { mfgSplitLeftCm: 140, mfgSplitRightCm: 118 }]]),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join(" ")).toContain("must add up to its 255 cm");
  });

  it("refuses a status other than deposit_received, naming the current one", () => {
    const result = checkConfirmPreconditions(
      [line()],
      BOOK,
      "order_recorded",
      overrides(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join(" ")).toContain("Quote — draft");
  });

  // Null is UNCONFIGURED, not zero. Confirming against it would silently
  // manufacture at the measured size.
  it("refuses a line whose allowance is unconfigured, naming which line", () => {
    const result = checkConfirmPreconditions(
      [line({ line: "blind" })],
      { ...BOOK, blind: null },
      "deposit_received",
      overrides(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join(" ")).toMatch(/blind allowance/i);
  });

  it("refuses a line with no measured width, naming the room and position", () => {
    const result = checkConfirmPreconditions(
      [line({ widthCm: null, roomLabel: "Master Bedroom", position: 2 })],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const joined = result.reasons.join(" ");
    expect(joined).toContain("Master Bedroom");
    // position 2 in the database is "Window 3" on screen. The message has to
    // match what the reader is looking at, not the storage index.
    expect(joined).toContain("Window 3");
  });

  it("refuses a line whose measured height is zero", () => {
    const result = checkConfirmPreconditions(
      [line({ heightCm: 0 })],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(result.ok).toBe(false);
  });

  it("refuses a computed dimension of zero or less when nothing is overridden", () => {
    const result = checkConfirmPreconditions(
      [line({ widthCm: 2 })],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons).toHaveLength(1);
  });

  // The whole point of an override: a human has looked at the impossible
  // number and said what to build instead.
  it("accepts an impossible computed dimension when an override with a reason fixes it", () => {
    const result = checkConfirmPreconditions(
      [line({ widthCm: 2 })],
      BOOK,
      "deposit_received",
      overrides([
        [
          "line-1",
          { overrideWidthCm: 180, overrideReason: "Vendor confirmed 180cm" },
        ],
      ]),
    );
    expect(result).toEqual({ ok: true });
  });

  it("still refuses when the override leaves the other dimension impossible", () => {
    const result = checkConfirmPreconditions(
      [line({ widthCm: 2, heightCm: 3 })],
      BOOK,
      "deposit_received",
      overrides([
        [
          "line-1",
          { overrideWidthCm: 180, overrideReason: "Vendor confirmed 180cm" },
        ],
      ]),
    );
    expect(result.ok).toBe(false);
  });

  // A reason is optional now that the allowance is editable per line, so an
  // adjustment without one is a normal, buildable order — not an error.
  it("accepts an override with no reason", () => {
    const result = checkConfirmPreconditions(
      [line()],
      BOOK,
      "deposit_received",
      overrides([["line-1", { overrideWidthCm: 180 }]]),
    );
    expect(result.ok).toBe(true);
  });

  // Fixing one problem at a time, with a round trip to the server between
  // each, is a miserable way to correct an order.
  it("reports every failing reason, not just the first", () => {
    const result = checkConfirmPreconditions(
      [
        line({ lineId: "line-1", widthCm: null }),
        line({ lineId: "line-2", line: "blind", position: 2 }),
      ],
      { ...BOOK, blind: null },
      "deposit_received",
      overrides(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons).toHaveLength(2);
  });

  it("accepts a line whose saved drop replaces the configured height allowance", () => {
    // heightCm 4 + configured −4 would be 0 — unbuildable. With the "sweep"
    // drop the height delta is 0, so the line is fine. The preference
    // replaces the allowance; it never stacks with it.
    const result = checkConfirmPreconditions(
      [line({ heightCm: 4, curtainHeightPreference: "sweep" })],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(result).toEqual({ ok: true });
  });

  it("still refuses a saved drop that leaves an unbuildable height", () => {
    const result = checkConfirmPreconditions(
      [line({ heightCm: 3, curtainHeightPreference: "default" })],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(result.ok).toBe(false);
  });

  it("keeps a null preference on the configured allowance — no silent change to legacy windows", () => {
    // heightCm 4 + configured −4 = 0 on a legacy (null-preference) window,
    // but the same window is buildable on "sweep" — the two differ, which is
    // the point: null must not behave like a preference.
    const legacy = checkConfirmPreconditions(
      [line({ heightCm: 4 })],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(legacy.ok).toBe(false);
  });

  it("names a mesh panel as a panel, not a window", () => {
    const result = checkConfirmPreconditions(
      [
        line({
          kind: "mesh_panel",
          line: "mesh",
          widthCm: null,
          roomLabel: "Balcony",
          position: 3,
        }),
      ],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join(" ")).toMatch(/Balcony Panel 4/);
  });

  it("names a mesh panel by its window name when the consultant gave one", () => {
    const result = checkConfirmPreconditions(
      [
        line({
          kind: "mesh_panel",
          line: "mesh",
          widthCm: null,
          roomLabel: "Balcony",
          position: 3,
          windowName: "Window 2 (bigger window)",
        }),
      ],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join(" ")).toMatch(/Balcony Window 2 \(bigger window\)/);
    expect(result.reasons.join(" ")).not.toMatch(/Panel 4/);
  });
});

describe("checkConfirmPreconditions — mesh draw rules", () => {
  const rules = {
    air: {
      name: "AirGuard",
      doubleDrawDynamicEnabled: false,
      doubleDrawMinSurchargeBps: 1000,
      doubleDrawMarginStepBps: 100,
      singleDrawMaxCm: 150,
      doubleDrawMaxCm: 300,
      overLimitAction: "block" as const,
      allowsSlidingDoor: false,
      allowsLShape: false,
    },
    max: {
      name: "MaxGuard",
      doubleDrawDynamicEnabled: true,
      doubleDrawMinSurchargeBps: 1000,
      doubleDrawMarginStepBps: 100,
      singleDrawMaxCm: 300,
      doubleDrawMaxCm: 600,
      overLimitAction: "warn" as const,
      allowsSlidingDoor: true,
      allowsLShape: true,
    },
  };

  const mesh = (over: Partial<ManufactureLine> = {}): ManufactureLine =>
    line({
      kind: "mesh_panel",
      line: "mesh",
      widthCm: 149,
      heightCm: 240,
      meshCategoryId: "air",
      meshDraw: "Single Left",
      openingType: "window",
      isLShape: false,
      drawRulesExempt: false,
      ...over,
    });

  it("blocks confirm when the manufacturing width override takes a non-exempt AirGuard panel over 150 cm", () => {
    const result = checkConfirmPreconditions(
      [mesh()],
      BOOK,
      "deposit_received",
      overrides([["line-1", { overrideWidthCm: 151 }]]),
      rules,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join(" ")).toContain(
      "AirGuard single draw is max 1.5 m — this is 1.51 m.",
    );
  });

  it("lets the same over-limit width confirm on an exempt grandfathered panel", () => {
    expect(
      checkConfirmPreconditions(
        [mesh({ drawRulesExempt: true })],
        BOOK,
        "deposit_received",
        overrides([["line-1", { overrideWidthCm: 151 }]]),
        rules,
      ),
    ).toEqual({ ok: true });
  });

  it("uses the scaled manufacturing split for the leaf check, without requiring a PO split", () => {
    const result = checkConfirmPreconditions(
      [
        mesh({
          widthCm: 225,
          meshDraw: "Double",
          meshSplitLeftCm: 150,
          meshSplitRightCm: 75,
        }),
      ],
      BOOK,
      "deposit_received",
      overrides([["line-1", { overrideWidthCm: 240 }]]),
      rules,
    );
    expect(result).toEqual({
      ok: false,
      reasons: [
        "Living Room Panel 2: Left leaf 1.60 m is over the 1.5 m leaf max.",
      ],
    });
  });

  it("does not block a warn category over its priced range", () => {
    expect(
      checkConfirmPreconditions(
        [mesh({ meshCategoryId: "max", widthCm: 350 })],
        BOOK,
        "deposit_received",
        overrides(),
        rules,
      ),
    ).toEqual({ ok: true });
  });
});

describe("checkConfirmPreconditions — track-only rails", () => {
  it("confirms a rail on width alone — no fabric panel means no height to require", () => {
    expect(
      checkConfirmPreconditions(
        [
          line({
            trackOnly: true,
            windowName: "Balcony",
            heightCm: null,
            description: "Track only — double track",
          }),
        ],
        BOOK,
        "deposit_received",
        overrides(),
      ),
    ).toEqual({ ok: true });
  });

  it("names a missing-width rail by its window label, not a positional fallback", () => {
    const result = checkConfirmPreconditions(
      [
        line({
          trackOnly: true,
          windowName: "Balcony",
          widthCm: null,
          heightCm: null,
        }),
      ],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join(" ")).toContain("Living Room Balcony");
  });

  it("refuses a rail whose width works out to nothing after the allowance", () => {
    // Curtain widthDelta is −2: a 2 cm source cuts to a 0 cm rail.
    const result = checkConfirmPreconditions(
      [line({ trackOnly: true, widthCm: 2, heightCm: null })],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join(" ")).toContain("buildable rail");
  });

  it("accepts a width override on a rail — the cut width is what the vendor needs", () => {
    const result = checkConfirmPreconditions(
      [line({ trackOnly: true, widthCm: 2, heightCm: null })],
      BOOK,
      "deposit_received",
      overrides([["line-1", { overrideWidthCm: 298 }]]),
    );
    expect(result).toEqual({ ok: true });
  });

  it("ignores a stray curtain drop on a rail — no fabric means no deduction", () => {
    // A saved drop only ever reaches manufacturing through effectiveAllowance
    // on a covered line. A rail short-circuits to its width before that path,
    // so a stale value must neither gate nor move the confirmation.
    const result = checkConfirmPreconditions(
      [
        line({
          trackOnly: true,
          curtainHeightPreference: "more_sweep",
          heightCm: null,
        }),
      ],
      BOOK,
      "deposit_received",
      overrides(),
    );
    expect(result).toEqual({ ok: true });
  });
});

const PO_FIXTURE_ORDER_ID = "order-fixture";
const PO_FIXTURE_PANEL_ID = "panel-1";
const PO_FIXTURE_GENERATED_AT = new Date("2026-12-15T02:00:00Z");

const MESH_PO_BOOK: AllowanceBook = {
  ...BOOK,
  mesh: {
    widthDeltaCm: 0,
    heightDeltaCm: 0,
    mfgInsetDeductionCm: 1.5,
  },
};

const BASE_MESH_ROOMS: Record<string, unknown>[] = [
  { id: "room-bedroom", type: "Bedroom", position: 0, label: "Bedroom 1" },
  { id: "room-living-empty", type: "Living Room", position: 1, label: "Living Room" },
];

const BASE_ROOM_TYPE_LABELS: Record<string, unknown>[] = [
  { room_type: "Bedroom", name_cn: "次卧", code: "BR" },
  { room_type: "Living Room", name_cn: "客厅", code: "LR" },
];

const MESH_PO_LABEL_ROWS: Record<string, unknown>[] = [
  { key: "lock", label_cn: "双面锁，居中" },
  { key: "opening_double", label_cn: "对开 Double Draw" },
  { key: "opening_single_left", label_cn: "右锁 Single Left" },
  { key: "opening_single_right", label_cn: "左锁 Single Right" },
  { key: "window_inset_horizontal", label_cn: "框内 Inset Left/Right" },
  { key: "window_inset_vertical", label_cn: "框内 Inset Top/Bottom" },
  { key: "window_outset", label_cn: "框外 Outset" },
  { key: "track_narrow", label_cn: "窄边" },
  { key: "track_wide", label_cn: "宽边" },
  { key: "door_single", label_cn: "配纱窗底轨，单面" },
  { key: "door_double", label_cn: "配纱窗底轨，双面" },
  { key: "remarks_support_frame", label_cn: "带幅框" },
  { key: "remarks_no_support_frame", label_cn: "不带护栏" },
];

const BASE_PANEL_ROW: Record<string, unknown> = {
  id: PO_FIXTURE_PANEL_ID,
  position: 0,
  label: null,
  width_cm: 240,
  height_cm: 130,
  category_id: "cat-air",
  colour_id: "colour-white",
  draw: "Double",
  split_left_cm: null,
  split_right_cm: null,
  opening_type: "window",
  is_l_shape: false,
  draw_rules_exempt: false,
  has_inset_horizontal: false,
  has_inset_vertical: false,
  top_track_install: "front",
  bottom_track_install: "front",
  top_track_concrete: null,
  bottom_track_concrete: null,
  has_support_frame: false,
  frame_top_install: null,
  frame_bottom_install: null,
  frame_side_install: null,
  track_width: null,
  door_base: null,
  blind_code: null,
  is_inverted: null,
  room_id: "room-bedroom",
  room_label: "Bedroom 1",
  mfg_width_cm: 240,
  mfg_height_cm: 130,
  category_config_id: "cat-air",
  category_name: "AirGuard",
  category_vendor_id: "vendor-1",
  category_po_product_label: "AirGuard",
  category_po_model_code: "YX25",
  category_po_mesh_type_cn: "PET 宠物",
  category_po_blinds_cn: "N/A",
  category_po_requires_blind_choice: false,
  category_po_track_cn: "上下轨",
  category_po_door_cn: "N/A",
  category_drill_holes: true,
  category_allows_support_frame: true,
  category_allows_track_choice: false,
  category_allows_door_choice: false,
  category_allows_invert: false,
  colour_config_id: "colour-white",
  colour_name: "White",
  colour_label_cn: "肌肤白 White",
};

const TWO_IN_ONE_PANEL: Record<string, unknown> = {
  category_id: "cat-two",
  category_config_id: "cat-two",
  category_name: "MaxGuard 2-in-1 MeshBlind",
  category_po_product_label: "MaxGuard 2-in-1",
  category_po_model_code: "HM7812FZ",
  category_po_mesh_type_cn: "GDF强力丝",
  category_po_blinds_cn: "TBD",
  category_po_requires_blind_choice: true,
  category_po_track_cn: null,
  category_po_door_cn: null,
  category_drill_holes: false,
  category_allows_support_frame: false,
  category_allows_track_choice: true,
  category_allows_door_choice: true,
  category_allows_invert: true,
  top_track_install: null,
  bottom_track_install: null,
  has_support_frame: null,
  track_width: "narrow",
  door_base: "single",
};

function seedMeshPoFixture(options: {
  panel?: Record<string, unknown>;
  rooms?: Record<string, unknown>[];
  roomTypeLabels?: Record<string, unknown>[];
  meshPoEnabled?: boolean;
} = {}) {
  poFixtureState.rows = {
    orders: [{
      order_reference: "PO-FIXTURE-1",
      po_customer_reference: "CUST-FIXTURE",
      current_status: "po_ready",
      product_line: "mesh",
      mesh_po_enabled: options.meshPoEnabled ?? true,
      freight_mode: "sea",
      delivery_vendor_id: null,
      development: null,
      site_address: null,
      unit_type: null,
      customer_name: "Fixture Customer",
    }],
    procurement_settings: [{
      company_name: "Synthetic QA",
      company_uen: "QA-UEN",
      address_line1: "Line 1",
      address_line2: "Line 2",
      phone: "6222 0000",
      wechat: "qa",
      website: "qa.example",
      curtain_style_cn: null,
      heat_setting_cn: null,
      floor_clearance_cm: null,
      mesh_drill_edge_mm: 300,
      mesh_drill_spacing_mm: 600,
    }],
    rooms: options.rooms ?? BASE_MESH_ROOMS.map((room) => ({ ...room })),
    room_type_labels: options.roomTypeLabels ?? BASE_ROOM_TYPE_LABELS.map((label) => ({ ...label })),
    vendors: [{ id: "vendor-1", name: "Mesh Vendor", internal_ref: "MV" }],
    mesh_po_labels: MESH_PO_LABEL_ROWS.map((label) => ({ ...label })),
    mesh_panels: [{ ...BASE_PANEL_ROW, ...options.panel }],
    manufacture_pos: [],
  };
}

async function loadFixtureLine(): Promise<ManufactureLine> {
  const lines = await loadManufactureLines(PO_FIXTURE_ORDER_ID);
  expect(lines).toHaveLength(1);
  return lines[0];
}

function messagesOf(problems: readonly { message: string }[]): string[] {
  return problems.map((problem) => problem.message);
}

async function expectPageConfirmAndLoaderToAgree(
  effectiveWidthCm = 240,
  effectiveHeightCm = 130,
) {
  const line = await loadFixtureLine();
  const pageProblems = meshPoReadinessForLine(
    line,
    effectiveWidthCm,
    effectiveHeightCm,
  );
  const pageMessages = messagesOf(pageProblems);

  const confirm = checkConfirmPreconditions(
    [line],
    MESH_PO_BOOK,
    "deposit_received",
    overrides(),
  );
  const confirmMessages = confirm.ok ? [] : confirm.reasons;

  const loader = await loadMeshPoInput(PO_FIXTURE_ORDER_ID, PO_FIXTURE_GENERATED_AT);

  expect(pageMessages).toEqual(confirmMessages);
  expect(loader.problems).toEqual(confirmMessages);
  return { line, pageProblems, confirm, loader };
}

beforeEach(() => {
  poFixtureState.rows = {};
  poFixtureState.queriedTables = [];
});

describe("Phase 19 mesh PO readiness agreement", () => {
  it("uses one shared empty result for a complete flagged panel", async () => {
    seedMeshPoFixture();

    const agreed = await expectPageConfirmAndLoaderToAgree();

    expect(agreed.pageProblems).toEqual([]);
    expect(agreed.confirm).toEqual({ ok: true });
    expect(agreed.loader.input).not.toBeNull();
  });

  it("page, confirm and the real loader return identical missing-input A messages", async () => {
    seedMeshPoFixture({
      panel: {
        draw: null,
        top_track_install: null,
        bottom_track_install: null,
        has_support_frame: null,
      },
    });

    const agreed = await expectPageConfirmAndLoaderToAgree();

    expect(agreed.pageProblems.map((problem) => problem.code)).toEqual([
      "missing-draw",
      "missing-top-track-install",
      "missing-bottom-track-install",
      "missing-support-frame",
    ]);
    expect(agreed.loader.problems.join("\n")).toContain("draw is not set.");
    expect(agreed.loader.problems.join("\n")).toContain("top track installation is not set.");
  });

  it("page, confirm and the real loader return identical configuration B messages", async () => {
    seedMeshPoFixture({
      panel: {
        category_po_product_label: null,
        colour_label_cn: null,
      },
    });

    const agreed = await expectPageConfirmAndLoaderToAgree();

    expect(agreed.pageProblems.map((problem) => problem.code)).toEqual([
      "category-missing-po-config",
      "colour-missing-label",
    ]);
    expect(agreed.pageProblems.every((problem) => problem.group === "B")).toBe(true);
    expect(agreed.loader.problems.join("\n")).toContain("missing PO configuration");
    expect(agreed.loader.problems.join("\n")).toContain("has no Chinese PO label");
  });

  it("keeps the consultant's panel name and the raw unsupported draw in the shared message", async () => {
    seedMeshPoFixture({
      panel: {
        label: "bigger window",
        draw: "Single Top",
      },
    });

    const agreed = await expectPageConfirmAndLoaderToAgree();

    expect(messagesOf(agreed.pageProblems)).toEqual([
      "Bedroom 1 bigger window: Single Top is not supported for a mesh PO.",
    ]);
    expect(agreed.loader.problems).toEqual([
      "Bedroom 1 bigger window: Single Top is not supported for a mesh PO.",
    ]);
  });

  it("does not gate or load readiness inputs for an unflagged mesh order", async () => {
    seedMeshPoFixture({
      meshPoEnabled: false,
      panel: {
        draw: "Single Top",
        top_track_install: null,
        bottom_track_install: null,
        has_support_frame: null,
      },
    });

    const line = await loadFixtureLine();
    const confirm = checkConfirmPreconditions(
      [line],
      MESH_PO_BOOK,
      "deposit_received",
      overrides(),
    );

    expect(line.meshPoEnabled).toBe(false);
    expect(line.meshPo).toBeUndefined();
    expect(confirm).toEqual({ ok: true });
    expect(poFixtureState.queriedTables).toEqual(["orders", "mesh_panels"]);
  });

  it("blocks a null panel blind choice on 2-in-1 before confirmation", async () => {
    seedMeshPoFixture({ panel: { ...TWO_IN_ONE_PANEL, blind_code: null } });

    const agreed = await expectPageConfirmAndLoaderToAgree();

    expect(messagesOf(agreed.pageProblems)).toEqual([
      "Bedroom 1 Panel 1: blind choice is not set.",
    ]);
  });

  it.each([
    [60, false],
    [60.1, true],
  ] as const)("uses the width override at the 600/601 mm drilling boundary (%s cm)", async (overrideWidthCm, valid) => {
    seedMeshPoFixture();
    const line = await loadFixtureLine();

    const result = checkConfirmPreconditions(
      [line],
      MESH_PO_BOOK,
      "deposit_received",
      overrides([[PO_FIXTURE_PANEL_ID, { overrideWidthCm }]]),
    );

    expect(result.ok).toBe(valid);
    if (!valid && !result.ok) {
      expect(result.reasons.join("\n")).toContain("manufacturing width is too short for drilling");
    }
  });

  it.each([
    [60, false],
    [60.1, true],
  ] as const)("uses the height override for drilled side frames at the 600/601 mm boundary (%s cm)", async (overrideHeightCm, valid) => {
    seedMeshPoFixture({
      panel: {
        has_support_frame: true,
        frame_top_install: "front",
        frame_bottom_install: "front",
        frame_side_install: "front",
      },
    });
    const line = await loadFixtureLine();

    const result = checkConfirmPreconditions(
      [line],
      MESH_PO_BOOK,
      "deposit_received",
      overrides([[PO_FIXTURE_PANEL_ID, { overrideHeightCm }]]),
    );

    expect(result.ok).toBe(valid);
    if (!valid && !result.ok) {
      expect(result.reasons.join("\n")).toContain("manufacturing height is too short for drilling the side frames");
    }
  });

  it("checks drilling against the inset-adjusted effective size, never the raw measured width", async () => {
    seedMeshPoFixture({
      panel: {
        width_cm: 61.5,
        has_inset_horizontal: true,
        mfg_width_cm: 60,
      },
    });
    const line = await loadFixtureLine();

    const short = checkConfirmPreconditions(
      [line],
      MESH_PO_BOOK,
      "deposit_received",
      overrides(),
    );
    expect(short.ok).toBe(false);
    if (!short.ok) {
      expect(short.reasons.join("\n")).toContain("manufacturing width is too short for drilling");
    }

    const overridden = checkConfirmPreconditions(
      [line],
      MESH_PO_BOOK,
      "deposit_received",
      overrides([[PO_FIXTURE_PANEL_ID, { overrideWidthCm: 60.1 }]]),
    );
    expect(overridden).toEqual({ ok: true });
  });

  it("uses the full order room roster, including an empty room, for numbering problems", async () => {
    seedMeshPoFixture({
      rooms: [
        ...BASE_MESH_ROOMS.map((room) => ({ ...room })),
        { id: "room-bedroom-empty", type: "Bedroom", position: 2, label: "BR1" },
      ],
    });

    const agreed = await expectPageConfirmAndLoaderToAgree();

    expect(agreed.line.meshPo?.context.rooms.map((room) => room.id)).toEqual([
      "room-bedroom",
      "room-living-empty",
      "room-bedroom-empty",
    ]);
    expect(agreed.pageProblems.map((problem) => problem.code)).toContain("room-numbering-problem");
    expect(agreed.loader.problems.join("\n")).toContain("room numbering needs attention");
  });

  it("keeps role guidance off the shared message and links only remedies the role can open", async () => {
    seedMeshPoFixture({
      panel: {
        draw: null,
        category_po_product_label: null,
        colour_label_cn: null,
      },
    });
    const agreed = await expectPageConfirmAndLoaderToAgree();
    const missingDraw = agreed.pageProblems.find((problem) => problem.code === "missing-draw");
    const missingCategory = agreed.pageProblems.find((problem) => problem.code === "category-missing-po-config");
    const missingColour = agreed.pageProblems.find((problem) => problem.code === "colour-missing-label");
    expect(missingDraw).toBeDefined();
    expect(missingCategory).toBeDefined();
    expect(missingColour).toBeDefined();

    const adminA = meshPoBlockerPresentation(missingDraw!, {
      orderId: PO_FIXTURE_ORDER_ID,
      isAdmin: true,
      consultantName: "Mei Chen",
    });
    expect(adminA).toMatchObject({
      message: missingDraw!.message,
      href: `/orders/${PO_FIXTURE_ORDER_ID}/edit`,
      hrefLabel: "Fix on the order",
    });
    expect(adminA.guidance).toBeNull();

    const opsA = meshPoBlockerPresentation(missingDraw!, {
      orderId: PO_FIXTURE_ORDER_ID,
      isAdmin: false,
      consultantName: "Mei Chen",
    });
    expect(opsA.message).toBe(missingDraw!.message);
    expect(opsA.href).toBeUndefined();
    expect(opsA.guidance).toBe("Ask Mei Chen or an admin to fix it on the order.");

    expect(meshPoBlockerPresentation(missingCategory!, {
      orderId: PO_FIXTURE_ORDER_ID,
      isAdmin: true,
      consultantName: "Mei Chen",
    }).href).toBe("/admin/product/mesh");
    expect(meshPoBlockerPresentation(missingColour!, {
      orderId: PO_FIXTURE_ORDER_ID,
      isAdmin: true,
      consultantName: "Mei Chen",
    }).href).toBe("/admin/procurement");

    const opsB = meshPoBlockerPresentation(missingCategory!, {
      orderId: PO_FIXTURE_ORDER_ID,
      isAdmin: false,
      consultantName: "Mei Chen",
    });
    expect(opsB.href).toBeUndefined();
    expect(opsB.guidance).toMatch(/^Ask an admin\b/);
  });
});

describe("Phase 19 readiness edge and independent blockers", () => {
  function confirmOne(lineToCheck: ManufactureLine, book: AllowanceBook = MESH_PO_BOOK) {
    return checkConfirmPreconditions(
      [lineToCheck],
      book,
      "deposit_received",
      overrides(),
    );
  }

  it("refuses a flagged mesh panel whose readiness context is missing", () => {
    const result = confirmOne(line({
      kind: "mesh_panel",
      line: "mesh",
      widthCm: 240,
      heightCm: 130,
      meshPoEnabled: true,
    }));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join("\n")).toContain("mesh PO readiness inputs are missing");
  });

  it("does not add that gate to an unflagged legacy mesh panel", () => {
    const result = confirmOne(line({
      kind: "mesh_panel",
      line: "mesh",
      widthCm: 240,
      heightCm: 130,
      meshPoEnabled: false,
    }));

    expect(result).toEqual({ ok: true });
  });

  it.each([null, 0, -1, 1.5])("refuses a drilled product when the drill edge is %s", async (edge) => {
    seedMeshPoFixture();
    poFixtureState.rows.procurement_settings[0].mesh_drill_edge_mm = edge;
    const loaded = await loadFixtureLine();

    const result = confirmOne(loaded);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join("\n")).toContain("mesh drill edge distance is missing or invalid");
    expect(result.reasons.join("\n")).toContain("positive whole number of millimetres");

    const edgeProblem = meshPoReadinessForLine(loaded, 240, 130)
      .find((problem) => problem.code === "invalid-drill-edge");
    expect(edgeProblem).toBeDefined();
    expect(meshPoBlockerPresentation(edgeProblem!, {
      orderId: PO_FIXTURE_ORDER_ID,
      isAdmin: true,
      consultantName: "Mei Chen",
    })).toMatchObject({
      href: "/admin/procurement",
      hrefLabel: "Fix drill settings",
    });
    expect(meshPoBlockerPresentation(edgeProblem!, {
      orderId: PO_FIXTURE_ORDER_ID,
      isAdmin: false,
      consultantName: "Mei Chen",
    }).guidance).toMatch(/^Ask an admin\b/);
  });

  it("ignores an invalid drill edge on a non-drilled 2-in-1 product", async () => {
    seedMeshPoFixture({
      panel: { ...TWO_IN_ONE_PANEL, blind_code: "NF-0107" },
    });
    poFixtureState.rows.procurement_settings[0].mesh_drill_edge_mm = 0;
    const loaded = await loadFixtureLine();

    expect(confirmOne(loaded)).toEqual({ ok: true });
  });

  it("reports a missing blind choice independently when the mesh allowance is missing", async () => {
    seedMeshPoFixture({ panel: { ...TWO_IN_ONE_PANEL, blind_code: null } });
    const loaded = await loadFixtureLine();

    const result = confirmOne(loaded, { ...MESH_PO_BOOK, mesh: null });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join("\n")).toContain("Mesh allowance is not configured");
    expect(result.reasons.join("\n")).toContain("blind choice is not set.");
  });

  it("reports a missing blind choice independently when the inset deduction is missing", async () => {
    seedMeshPoFixture({
      panel: {
        ...TWO_IN_ONE_PANEL,
        blind_code: null,
        has_inset_horizontal: true,
      },
    });
    const loaded = await loadFixtureLine();
    const noInsetBook: AllowanceBook = {
      ...MESH_PO_BOOK,
      mesh: {
        ...MESH_PO_BOOK.mesh!,
        mfgInsetDeductionCm: null,
      },
    };

    const result = confirmOne(loaded, noInsetBook);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join("\n")).toContain("mesh inset deduction is not configured");
    expect(result.reasons.join("\n")).toContain("blind choice is not set.");
  });

  it("reports a missing blind choice independently when measurements are missing", async () => {
    seedMeshPoFixture({
      panel: {
        ...TWO_IN_ONE_PANEL,
        blind_code: null,
        width_cm: null,
        height_cm: null,
      },
    });
    const loaded = await loadFixtureLine();

    const result = confirmOne(loaded);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reasons.join("\n")).toContain("has no measured width and height");
    expect(result.reasons.join("\n")).toContain("blind choice is not set.");
  });

  it("keeps the actual draw and measured double split in the read-only PO inputs", () => {
    const items = meshPoInputItems({
      lineId: PO_FIXTURE_PANEL_ID,
      kind: "mesh_panel",
      label: "Panel 1",
      description: null,
      sourceWidthCm: 188,
      sourceHeightCm: 130,
      mfgWidthCm: 186.5,
      mfgHeightCm: 130,
      sFold: false,
      draw: null,
      heightBasisLabel: null,
      meshPoEnabled: true,
      meshDraw: "Double",
      meshSplitLeftCm: 64,
      meshSplitRightCm: 124,
      meshPo: {
        drill: false,
        drillEdgeMm: 300,
        supportFrameInput: false,
        trackInput: true,
        doorInput: true,
        requiresBlindChoice: true,
        allowsInvert: true,
        topTrackInstall: null,
        bottomTrackInstall: null,
        topTrackConcrete: null,
        bottomTrackConcrete: null,
        hasSupportFrame: null,
        topFrameInstall: null,
        bottomFrameInstall: null,
        sideFrameInstall: null,
        trackWidth: "narrow",
        doorBase: "single",
        blindCode: "NF-0107",
        isInverted: false,
      },
    });

    expect(items).toContainEqual({ label: "Draw", value: "Double" });
    expect(items).toContainEqual({
      label: "Measured split",
      value: "Left 64 cm / Right 124 cm",
    });
    expect(items).toContainEqual({
      label: "Blind",
      value: "沙色全遮光 NF-0107",
      note: "Blackout — CRM only",
    });
    expect(items).toContainEqual({ label: "Inverted", value: "No" });
  });
});
