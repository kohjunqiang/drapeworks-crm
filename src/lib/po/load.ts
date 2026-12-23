import "server-only";

// The single reader of "what goes on this order's purchase orders".
//
// Same arrangement as manufacture/load.ts, for the same reason: the generate
// action writes the documents and the frozen screen explains why there are
// none. If those two assembled their own inputs they could disagree — the
// screen listing one missing label while generation refuses over another — and
// the person trying to fix it would be chasing a moving target.
//
// buildPos is pure and decides nothing about the world; this module is the
// world. Missing source data comes back as a PROBLEM STRING; missing optional
// Chinese wording falls back to the English value already recorded on the
// order, so an incomplete translation cannot prevent generation.

import { sql } from "kysely";
import { db } from "@/lib/db/kysely";
import { loadWindowCalcAddons } from "@/lib/db/window-addons";
import type { RoomType } from "@/lib/db/schema";
import { STATUS_LABELS, statusIndex } from "@/lib/status-flow";
import { meshPanelLabel, windowLabel } from "@/lib/orders/window-label";
import { customerReference } from "./customer-reference";
import { resolveTrackOptions } from "./track-options";
import type { MeshPoInput, MeshPoLabels } from "./mesh-build";
import {
  meshPoReadiness,
  type MeshPoReadinessPanel,
} from "./mesh-readiness";

import {
  BLIND_CONTROL_LABEL_KEYS,
  blindControlLabel,
  procurementLabel,
  type PoInput,
  type PoLine,
  type PoRoomLabel,
  type PoVendor,
} from "./build";

export type PoLoad = {
  /** Null when the order cannot produce a document at all; see `problems`. */
  input: PoInput | null;
  problems: string[];
};

export type MeshPoLoad = {
  input: MeshPoInput | null;
  problems: string[];
};

// Positions are 0-based in the database and 1-based on every screen, and this
// string is read beside the reconciliation grid.
function locate(
  roomLabel: string,
  position: number,
  windowName?: string | null,
): string {
  return `${roomLabel} ${windowLabel(position, windowName)}`;
}

