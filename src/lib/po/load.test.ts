import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join } from "node:path";

import { isValidElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/window-addons", () => ({ loadWindowCalcAddons: async () => new Map() }));
const state = vi.hoisted(() => ({
  rows: {} as Record<string, Record<string, unknown>[]>,
  queries: [] as { table: string; columns: unknown[][]; filters: unknown[][]; ordering: unknown[][]; joins: unknown[][] }[],
}));
vi.mock("@/lib/db/kysely", () => ({ db: {
  selectFrom(table: string) {
    const query = { table, columns: [] as unknown[][], filters: [] as unknown[][], ordering: [] as unknown[][], joins: [] as unknown[][] };
    state.queries.push(query);
    const chain = {
      innerJoin: (...args: unknown[]) => { query.joins.push(args); return chain; },
      leftJoin: (...args: unknown[]) => { query.joins.push(args); return chain; },
      select: (...args: unknown[]) => { query.columns.push(args); return chain; },
      selectAll: () => chain,
      where: (...args: unknown[]) => { query.filters.push(args); return chain; },
      orderBy: (...args: unknown[]) => { query.ordering.push(args); return chain; },
      execute: async () => state.rows[table] ?? [],
      executeTakeFirst: async () => state.rows[table]?.[0],
    };
    return chain;
  },
} }));

import { loadMeshPoInput, loadPoInput } from "./load";
import { buildPos } from "./build";
import { buildMeshPos } from "./mesh-build";
import { meshPoReadiness, type MeshPoReadinessPanel } from "./mesh-readiness";
import { PoDocument } from "./document";
import { renderPo } from "./render";

beforeEach(() => {
  state.queries = [];
  state.rows = {
    orders: [{ order_reference: "QA-ROOMS", current_status: "po_ready", product_line: "curtain", freight_mode: "sea" }],
    procurement_settings: [{ company_name: "Synthetic QA" }],
    pricing_assumptions: [{ style_multiplier: 20000 }],
    // Saved labels deliberately run against position: the empty room claims
    // Bedroom 2 while the occupied one, added second, is Bedroom 1.
    rooms: [
      { id: "empty", type: "Bedroom", position: 0, label: "Bedroom 2" },
      { id: "occupied", type: "Bedroom", position: 1, label: "Bedroom 1" },
    ],
    room_type_labels: [{ room_type: "Bedroom", name_cn: "次卧", code: "BR" }],
    vendors: [{ id: "vendor", name: "QA Vendor", internal_ref: "QA" }],
    windows: [{ id: "window", position: 0, room_id: "occupied", room_label: "Bedroom 1",
      room_type: "Bedroom", room_position: 1, draw: "Double", day_label: "QA Fabric",
      day_vendor_id: "vendor", mfg_width_cm: 274, mfg_height_cm: 255 }],
  };
});

describe("loadPoInput room roster", () => {
  it.each([
    ["Current group", "Original group", "1077-1 (Current group)"],
    [null, "Original group", "1077-1 (Original group)"],
    [null, null, "1077-1"],
  ])("uses current blind wording %s before historical suffix %s", async (current, historical, expected) => {
    Object.assign(state.rows.windows[0], {
      day_label: null, blind_type_id: "blind", blind_vendor_id: "vendor",
      draw: "Single Left", blind_label: "1077-1",
      blind_disambiguator: current, blind_po_suffix: historical,
    });
    const loaded = await loadPoInput("order-qa", new Date("2026-10-18T00:00:00Z"));
    expect(loaded.problems).toEqual([]);
    expect(loaded.input?.lines).toEqual([
      expect.objectContaining({ kind: "blind", fabricLabel: expected }),
    ]);
  });

  it("loads all order rooms with their labels and builds from the saved numbers", async () => {
    const loaded = await loadPoInput("order-qa", new Date("2026-10-18T00:00:00Z"));
    expect(loaded.problems).toEqual([]);
    expect(loaded.input?.rooms).toEqual(state.rows.rooms);
    expect(loaded.input?.lines).toHaveLength(1);
    expect(state.queries.find((q) => q.table === "rooms")).toEqual({
      table: "rooms", columns: [[["id", "type", "position", "label"]]],
      filters: [["order_id", "=", "order-qa"]],
      ordering: [["position", "asc"]], joins: [],
    });
    const built = buildPos(loaded.input!);
    expect(built.problems).toEqual([]);
    // Position would number this room 2; the saved label keeps it BR1.
    expect(built.pos[0].tables[0].rows[0]).toMatchObject({
      room: "次卧 1 BR1", widthM: "2.74", heightM: "2.55", derived: "5.48",
    });
  });

  it("creates no fabric PO row for a track-only window", async () => {
    // A rail with no covering: it must not reach the fabric vendor — the
    // track order handles it (see track-order-load.test.ts).
    state.rows.windows.push({
      id: "rail", position: 1, room_id: "occupied", room_label: "Bedroom 1",
      room_type: "Bedroom", room_position: 1, track_only: true,
      track_kind: "double", window_label: "Balcony", mfg_width_cm: 298,
      mfg_height_cm: 0,
    });
    const loaded = await loadPoInput("order-qa", new Date("2026-10-18T00:00:00Z"));
    // Exactly one covering survives — the curtain, identified by the fields a
    // PoLine actually carries. No second row: the rail never becomes fabric.
    expect(loaded.input?.lines).toEqual([
      expect.objectContaining({
        roomId: "occupied",
        position: 0,
        kind: "curtain",
        fabricLabel: "QA Fabric",
      }),
    ]);
  });
});

function seedMeshRows() {
  state.rows.orders = [{
    order_reference: "QA-MESH-PO", current_status: "po_ready", product_line: "mesh",
    mesh_po_enabled: true, freight_mode: "sea",
  }];
  state.rows.procurement_settings = [{
    company_name: "Synthetic QA", company_uen: "QA-UEN", address_line1: "Line 1",
    address_line2: "Line 2", phone: "6222 0000", wechat: "qa", website: "qa.example",
    curtain_style_cn: null, heat_setting_cn: null, floor_clearance_cm: null,
    mesh_drill_edge_mm: 300, mesh_drill_spacing_mm: 600,
  }];
  state.rows.rooms = [{ id: "mesh-room", type: "Bedroom", position: 0, label: "Bedroom 1" }];
  state.rows.room_type_labels = [{ room_type: "Bedroom", name_cn: "次卧", code: "BR" }];
  state.rows.vendors = [{ id: "mesh-vendor", name: "Mesh Vendor", internal_ref: "MV" }];
  state.rows.mesh_panels = [{
    id: "panel", position: 0, label: "Mesh panel", width_cm: 188, height_cm: 261.5,
    category_id: "category", colour_id: "colour", draw: "Double",
    split_left_cm: 64, split_right_cm: 124,
    has_inset_horizontal: true, has_inset_vertical: false,
    top_track_install: null, bottom_track_install: null, has_support_frame: null,
    frame_top_install: null, frame_bottom_install: null, frame_side_install: null,
    track_width: null, door_base: "double", blind_code: null,
    room_id: "mesh-room", room_label: "Bedroom 1",
    mfg_width_cm: 186.5, mfg_height_cm: 260,
    category_config_id: "category", category_name: "MaxGuard",
    category_vendor_id: "mesh-vendor", category_po_product_label: "MaxGuard",
    category_po_model_code: "HM6812FW", category_po_mesh_type_cn: "GDF强力丝",
    category_po_blinds_cn: "N/A", category_po_track_cn: "窄边", category_po_door_cn: null,
    category_drill_holes: false, category_allows_support_frame: false,
    category_allows_track_choice: false, category_allows_door_choice: true,
    category_po_requires_blind_choice: false,
    category_allows_invert: false,
    colour_config_id: "colour", colour_name: "Brown", colour_label_cn: "金属咖啡 Bronze",
  }];
  state.rows.mesh_po_labels = [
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
}

describe("loadMeshPoInput", () => {
  it("loads frozen dimensions and the measured split without substituting measured size", async () => {
    seedMeshRows();
    const loaded = await loadMeshPoInput("order-qa", new Date("2026-10-18T00:00:00Z"));
    expect(loaded.problems).toEqual([]);
    expect(loaded.input?.poNumber).toBe("QA-MESH-PO");
    expect(loaded.input?.drillConfig).toEqual({ edgeMm: 300, spacingMm: 600 });
    expect(loaded.input?.vendors[0]).toMatchObject({ name: "Mesh Vendor", internalRef: "MV" });
    expect(loaded.input?.labels).toEqual({
      lock: "双面锁，居中",
      openingDouble: "对开 Double Draw",
      openingSingleLeft: "右锁 Single Left",
      openingSingleRight: "左锁 Single Right",
      windowInsetHorizontal: "框内 Inset Left/Right",
      windowInsetVertical: "框内 Inset Top/Bottom",
      windowOutset: "框外 Outset",
      trackNarrow: "窄边",
      trackWide: "宽边",
      doorSingle: "配纱窗底轨，单面",
      doorDouble: "配纱窗底轨，双面",
      remarksSupportFrame: "带幅框",
      remarksNoSupportFrame: "不带护栏",
    });
    expect(loaded.input?.panels).toEqual([
      expect.objectContaining({
        id: "panel",
        widthCm: 188,
        heightCm: 261.5,
        mfgWidthCm: 186.5,
        mfgHeightCm: 260,
        splitLeftCm: 64,
        splitRightCm: 124,
        blindCode: null,
      }),
    ]);
    const meshQuery = state.queries.find((query) => query.table === "mesh_panels");
    expect(meshQuery?.columns[0]?.[0]).toEqual(expect.arrayContaining([
      "mesh_panels.blind_code as blind_code",
      "mc.po_requires_blind_choice as category_po_requires_blind_choice",
    ]));
    expect(loaded.input?.panels[0].category).toMatchObject({
      name: "MaxGuard",
      vendorId: "mesh-vendor",
      poProductLabel: "MaxGuard",
      poModelCode: "HM6812FW",
      poMeshTypeCn: "GDF强力丝",
      poBlindsCn: "N/A",
      poTrackCn: "窄边",
      poDoorCn: null,
      drill: false,
      supportFrameInput: false,
      trackInput: false,
      doorInput: true,
      requiresBlindChoice: false,
    });
    const built = buildMeshPos(loaded.input!);
    expect(built.problems).toEqual([]);
    expect(built.pos[0].tables[0].rows[0]).toMatchObject({
      widthM: "1.865",
      heightM: "2.6",
      sqm: "4.849",
      opening: "左 63cm；右 123.5cm",
    });
  });

  it("rejects a panel whose frozen dimensions are missing even when measured sizes exist", async () => {
    seedMeshRows();
    state.rows.mesh_panels[0].mfg_width_cm = null;
    state.rows.mesh_panels[0].mfg_height_cm = null;
    const loaded = await loadMeshPoInput("order-qa", new Date("2026-10-18T00:00:00Z"));
    expect(loaded.input).toBeNull();
    expect(loaded.problems.join("\n")).toContain("Bedroom 1");
    expect(loaded.problems.join("\n")).toContain("measured sizes are never a PO fallback");
  });

  it("refuses non-mesh orders and mesh orders not enabled for mesh POs", async () => {
    seedMeshRows();
    state.rows.orders[0].product_line = "curtain";
    const curtain = await loadMeshPoInput("order-qa", new Date("2026-10-18T00:00:00Z"));
    expect(curtain.input).toBeNull();
    expect(curtain.problems.join("\n")).toContain("mesh");

    seedMeshRows();
    state.rows.orders[0].mesh_po_enabled = false;
    const disabled = await loadMeshPoInput("order-qa", new Date("2026-10-18T00:00:00Z"));
    expect(disabled.input).toBeNull();
    expect(disabled.problems.join("\n")).toContain("enabled");
  });

  it("keeps the legacy loader refusing mesh orders", async () => {
    seedMeshRows();
    const legacy = await loadPoInput("order-qa", new Date("2026-10-18T00:00:00Z"));
    expect(legacy.input).toBeNull();
    expect(legacy.problems.join("\n")).toContain("mesh");
  });

  it("returns the shared readiness problems verbatim", async () => {
    seedMeshRows();
    const valid = await loadMeshPoInput("order-qa", new Date("2026-10-18T00:00:00Z"));
    expect(valid.problems).toEqual([]);
    state.rows.mesh_panels[0].draw = "Single Top";
    const loaded = await loadMeshPoInput("order-qa", new Date("2026-10-18T00:00:00Z"));
    const readinessPanel: MeshPoReadinessPanel = {
      ...valid.input!.panels[0],
      draw: "Single Top",
    };
    const expected = meshPoReadiness(readinessPanel, {
      rooms: valid.input!.rooms,
      roomLabels: valid.input!.roomLabels,
      drillEdgeMm: valid.input!.drillConfig.edgeMm,
    }).map((readiness) => readiness.message);
    expect(expected.length).toBeGreaterThan(0);
    expect(loaded.input).toBeNull();
    for (const message of expected) {
      expect(loaded.problems).toContain(message);
    }
  });

  it("names an unnamed mesh panel as Panel N in readiness messages", async () => {
    seedMeshRows();
    state.rows.mesh_panels[0].label = null;
    state.rows.mesh_panels[0].draw = "Single Top";
    const loaded = await loadMeshPoInput("order-qa", new Date("2026-10-18T00:00:00Z"));
    expect(loaded.input).toBeNull();
    expect(loaded.problems).toContain(
      "Bedroom 1 Panel 1: Single Top is not supported for a mesh PO.",
    );
  });

  it.each([
    ["missing", null],
    ["invalid", "not-a-factory-code"],
  ] as const)("refuses a flagged panel with a %s blind choice", async (_state, blindCode) => {
    seedMeshRows();
    state.rows.mesh_panels[0].category_po_requires_blind_choice = true;
    state.rows.mesh_panels[0].blind_code = blindCode;
    const loaded = await loadMeshPoInput("order-qa", new Date("2026-10-18T00:00:00Z"));
    expect(loaded.input).toBeNull();
    expect(loaded.problems.join("\n")).toContain("blind choice");
  });

  it("refuses an incomplete panel when its category has no vendor", async () => {
    seedMeshRows();
    state.rows.mesh_panels[0].category_vendor_id = null;
    const loaded = await loadMeshPoInput("order-qa", new Date("2026-10-18T00:00:00Z"));
    expect(loaded.input).toBeNull();
    expect(loaded.problems.join("\n")).toContain("has no vendor");
  });

  it("refuses when any of the 13 mesh PO labels is missing", async () => {
    seedMeshRows();
    state.rows.mesh_po_labels = state.rows.mesh_po_labels.filter((row) => row.key !== "opening_double");
    const loaded = await loadMeshPoInput("order-qa", new Date("2026-10-18T00:00:00Z"));
    expect(loaded.input).toBeNull();
    expect(loaded.problems.join("\n")).toContain("opening_double");
  });
});

function sampleCategoryFields(
  product: "air" | "home" | "max" | "two",
  vendorId: string,
): Record<string, unknown> {
  const shared = {
    category_vendor_id: vendorId,
    category_allows_invert: false,
    category_po_requires_blind_choice: false,
  };
  if (product === "air") {
    return {
      ...shared,
      category_config_id: "sample-air",
      category_name: "AirGuard",
      category_po_product_label: "AirGuard",
      category_po_model_code: "YX25",
      category_po_mesh_type_cn: "PET 宠物",
      category_po_blinds_cn: "N/A",
      category_po_track_cn: "上下轨",
      category_po_door_cn: "N/A",
      category_drill_holes: true,
      category_allows_support_frame: true,
      category_allows_track_choice: false,
      category_allows_door_choice: false,
    };
  }
  if (product === "home") {
    return {
      ...shared,
      category_config_id: "sample-home",
      category_name: "HomeGuard",
      category_po_product_label: "HomeGuard",
      category_po_model_code: "纱门66",
      category_po_mesh_type_cn: "PET 宠物",
      category_po_blinds_cn: "N/A",
      category_po_track_cn: "上下轨",
      category_po_door_cn: "配纱门下轨",
      category_drill_holes: true,
      category_allows_support_frame: false,
      category_allows_track_choice: false,
      category_allows_door_choice: false,
    };
  }
  if (product === "max") {
    return {
      ...shared,
      category_config_id: "sample-max",
      category_name: "MaxGuard",
      category_po_product_label: "MaxGuard",
      category_po_model_code: "HM6812FW",
      category_po_mesh_type_cn: "GDF强力丝",
      category_po_blinds_cn: "N/A",
      category_po_track_cn: "窄边",
      category_po_door_cn: null,
      category_drill_holes: false,
      category_allows_support_frame: false,
      category_allows_track_choice: false,
      category_allows_door_choice: true,
    };
  }
  return {
    ...shared,
    category_config_id: "sample-two",
    category_name: "MaxGuard 2-in-1 MeshBlind",
    category_po_product_label: "MaxGuard 2-in-1",
    category_po_model_code: "HM7812FZ",
    category_po_mesh_type_cn: "GDF强力丝",
    category_po_blinds_cn: "TBD",
    category_po_track_cn: null,
    category_po_door_cn: null,
    category_drill_holes: false,
    category_allows_support_frame: false,
    category_allows_track_choice: true,
    category_allows_door_choice: true,
    category_allows_invert: true,
    category_po_requires_blind_choice: true,
  };
}

function samplePanelRow(
  product: "air" | "home" | "max" | "two",
  vendorId: string,
  overrides: Record<string, unknown>,
): Record<string, unknown> {
  const colour = product === "home"
    ? { colour_config_id: "white", colour_name: "White", colour_label_cn: "肌肤白 White" }
    : product === "max"
      ? { colour_config_id: "grey", colour_name: "Grey", colour_label_cn: "金属灰 Grey" }
      : product === "two"
        ? { colour_config_id: "brown", colour_name: "Brown", colour_label_cn: "金属咖啡 Bronze" }
        : { colour_config_id: "black", colour_name: "Black", colour_label_cn: "肌肤黑 Black" };
  return {
    id: `sample-${product}`,
    position: 0,
    label: "Mesh panel",
    width_cm: 240,
    height_cm: 130,
    category_id: `sample-${product}`,
    colour_id: colour.colour_config_id,
    draw: "Double",
    split_left_cm: null,
    split_right_cm: null,
    has_inset_horizontal: false,
    has_inset_vertical: false,
    top_track_install: "front",
    bottom_track_install: "front",
    has_support_frame: false,
    frame_top_install: null,
    frame_bottom_install: null,
    frame_side_install: null,
    track_width: null,
    door_base: null,
    blind_code: null,
    room_id: "living",
    room_label: "Living Room",
    mfg_width_cm: 240,
    mfg_height_cm: 130,
    ...sampleCategoryFields(product, vendorId),
    ...colour,
    ...overrides,
  };
}

function seedMeshSampleRows(vendor: { id: string; name: string; internalRef: string }) {
  seedMeshRows();
  state.rows.vendors = [{
    id: vendor.id,
    name: vendor.name,
    name_cn: null,
    address_cn: null,
    phone: null,
    internal_ref: vendor.internalRef,
  }];
  state.rows.rooms = [
    { id: "living", type: "Living Room", position: 0, label: "Living Room" },
    { id: "bedroom", type: "Bedroom", position: 1, label: "Bedroom 1" },
    { id: "master", type: "Master Bedroom", position: 2, label: "Master Bedroom" },
    { id: "balcony", type: "Balcony", position: 3, label: "Balcony" },
  ];
  state.rows.room_type_labels = [
    { room_type: "Living Room", name_cn: "客厅", code: "LR" },
    { room_type: "Bedroom", name_cn: "次卧", code: "BR" },
    { room_type: "Master Bedroom", name_cn: "主卧", code: "MB" },
    { room_type: "Balcony", name_cn: "阳台", code: "BAL" },
  ];
  state.rows.mesh_panels = [
    samplePanelRow("air", vendor.id, {
      id: "air-plain",
      room_id: "living",
      position: 0,
      width_cm: 240,
      height_cm: 85,
      mfg_width_cm: 240,
      mfg_height_cm: 85,
    }),
    samplePanelRow("air", vendor.id, {
      id: "air-worst",
      room_id: "living",
      position: 1,
      width_cm: 188,
      height_cm: 131.5,
      mfg_width_cm: 186.5,
      mfg_height_cm: 130,
      split_left_cm: 64,
      split_right_cm: 124,
      has_inset_horizontal: true,
      has_inset_vertical: true,
      top_track_install: "front",
      bottom_track_install: "downward",
      has_support_frame: true,
      frame_top_install: "upward",
      frame_bottom_install: "front",
      frame_side_install: "outward",
    }),
    samplePanelRow("air", vendor.id, {
      id: "air-tall",
      room_id: "living",
      position: 2,
      width_cm: 201.5,
      height_cm: 136.5,
      mfg_width_cm: 200,
      mfg_height_cm: 135,
      split_left_cm: 70,
      split_right_cm: 130,
      has_inset_horizontal: true,
      has_inset_vertical: true,
      top_track_install: "upward",
      bottom_track_install: "downward",
      has_support_frame: true,
      frame_top_install: "upward",
      frame_bottom_install: "downward",
      frame_side_install: "outward",
    }),
    samplePanelRow("home", vendor.id, {
      id: "home-1",
      room_id: "bedroom",
      room_label: "Bedroom 1",
      position: 0,
      draw: "Single Left",
      width_cm: 185,
      height_cm: 130,
      mfg_width_cm: 185,
      mfg_height_cm: 130,
      top_track_install: "upward",
      bottom_track_install: "front",
      has_support_frame: null,
    }),
    samplePanelRow("home", vendor.id, {
      id: "home-2",
      room_id: "bedroom",
      room_label: "Bedroom 1",
      position: 1,
      draw: "Single Right",
      width_cm: 210,
      height_cm: 125,
      mfg_width_cm: 210,
      mfg_height_cm: 125,
      top_track_install: "front",
      bottom_track_install: "downward",
      has_support_frame: null,
    }),
    samplePanelRow("max", vendor.id, {
      id: "max-1",
      room_id: "master",
      room_label: "Master Bedroom",
      position: 0,
      draw: "Single Right",
      width_cm: 251,
      height_cm: 131.5,
      mfg_width_cm: 251,
      mfg_height_cm: 130,
      has_inset_vertical: true,
      top_track_install: null,
      bottom_track_install: null,
      has_support_frame: null,
      door_base: "double",
    }),
    samplePanelRow("two", vendor.id, {
      id: "two-1",
      room_id: "balcony",
      room_label: "Balcony",
      position: 0,
      width_cm: 210,
      height_cm: 240,
      mfg_width_cm: 210,
      mfg_height_cm: 240,
      top_track_install: null,
      bottom_track_install: null,
      has_support_frame: null,
      track_width: "wide",
      door_base: "single",
      blind_code: "LV03-0107",
    }),
    samplePanelRow("two", vendor.id, {
      id: "two-2",
      room_id: "balcony",
      room_label: "Balcony",
      position: 1,
      width_cm: 150,
      height_cm: 180,
      mfg_width_cm: 150,
      mfg_height_cm: 180,
      top_track_install: null,
      bottom_track_install: null,
      has_support_frame: null,
      track_width: "narrow",
      door_base: "double",
      blind_code: "NF-0107",
    }),
  ];
}

function samplePdfPath(target: string, vendorKey: string): string {
  if (extname(target).toLowerCase() === ".pdf") {
    const extension = extname(target);
    return join(
      dirname(target),
      `${basename(target, extension)}-${vendorKey}${extension}`,
    );
  }
  return join(target, `mesh-po-${vendorKey}.pdf`);
}

function expectRealPdf(bytes: Buffer) {
  expect(bytes.subarray(0, 5).toString("latin1")).toBe("%PDF-");
  expect(bytes.subarray(bytes.length - 32).toString("latin1")).toContain("%%EOF");
  expect(bytes.length).toBeGreaterThan(10_000);
  const pageObjects = bytes.toString("latin1").match(/\/Type\s*\/Page\b/g) ?? [];
  expect(pageObjects.length).toBeGreaterThanOrEqual(2);
}

function elementText(node: unknown): string {
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(elementText).join("\n");
  if (isValidElement(node)) {
    if (
      typeof node.type === "function" &&
      (node.type.name === "Table" || node.type.name === "MeshTable")
    ) {
      return elementText(Reflect.apply(node.type, undefined, [node.props]));
    }
    return elementText((node.props as { children?: unknown }).children);
  }
  return "";
}

describe("mesh PO PDF sample fixture", () => {
  it.each([
    ["chengzhong", { id: "vendor-chengzhong", name: "ChengZhong", internalRef: "CZ" }],
    ["hmer", { id: "vendor-hmer", name: "HMER", internalRef: "HMER" }],
  ] as const)("renders a real multi-page single-vendor PDF for %s", async (vendorKey, vendor) => {
    seedMeshSampleRows(vendor);
    const loaded = await loadMeshPoInput("order-qa", new Date("2026-10-18T00:00:00Z"));
    expect(loaded.problems).toEqual([]);

    expect(loaded.input?.panels.filter((panel) => panel.category?.requiresBlindChoice)).toEqual([
      expect.objectContaining({ id: "two-1", blindCode: "LV03-0107" }),
      expect.objectContaining({ id: "two-2", blindCode: "NF-0107" }),
    ]);

    const built = buildMeshPos(loaded.input!);
    expect(built.problems).toEqual([]);
    expect(built.pos).toHaveLength(1);
    expect(built.pos[0].vendor.name).toBe(vendor.name);
    expect(built.pos[0].tables).toHaveLength(1);
    expect(built.pos[0].tables[0].rows).toHaveLength(8);

    const rows = built.pos[0].tables[0].rows;
    expect(rows.some((row) => row.product === "MaxGuard 2-in-1")).toBe(true);
    const worst = rows.find((row) => row.product === "AirGuard" && row.widthM === "1.865");
    expect(worst).toMatchObject({
      opening: "左 63cm；右 123.5cm",
      windowType: "框内 Inset Left/Right；框内 Inset Top/Bottom",
    });
    expect(worst?.drillHoles.split("\n")).toHaveLength(5);

    const documentText = elementText(PoDocument({ data: built.pos[0] }));
    const expectedVendor = vendorKey === "chengzhong"
      ? { nameCn: "天蓝蓝", name: "SkyBlue Window Mesh" }
      : { nameCn: "好梦来", name: "Hmer" };
    expect(documentText).toContain(expectedVendor.nameCn);
    expect(documentText).toContain(expectedVendor.name);
    const vendorBlock = documentText.split("供应商 Vendor")[1]?.split("Internal Ref")[0] ?? "";
    expect(vendorBlock).not.toContain(vendor.name);
    expect(rows.map((row) => row.blinds)).toContain("沙色半遮光 LV03-0107");
    expect(rows.map((row) => row.blinds)).toContain("沙色全遮光 NF-0107");
    expect(documentText).toContain("MESH");
    expect(documentText).toContain("开发");
    const compactDocumentText = documentText.replace(/\s+/g, "");
    expect(compactDocumentText).toContain("沙色半遮光LV03-0107");
    expect(compactDocumentText).toContain("沙色全遮光NF-0107");
    expect(documentText).not.toContain("Blackout");
    expect(documentText).not.toContain("TBD");
    expect(documentText).not.toContain("订单资料");

    const pdf = await renderPo(built.pos[0]);
    expectRealPdf(pdf);

    const target = process.env.MESH_PO_SAMPLE_PATH;
    if (target) {
      const outputPath = samplePdfPath(target, vendorKey);
      mkdirSync(dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, pdf);
    }
  }, 20_000);
});