export async function loadPoInput(
  orderId: string,
  generatedAt: Date,
): Promise<PoLoad> {
  const order = await db
    .selectFrom("orders")
    .innerJoin("customers", "customers.id", "orders.customer_id")
    .select([
      "orders.order_reference as order_reference",
      "orders.po_customer_reference as po_customer_reference",
      "orders.current_status as current_status",
      "orders.freight_mode as freight_mode",
      "orders.product_line as product_line",
      "orders.delivery_vendor_id as delivery_vendor_id",
      "orders.development as development",
      "orders.site_address as site_address",
      "orders.unit_type as unit_type",
      "customers.name as customer_name",
    ])
    .where("orders.id", "=", orderId)
    .executeTakeFirst();

  if (!order) return { input: null, problems: ["That order no longer exists."] };

  const problems: string[] = [];

  // Nothing is frozen before sent_to_vendor, so there are no manufacturing
  // dimensions to print — only candidates, which is precisely what must never
  // reach a factory.
  if (statusIndex(order.current_status) < statusIndex("po_ready")) {
    problems.push(
      `This order is at "${STATUS_LABELS[order.current_status]}". Its manufacturing measurements are not frozen yet, so there is nothing to send a vendor.`,
    );
  }

  const poNumber = order.order_reference?.trim() ?? "";
  if (!poNumber) {
    problems.push(
      "This order has no PO number. Enter and save a PO number above before generating.",
    );
  }

  // Mesh is not modelled on the document: PoLine.kind is curtain or blind, the
  // fourth column is 面料米数 or 平方, and no sample carries a mesh panel.
  // po_type_labels keeps a null `mesh` row so the eventual answer has somewhere
  // to go. Saying so is much better than generating an empty document.
  if (order.product_line === "mesh") {
    problems.push(
      "This is a mesh order. Purchase orders cover curtains and blinds only — mesh panels are not on the document yet.",
    );
    return { input: null, problems };
  }

  const [
    settings,
    assumptions,
    rooms,
    roomLabelRows,
    typeLabelRows,
    openingRows,
    vendorRows,
    delivery,
  ] = await Promise.all([
      db
        .selectFrom("procurement_settings")
        .selectAll()
        .where("singleton", "=", true)
        .executeTakeFirst(),
      db
        .selectFrom("pricing_assumptions")
        .select("style_multiplier")
        .executeTakeFirst(),
      // Query rooms directly so empty rooms retain their order-wide number.
      db.selectFrom("rooms")
        .select(["id", "type", "position", "label"])
        .where("order_id", "=", orderId)
        .orderBy("position", "asc")
        .execute(),
      db.selectFrom("room_type_labels").select(["room_type", "name_cn", "code"]).execute(),
      db.selectFrom("po_type_labels").select(["key", "label_cn"]).execute(),
      db.selectFrom("po_opening_labels").select(["draw", "label_cn"]).execute(),
      // Archived vendors included: an order placed before a vendor was archived
      // still has to name that vendor on its document.
      db
        .selectFrom("vendors")
        .select(["id", "name", "name_cn", "address_cn", "phone", "internal_ref"])
        .execute(),
      // Where this order ships. The one it names, or — far more often — the
      // one marked default, which a unique partial index guarantees there is at
      // most one of, so this cannot silently pick between two.
      //
      // An order's own choice is honoured even if that address has since been
      // archived: it is where the goods are going, and quietly redirecting a
      // shipment to a different warehouse because somebody tidied up an admin
      // screen is not a correction. Archiving only stops it being CHOSEN.
      order.delivery_vendor_id
        ? db
            .selectFrom("delivery_vendors")
            .select(["shipping_mark_cn", "address_cn", "recipient_cn", "phone"])
            .where("id", "=", order.delivery_vendor_id)
            .executeTakeFirst()
        : db
            .selectFrom("delivery_vendors")
            .select(["shipping_mark_cn", "address_cn", "recipient_cn", "phone"])
            .where("is_default", "=", true)
            .where("is_active", "=", true)
            .executeTakeFirst(),
    ]);

  if (!settings) {
    problems.push(
      "The company letterhead has not been set up. Fill it in under Admin → Procurement before generating.",
    );
  }
  if (!assumptions) {
    problems.push(
      "There are no pricing assumptions, so the fullness (窗帘褶皱) that every curtain is cut to is unknown.",
    );
  }

  const typeLabels = new Map(typeLabelRows.map((r) => [r.key, r.label_cn]));
  const openingLabels = new Map(openingRows.map((r) => [r.draw, r.label_cn]));
  const roomLabels = new Map<string, PoRoomLabel>(
    roomLabelRows.map((r) => [
      r.room_type as RoomType,
      { nameCn: r.name_cn, code: r.code },
    ]),
  );

  const { lines, problems: lineProblems } = await loadLines(
    orderId,
    typeLabels,
    openingLabels,
  );
  problems.push(...lineProblems);

  // Only when nothing else has already said why. Every skipped window has named
  // itself above, and repeating the total underneath reads as a second, separate
  // fault — the list is meant to be a to-do, not an echo.
  if (lines.length === 0 && lineProblems.length === 0) {
    problems.push(
      "This order has nothing a vendor could make: no window carries a curtain or a blind.",
    );
  }

  // Any problem at all means no input: this module hands back a document's
  // worth of facts or a list of what is wrong, never a half of each.
  if (problems.length > 0 || !settings || !assumptions) {
    return { input: null, problems: [...new Set(problems)] };
  }

  // Notes carried forward from the documents currently in force, per vendor, so
  // that regenerating after an amendment does not silently drop the Night
  // sample's 都要绑带 off the reissued page.
  const current = await db
    .selectFrom("manufacture_pos")
    .select(["vendor_id", "category", "notes"])
    .where("order_id", "=", orderId)
    .where("superseded_at", "is", null)
    .execute();
  const notesByDocument = new Map<string, string | null>();
  for (const row of current) {
    if (row.vendor_id && row.category) {
      notesByDocument.set(`${row.vendor_id}:${row.category}`, row.notes);
    }
  }

  const vendors: PoVendor[] = vendorRows.map((v) => ({
    id: v.id,
    name: v.name,
    nameCn: v.name_cn,
    addressCn: v.address_cn,
    phone: v.phone,
    internalRef: v.internal_ref,
  }));

  return {
    input: {
      settings: {
        companyName: settings.company_name,
        companyUen: settings.company_uen,
        addressLine1: settings.address_line1,
        addressLine2: settings.address_line2,
        phone: settings.phone,
        wechat: settings.wechat,
        website: settings.website,
        curtainStyleCn: settings.curtain_style_cn,
        heatSettingCn: settings.heat_setting_cn,
        floorClearanceCm: settings.floor_clearance_cm,
      },
      poNumber,
      custRef: customerReference(order),
      generatedAt,
      freightMode: order.freight_mode,
      // The current 收货地址. Null is not a refusal: the block is air-only and
      // every line in it is optional on the samples, so a document without one
      // is a document with no delivery block — not a wrong one.
      delivery: delivery
        ? {
            airShippingMark: delivery.shipping_mark_cn,
            warehouseAddressCn: delivery.address_cn,
            recipientCn: delivery.recipient_cn,
            phone: delivery.phone,
          }
        : null,
      fullnessBps: assumptions.style_multiplier,
      vendors,
      roomLabels,
      rooms,
      lines,
      notesByDocument,
    },
    problems: [],
  };
}

function resolveMeshPoLabels(
  rows: readonly { key: string; label_cn: string }[],
): { labels: MeshPoLabels | null; missing: string[] } {
  const byKey = new Map(rows.map((row) => [row.key, row.label_cn]));
  const labels = {
    lock: byKey.get("lock") ?? null,
    openingDouble: byKey.get("opening_double") ?? null,
    openingSingleLeft: byKey.get("opening_single_left") ?? null,
    openingSingleRight: byKey.get("opening_single_right") ?? null,
    windowInsetHorizontal: byKey.get("window_inset_horizontal") ?? null,
    windowInsetVertical: byKey.get("window_inset_vertical") ?? null,
    windowOutset: byKey.get("window_outset") ?? null,
    trackNarrow: byKey.get("track_narrow") ?? null,
    trackWide: byKey.get("track_wide") ?? null,
    doorSingle: byKey.get("door_single") ?? null,
    doorDouble: byKey.get("door_double") ?? null,
    remarksSupportFrame: byKey.get("remarks_support_frame") ?? null,
    remarksNoSupportFrame: byKey.get("remarks_no_support_frame") ?? null,
  };
  const storedKeys: Record<keyof MeshPoLabels, string> = {
    lock: "lock",
    openingDouble: "opening_double",
    openingSingleLeft: "opening_single_left",
    openingSingleRight: "opening_single_right",
    windowInsetHorizontal: "window_inset_horizontal",
    windowInsetVertical: "window_inset_vertical",
    windowOutset: "window_outset",
    trackNarrow: "track_narrow",
    trackWide: "track_wide",
    doorSingle: "door_single",
    doorDouble: "door_double",
    remarksSupportFrame: "remarks_support_frame",
    remarksNoSupportFrame: "remarks_no_support_frame",
  };
  const missing = Object.entries(labels)
    .filter(([, value]) => value == null)
    .map(([key]) => storedKeys[key as keyof MeshPoLabels]);
  if (missing.length > 0) return { labels: null, missing };
  return { labels: labels as MeshPoLabels, missing: [] };
}

type MeshPoNoteRow = {
  vendor_id: string | null;
  category: string | null;
  notes: string | null;
  superseded_at: Date | null;
};

/**
 * Vendor-facing notes carried forward into a regeneration, keyed vendor:category.
 *
 * Rows must be newest-first. A current row always wins — even when its notes
 * are null, because that is the state of the document in force. When a failed
 * reissue leaves no current row, the newest superseded row is the retry's
 * fallback so the wording somebody edited onto the last PDF is not silently
 * lost.
 */
export function meshPoNotesByDocument(
  rows: readonly MeshPoNoteRow[],
): Map<string, string | null> {
  const currentNotes = new Map<string, string | null>();
  const supersededNotes = new Map<string, string | null>();
  for (const row of rows) {
    if (!row.vendor_id || !row.category) continue;
    const key = `${row.vendor_id}:${row.category}`;
    if (row.superseded_at == null) {
      currentNotes.set(key, row.notes);
    } else if (!supersededNotes.has(key)) {
      supersededNotes.set(key, row.notes);
    }
  }
  const notesByDocument = new Map<string, string | null>();
  for (const key of new Set([...currentNotes.keys(), ...supersededNotes.keys()])) {
    notesByDocument.set(
      key,
      currentNotes.has(key) ? currentNotes.get(key)! : supersededNotes.get(key)!,
    );
  }
  return notesByDocument;
}

export async function loadMeshPoInput(
  orderId: string,
  generatedAt: Date,
): Promise<MeshPoLoad> {
  const order = await db
    .selectFrom("orders")
    .innerJoin("customers", "customers.id", "orders.customer_id")
    .select([
      "orders.order_reference as order_reference",
      "orders.po_customer_reference as po_customer_reference",
      "orders.current_status as current_status",
      "orders.freight_mode as freight_mode",
      "orders.product_line as product_line",
      "orders.mesh_po_enabled as mesh_po_enabled",
      "orders.delivery_vendor_id as delivery_vendor_id",
      "orders.development as development",
      "orders.site_address as site_address",
      "orders.unit_type as unit_type",
      "customers.name as customer_name",
    ])
    .where("orders.id", "=", orderId)
    .executeTakeFirst();

  if (!order) return { input: null, problems: ["That order no longer exists."] };

  const problems: string[] = [];

  if (statusIndex(order.current_status) < statusIndex("po_ready")) {
    problems.push(
      `This order is at "${STATUS_LABELS[order.current_status]}". Its manufacturing measurements are not frozen yet, so there is nothing to send a vendor.`,
    );
  }

  const poNumber = order.order_reference?.trim() ?? "";
  if (!poNumber) {
    problems.push(
      "This order has no PO number. Enter and save a PO number above before generating.",
    );
  }

  if (order.product_line !== "mesh") {
    problems.push(
      "This is not a mesh order. Mesh purchase orders require a mesh order.",
    );
    return { input: null, problems: [...new Set(problems)] };
  }
  if (!order.mesh_po_enabled) {
    problems.push(
      "This mesh order is not enabled for generated mesh purchase orders. Existing mesh orders continue to be typed by hand.",
    );
    return { input: null, problems: [...new Set(problems)] };
  }

  const [
    settings,
    rooms,
    roomLabelRows,
    meshLabelRows,
    vendorRows,
    delivery,
    panelRows,
  ] = await Promise.all([
    db
      .selectFrom("procurement_settings")
      .selectAll()
      .where("singleton", "=", true)
      .executeTakeFirst(),
    db.selectFrom("rooms")
      .select(["id", "type", "position", "label"])
      .where("order_id", "=", orderId)
      .orderBy("position", "asc")
      .execute(),
    db.selectFrom("room_type_labels").select(["room_type", "name_cn", "code"]).execute(),
    db.selectFrom("mesh_po_labels").select(["key", "label_cn"]).execute(),
    db
      .selectFrom("vendors")
      .select(["id", "name", "name_cn", "address_cn", "phone", "internal_ref"])
      .execute(),
    order.delivery_vendor_id
      ? db
          .selectFrom("delivery_vendors")
          .select(["shipping_mark_cn", "address_cn", "recipient_cn", "phone"])
          .where("id", "=", order.delivery_vendor_id)
          .executeTakeFirst()
      : db
          .selectFrom("delivery_vendors")
          .select(["shipping_mark_cn", "address_cn", "recipient_cn", "phone"])
          .where("is_default", "=", true)
          .where("is_active", "=", true)
          .executeTakeFirst(),
    db.selectFrom("mesh_panels")
      .innerJoin("rooms", "rooms.id", "mesh_panels.room_id")
      .leftJoin("mesh_categories as mc", "mc.id", "mesh_panels.category_id")
      .leftJoin("mesh_colours as mcol", "mcol.id", "mesh_panels.colour_id")
      .leftJoin("manufacture_measurements as mm", (join) =>
        join
          .onRef("mm.mesh_panel_id", "=", "mesh_panels.id")
          .on("mm.order_id", "=", orderId),
      )
      .select([
        "mesh_panels.id as id",
        "mesh_panels.position as position",
        "mesh_panels.label as label",
        "mesh_panels.width_cm as width_cm",
        "mesh_panels.height_cm as height_cm",
        "mesh_panels.category_id as category_id",
        "mesh_panels.colour_id as colour_id",
        "mesh_panels.draw as draw",
        "mesh_panels.split_left_cm as split_left_cm",
        "mesh_panels.split_right_cm as split_right_cm",
        "mesh_panels.has_inset_horizontal as has_inset_horizontal",
        "mesh_panels.has_inset_vertical as has_inset_vertical",
        "mesh_panels.top_track_install as top_track_install",
        "mesh_panels.bottom_track_install as bottom_track_install",
        "mesh_panels.has_support_frame as has_support_frame",
        "mesh_panels.frame_top_install as frame_top_install",
        "mesh_panels.frame_bottom_install as frame_bottom_install",
        "mesh_panels.frame_side_install as frame_side_install",
        "mesh_panels.track_width as track_width",
        "mesh_panels.door_base as door_base",
        "mesh_panels.blind_code as blind_code",
        "rooms.id as room_id",
        "rooms.label as room_label",
        "mm.mfg_width_cm as mfg_width_cm",
        "mm.mfg_height_cm as mfg_height_cm",
        "mc.id as category_config_id",
        "mc.name as category_name",
        "mc.vendor_id as category_vendor_id",
        "mc.po_product_label as category_po_product_label",
        "mc.po_model_code as category_po_model_code",
        "mc.po_mesh_type_cn as category_po_mesh_type_cn",
        "mc.po_blinds_cn as category_po_blinds_cn",
        "mc.po_requires_blind_choice as category_po_requires_blind_choice",
        "mc.po_track_cn as category_po_track_cn",
        "mc.po_door_cn as category_po_door_cn",
        "mc.drill_holes as category_drill_holes",
        "mc.allows_support_frame as category_allows_support_frame",
        "mc.allows_track_choice as category_allows_track_choice",
        "mc.allows_door_choice as category_allows_door_choice",
        "mc.allows_invert as category_allows_invert",
        "mcol.id as colour_config_id",
        "mcol.name as colour_name",
        "mcol.label_cn as colour_label_cn",
      ])
      .where("rooms.order_id", "=", orderId)
      .orderBy("rooms.position", "asc")
      .orderBy("mesh_panels.position", "asc")
      .execute(),
  ]);

  if (!settings) {
    problems.push(
      "The company letterhead has not been set up. Fill it in under Admin → Procurement before generating.",
    );
  }

  const roomLabels = new Map<string, PoRoomLabel>(
    roomLabelRows.map((r) => [
      r.room_type as RoomType,
      { nameCn: r.name_cn, code: r.code },
    ]),
  );
  const { labels, missing: missingLabels } = resolveMeshPoLabels(meshLabelRows);
  if (missingLabels.length > 0) {
    problems.push(
      `The mesh PO labels are missing: ${missingLabels.join(", ")}. Complete them under Admin → Procurement before generating.`,
    );
  }

  const panels: MeshPoReadinessPanel[] = panelRows.map((row) => ({
    id: row.id,
    displayLabel: `${row.room_label} ${meshPanelLabel(row.position, row.label)}`,
    roomId: row.room_id,
    position: row.position,
    draw: row.draw as MeshPoReadinessPanel["draw"],
    categoryId: row.category_id,
    colourId: row.colour_id,
    category: row.category_config_id == null
      ? null
      : {
          id: row.category_config_id,
          name: row.category_name ?? "",
          vendorId: row.category_vendor_id ?? null,
          poProductLabel: row.category_po_product_label ?? null,
          poModelCode: row.category_po_model_code ?? null,
          poMeshTypeCn: row.category_po_mesh_type_cn ?? null,
          poBlindsCn: row.category_po_blinds_cn ?? null,
          requiresBlindChoice: row.category_po_requires_blind_choice === true,
          poTrackCn: row.category_po_track_cn ?? null,
          poDoorCn: row.category_po_door_cn ?? null,
          drill: row.category_drill_holes === true,
          supportFrameInput: row.category_allows_support_frame === true,
          trackInput: row.category_allows_track_choice === true,
          doorInput: row.category_allows_door_choice === true,
        },
    colour: row.colour_config_id == null
      ? null
      : {
          id: row.colour_config_id,
          name: row.colour_name ?? "",
          labelCn: row.colour_label_cn ?? null,
        },
    mfgWidthCm: row.mfg_width_cm,
    mfgHeightCm: row.mfg_height_cm,
    widthCm: row.width_cm,
    heightCm: row.height_cm,
    splitLeftCm: row.split_left_cm,
    splitRightCm: row.split_right_cm,
    hasInsetHorizontal: row.has_inset_horizontal,
    hasInsetVertical: row.has_inset_vertical,
    topTrackInstall: row.top_track_install as MeshPoReadinessPanel["topTrackInstall"],
    bottomTrackInstall: row.bottom_track_install as MeshPoReadinessPanel["bottomTrackInstall"],
    hasSupportFrame: row.has_support_frame,
    topFrameInstall: row.frame_top_install as MeshPoReadinessPanel["topFrameInstall"],
    bottomFrameInstall: row.frame_bottom_install as MeshPoReadinessPanel["bottomFrameInstall"],
    sideFrameInstall: row.frame_side_install as MeshPoReadinessPanel["sideFrameInstall"],
    blindCode: row.blind_code ?? null,
    trackWidth: row.track_width as MeshPoReadinessPanel["trackWidth"],
    doorBase: row.door_base as MeshPoReadinessPanel["doorBase"],
  }));

  const vendorIds = new Set(vendorRows.map((vendor) => vendor.id));
  for (const panel of panels) {
    const readinessProblems = meshPoReadiness(panel, {
      rooms,
      roomLabels,
      drillEdgeMm: settings?.mesh_drill_edge_mm ?? 0,
    });
    problems.push(...readinessProblems.map((readiness) => readiness.message));

    if (panel.mfgWidthCm == null || panel.mfgHeightCm == null) {
      problems.push(
        `${panel.displayLabel} has no frozen manufacturing measurement row. Freeze manufacturing before generating; measured sizes are never a PO fallback.`,
      );
    }
    if (panel.category != null) {
      if (!panel.category.vendorId) {
        problems.push(
          `${panel.displayLabel} has no vendor. Set one on its mesh category before generating.`,
        );
      } else if (!vendorIds.has(panel.category.vendorId)) {
        problems.push(
          `${panel.displayLabel} points at a vendor that no longer exists. Set its mesh category to a current vendor before generating.`,
        );
      }
    }
  }

  if (panels.length === 0) {
    problems.push(
      "This order has no mesh panels, so there is nothing to order for it.",
    );
  }

  if (problems.length > 0 || !settings || !labels) {
    return { input: null, problems: [...new Set(problems)] };
  }

  // Ordering is done by Postgres on the timestamptz itself — not the
  // minute-precision label shown in the UI — so regenerations close together
  // do not lose their order before the carry-forward helper reads them.
  const meshPoRows = await db
    .selectFrom("manufacture_pos")
    .select(["vendor_id", "category", "notes", "generated_at", "superseded_at"])
    .where("order_id", "=", orderId)
    .where("category", "=", "mesh")
    .orderBy("generated_at", "desc")
    .execute();
  const notesByDocument = meshPoNotesByDocument(meshPoRows);

  const vendors: PoVendor[] = vendorRows.map((v) => ({
    id: v.id,
    name: v.name,
    nameCn: v.name_cn,
    addressCn: v.address_cn,
    phone: v.phone,
    internalRef: v.internal_ref,
  }));

  return {
    input: {
      settings: {
        companyName: settings.company_name,
        companyUen: settings.company_uen,
        addressLine1: settings.address_line1,
        addressLine2: settings.address_line2,
        phone: settings.phone,
        wechat: settings.wechat,
        website: settings.website,
        curtainStyleCn: settings.curtain_style_cn,
        heatSettingCn: settings.heat_setting_cn,
        floorClearanceCm: settings.floor_clearance_cm,
      },
      poNumber,
      custRef: customerReference(order),
      generatedAt,
      freightMode: order.freight_mode,
      delivery: delivery
        ? {
            airShippingMark: delivery.shipping_mark_cn,
            warehouseAddressCn: delivery.address_cn,
            recipientCn: delivery.recipient_cn,
            phone: delivery.phone,
          }
        : null,
      vendors,
      roomLabels,
      rooms,
      labels,
      drillConfig: {
        edgeMm: settings.mesh_drill_edge_mm,
        spacingMm: settings.mesh_drill_spacing_mm,
      },
      panels,
      notesByDocument,
    },
    problems: [],
  };
}

/** What distinguishes one covering on a window from another on the same one. */
type Covering = Pick<
  PoLine,
  | "lineId"
  | "vendorId"
  | "kind"
  | "category"
  | "typeLabel"
  | "fabricLabel"
  | "blackout"
  | "sFold"
>;

/**
 * Windows split into COVERINGS — the rows of the table.
 *
 * A window carrying both a day and a night curtain is two coverings, and on the
 * Omar order those two went to different vendors and so onto different
 * documents. buildPos only ever groups; splitting is this function's job.
 */
async function loadLines(
  orderId: string,
  typeLabels: Map<string, string | null>,
  openingLabels: Map<string, string | null>,
): Promise<{ lines: PoLine[]; problems: string[] }> {
  const [rows, addonsByWindow] = await Promise.all([
    db.selectFrom("windows")
    .innerJoin("rooms", "rooms.id", "windows.room_id")
    // The FROZEN dimensions, and only those. A window with no row was never
    // confirmed, and recomputing a candidate here would put a number the vendor
    // has not been given onto a document that says it is a finished size.
    .leftJoin("manufacture_measurements as mm", "mm.window_id", "windows.id")
    .leftJoin("curtain_types as day_ct", "day_ct.id", "windows.day_curtain_type_id")
    .leftJoin("curtain_series as day_cs", "day_cs.id", "day_ct.series_id")
    .leftJoin("curtain_types as night_ct", "night_ct.id", "windows.night_curtain_type_id")
    .leftJoin("curtain_series as night_cs", "night_cs.id", "night_ct.series_id")
    .leftJoin("curtain_types as blind_ct", "blind_ct.id", "windows.blind_type_id")
    .leftJoin("curtain_series as blind_cs", "blind_cs.id", "blind_ct.series_id")
    .leftJoin("catalogue_groups as blind_group", "blind_group.key", "blind_ct.catalogue_group_key")
    .select([
      "windows.id as id",
      "windows.position as position",
      "windows.label as window_label",
      "windows.track_only as track_only",
      "windows.draw as draw",
      "windows.split_left_cm as split_left_cm",
      "windows.split_right_cm as split_right_cm",
      "windows.side_installation as side_installation",
      "windows.blind_type_id as blind_type_id",
      "rooms.id as room_id",
      "rooms.label as room_label",
      "rooms.type as room_type",
      "rooms.position as room_position",
      "mm.mfg_width_cm as mfg_width_cm",
      "mm.mfg_height_cm as mfg_height_cm",
      "mm.mfg_split_left_cm as mfg_split_left_cm",
      "mm.mfg_split_right_cm as mfg_split_right_cm",
      "mm.sfold_bead_count as sfold_bead_count",
      "mm.sfold_bead_count_left as sfold_bead_count_left",
      "mm.sfold_bead_count_right as sfold_bead_count_right",
      "day_ct.label as day_label",
      "day_cs.vendor_id as day_vendor_id",
      "night_ct.label as night_label",
      "night_cs.vendor_id as night_vendor_id",
      sql<string | null>`coalesce(blind_ct.catalogue_display_label, blind_ct.label)`.as("blind_label"),
      "blind_ct.catalogue_po_suffix as blind_po_suffix",
      // The uncorrelated set includes archived products so older orders
      // retain their group wording after a product is discontinued.
      sql<string | null>`case when blind_group.kind = 'blind' and
        coalesce(blind_ct.catalogue_display_label, blind_ct.label) in (
          select coalesce(ct.catalogue_display_label, ct.label)
          from curtain_types ct
          join catalogue_groups cg on cg.key = ct.catalogue_group_key
          where cg.kind = 'blind'
          group by 1
          having count(distinct cg.key) > 1
        ) then coalesce(blind_group.disambiguator, blind_group.label)
      end`.as("blind_disambiguator"),
      "blind_cs.vendor_id as blind_vendor_id",
      "blind_cs.name as blind_name",
      "blind_cs.name_cn as blind_name_cn",
    ])
    .where("rooms.order_id", "=", orderId)
    .orderBy("rooms.position", "asc")
    .orderBy("windows.position", "asc")
      .execute(),
    // Persisted joins are the order's source of truth. Re-running today's
    // add-on rules here could change an already-agreed vendor instruction.
    loadWindowCalcAddons([orderId]),
  ]);

  const lines: PoLine[] = [];
  const problems: string[] = [];

  for (const w of rows) {
    // Track-only orders a rail, never fabric — the rail is on the track order,
    // so this window must not surface as a missing-covering fault here.
    if (w.track_only) continue;
    const where = locate(w.room_label, w.position, w.window_label);
    const blackout = (addonsByWindow.get(w.id) ?? []).some(
      (addon) => addon.key === "blackout",
    );
    // The rail options are defined once in track-options.ts. Only the s_fold
    // flag is read here — the runner remark — but resolving through the
    // registry keeps every add-on key out of this module.
    const sFold = resolveTrackOptions({
      addonKeys: (addonsByWindow.get(w.id) ?? []).flatMap((addon) =>
        addon.key ? [addon.key] : []),
    }).s_fold;

    // 开法. Missing Chinese wording falls back to the recorded English draw.
    // No draw direction at all remains a real source-data failure.
    const opening = w.draw
      ? w.blind_type_id && w.draw !== "Double"
        ? blindControlLabel(
            w.draw,
            openingLabels.get(BLIND_CONTROL_LABEL_KEYS[w.draw]),
          )
        : procurementLabel(openingLabels.get(w.draw), w.draw)
      : null;
    if (!w.draw) {
      problems.push(
        `${where} has no draw direction recorded, so its 开法 cell has nothing to say.`,
      );
    }

    const base = {
      roomId: w.room_id,
      roomLabel: w.room_label,
      roomType: w.room_type,
      roomPosition: w.room_position,
      position: w.position,
      windowName: w.window_label,
      draw: w.draw,
      openingLabel: opening,
      splitLeftCm: w.mfg_split_left_cm,
      splitRightCm: w.mfg_split_right_cm,
      // The recorded bead counts, a window fact carried onto each covering.
      // Null on rows confirmed before counts were recorded — build.ts keeps
      // its own manufacturing-width derivation for those, so an already
      // issued document never changes under a vendor.
      sFoldBeads:
        w.sfold_bead_count != null
          ? { kind: "single" as const, count: w.sfold_bead_count }
          : w.sfold_bead_count_left != null &&
              w.sfold_bead_count_right != null
            ? {
                kind: "pair" as const,
                left: w.sfold_bead_count_left,
                right: w.sfold_bead_count_right,
              }
            : null,
      // A window fact, so every covering of this window carries it — though
      // only a blind document's notes read it.
      sideInstallation: w.side_installation,
    };

    // A window is ONE covering — day/night curtains or a blind, never a mix —
    // so this is an either/or, not a priority list.
    const coverings: Covering[] = [];

    if (w.blind_type_id) {
      // A partial catalogue may lack the other group that historically
      // shared this code. Preserve the vendor wording in that case.
      const suffix = w.blind_disambiguator ?? w.blind_po_suffix;
      coverings.push({
        lineId: `${w.id}:blind`,
        vendorId: w.blind_vendor_id,
        kind: "blind",
        category: "blind",
        // Blind wording is per SERIES — 卷帘 is a roller specifically, and a
        // Roman is a different word. If neither Chinese source is configured,
        // use the series' own English name rather than a generic translation.
        typeLabel: procurementLabel(
          w.blind_name_cn ?? typeLabels.get("blind"),
          w.blind_name ?? "Blind",
        ),
        fabricLabel: w.blind_label && suffix
          ? `${w.blind_label} (${suffix})`
          : w.blind_label,
        blackout,
        sFold: false,
      });
    } else {
      if (w.day_label) {
        coverings.push({
          lineId: `${w.id}:day`,
          vendorId: w.day_vendor_id,
          kind: "curtain",
          category: "day",
          typeLabel: procurementLabel(typeLabels.get("day"), "Day"),
          fabricLabel: w.day_label,
          // A window-level blackout treatment belongs to its night curtain
          // when one exists. For a day-only curtain, this is the sole covering
          // and must still carry the factory instruction.
          blackout: blackout && !w.night_label,
          sFold,
        });
      }
      if (w.night_label) {
        coverings.push({
          lineId: `${w.id}:night`,
          vendorId: w.night_vendor_id,
          kind: "curtain",
          category: "night",
          typeLabel: procurementLabel(typeLabels.get("night"), "Night"),
          fabricLabel: w.night_label,
          blackout,
          sFold,
        });
      }
    }

    if (coverings.length === 0) {
      problems.push(
        `${where} has no curtain or blind on it, so there is nothing to order for it.`,
      );
      continue;
    }

    if (w.mfg_width_cm == null || w.mfg_height_cm == null) {
      // The reconciliation screen shows this window; a document that quietly
      // omitted it would differ from what the person confirming just read.
      problems.push(
        `${where} has no frozen manufacturing measurement. Confirm the measurements for this order again.`,
      );
      continue;
    }

    for (const covering of coverings) {
      lines.push({
        ...base,
        ...covering,
        mfgWidthCm: w.mfg_width_cm,
        mfgHeightCm: w.mfg_height_cm,
      });
    }
  }

  return { lines, problems };
}
