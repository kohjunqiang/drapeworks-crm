// Pure row and document builder for mesh purchase orders. The input is already
// loaded and frozen; this module formats, groups and reports, but never reads
// the database, the clock or measured-size fallbacks.

import type { FreightMode } from "@/lib/db/schema";
import { scaleDoubleDrawSplit } from "@/lib/manufacture/double-draw-split";
import {
  meshBlindChoiceByCode,
  meshBlindChoicePoText,
} from "@/lib/orders/mesh-blind-choices";

import {
  formatPoDate,
  numberRooms,
  type PoDelivery,
  type PoRoom,
  type PoRoomLabel,
  type PoSettings,
  type PoVendor,
} from "./build";
import {
  meshDrillClauses,
  type MeshDrillConfig,
} from "./mesh-drill";
import {
  meshPoReadiness,
  type MeshPoReadinessPanel,
} from "./mesh-readiness";

export type {
  MeshDoorBase,
  MeshPoCategoryConfig,
  MeshPoColourConfig,
  MeshTrackWidth,
} from "./mesh-readiness";

export type MeshPoPanel = MeshPoReadinessPanel;

/** Universal printable strings from mesh_po_labels, already resolved. */
export type MeshPoLabels = {
  lock: string;
  openingDouble: string;
  openingSingleLeft: string;
  openingSingleRight: string;
  windowInsetHorizontal: string;
  windowInsetVertical: string;
  windowOutset: string;
  trackNarrow: string;
  trackWide: string;
  doorSingle: string;
  doorDouble: string;
  remarksSupportFrame: string;
  remarksNoSupportFrame: string;
};

/** The sixteen Mesh-Ref cells, in printed column order by field order. */
export type MeshPoRow = {
  room: string;
  product: string;
  model: string;
  colour: string;
  sqm: string;
  widthM: string;
  heightM: string;
  meshType: string;
  blinds: string;
  track: string;
  door: string;
  lock: string;
  opening: string;
  windowType: string;
  drillHoles: string;
  remarks: string;
};

export type MeshPoTable = {
  columnSet: "mesh";
  rows: MeshPoRow[];
};

/**
 * One rendered mesh document. Kept local until Run 3 widens the shared PO
 * unions; the header, vendor, delivery, notes and date semantics deliberately
 * match PoDocData.
 */
export type MeshPoDocData = {
  category: "mesh";
  settings: PoSettings;
  vendor: PoVendor;
  poNumber: string;
  custRef: string | null;
  dateLabel: string;
  delivery: PoDelivery | null;
  orderDetails: null;
  tables: MeshPoTable[];
  notes: string | null;
};

export type MeshPoInput = {
  settings: PoSettings;
  /** orders.order_reference, snapshotted by the caller. */
  poNumber: string;
  custRef: string | null;
  /** Passed in rather than read, so the same input always builds the same PO. */
  generatedAt: Date;
  freightMode: FreightMode;
  /** The default delivery_vendors row, or null when there is none. */
  delivery: PoDelivery | null;
  vendors: readonly PoVendor[];
  roomLabels: ReadonlyMap<string, PoRoomLabel>;
  rooms: readonly PoRoom[];
  labels: MeshPoLabels;
  drillConfig: MeshDrillConfig;
  panels: readonly MeshPoPanel[];
  /** manufacture_pos.notes, keyed `${vendorId}:mesh` as the 13C input is. */
  notesByDocument?: ReadonlyMap<string, string | null>;
};

type PanelInOrder = {
  panel: MeshPoPanel;
  room: PoRoom;
  roomLabel: PoRoomLabel | null;
  panelIndexInRoom: number;
  panelsInRoom: number;
};

/** Format an integer scaled by a power of ten, trimming only trailing zeroes. */
function scaledDecimal(scaled: number, fractionDigits: number): string {
  const sign = scaled < 0 ? "-" : "";
  const digits = Math.abs(Math.trunc(scaled))
    .toString()
    .padStart(fractionDigits + 1, "0");
  const whole = digits.slice(0, -fractionDigits);
  const fraction = digits.slice(-fractionDigits).replace(/0+$/, "");
  return `${sign}${whole}${fraction.length > 0 ? `.${fraction}` : ""}`;
}

function cmHundredths(cm: number): number {
  return Math.round(cm * 100);
}

/** cm is stored to 0.01 cm, which is four decimal places when printed in m. */
function metres(cm: number): string {
  return scaledDecimal(cmHundredths(cm), 4);
}

/** Hundredths of cm multiplied together give square metres at 10⁻⁸ precision. */
function squareMetres(widthCm: number, heightCm: number): string {
  return scaledDecimal(cmHundredths(widthCm) * cmHundredths(heightCm), 8);
}

function centimetres(value: number): string {
  return scaledDecimal(Math.round(value * 100), 2);
}

function openingLabel(panel: MeshPoPanel, labels: MeshPoLabels): string | null {
  if (panel.draw === "Single Left") return labels.openingSingleLeft;
  if (panel.draw === "Single Right") return labels.openingSingleRight;
  if (panel.draw !== "Double" || panel.mfgWidthCm == null) return null;

  const split = scaleDoubleDrawSplit(
    panel.mfgWidthCm,
    panel.splitLeftCm,
    panel.splitRightCm,
  );
  if (split == null || split.leftCm === split.rightCm) {
    return labels.openingDouble;
  }
  return `左 ${centimetres(split.leftCm)}cm；右 ${centimetres(split.rightCm)}cm`;
}

function windowTypeLabel(panel: MeshPoPanel, labels: MeshPoLabels): string {
  const inset: string[] = [];
  if (panel.hasInsetHorizontal) inset.push(labels.windowInsetHorizontal);
  if (panel.hasInsetVertical) inset.push(labels.windowInsetVertical);
  return inset.length > 0 ? inset.join("；") : labels.windowOutset;
}

function trackLabel(panel: MeshPoPanel, labels: MeshPoLabels): string | null {
  const category = panel.category;
  if (category == null) return null;
  if (category.poTrackCn != null) return category.poTrackCn;
  if (!category.trackInput) return null;
  return panel.trackWidth === "narrow" ? labels.trackNarrow : panel.trackWidth === "wide" ? labels.trackWide : null;
}

function doorLabel(panel: MeshPoPanel, labels: MeshPoLabels): string | null {
  const category = panel.category;
  if (category == null) return null;
  if (category.poDoorCn != null) return category.poDoorCn;
  if (!category.doorInput) return null;
  return panel.doorBase === "single" ? labels.doorSingle : panel.doorBase === "double" ? labels.doorDouble : null;
}

function blindsLabel(panel: MeshPoPanel): string | null {
  const category = panel.category;
  if (category == null) return null;
  if (!category.requiresBlindChoice) return category.poBlindsCn;
  const choice = meshBlindChoiceByCode(panel.blindCode);
  return choice == null ? null : meshBlindChoicePoText(choice);
}

function meshRoomLabel(
  label: PoRoomLabel,
  roomNumber: number | null,
  panelIndexInRoom: number,
  panelsInRoom: number,
): string {
  const n = roomNumber == null ? "" : String(roomNumber);
  const base = `${label.code}${n}-${label.nameCn ?? ""}${n}`;
  return panelsInRoom > 1 ? `${base}-${panelIndexInRoom}` : base;
}

function deliveryOf(input: MeshPoInput): PoDelivery | null {
  // The configured block is specifically the air shipping mark; sea leaves it
  // blank, exactly as the curtain PO does.
  if (input.freightMode !== "air") return null;
  if (!input.delivery) return null;
  const empty = Object.values(input.delivery).every((value) => value == null);
  return empty ? null : input.delivery;
}

function orderPanels(input: MeshPoInput): {
  ordered: PanelInOrder[];
  problems: string[];
} {
  const problems: string[] = [];
  const roomsById = new Map(input.rooms.map((room) => [room.id, room]));
  const panelsInRoom = new Map<string, number>();
  for (const panel of input.panels) {
    panelsInRoom.set(panel.roomId, (panelsInRoom.get(panel.roomId) ?? 0) + 1);
  }

  const orderedPanels = [...input.panels].sort((a, b) => {
    const roomA = roomsById.get(a.roomId)?.position ?? Number.MAX_SAFE_INTEGER;
    const roomB = roomsById.get(b.roomId)?.position ?? Number.MAX_SAFE_INTEGER;
    return roomA - roomB || a.position - b.position;
  });

  const seenInRoom = new Map<string, number>();
  const ordered: PanelInOrder[] = [];
  for (const panel of orderedPanels) {
    const room = roomsById.get(panel.roomId);
    if (!room) {
      problems.push(
        `${panel.displayLabel} belongs to a room that is not in the order roster. Check the order before generating.`,
      );
      continue;
    }
    const panelIndexInRoom = (seenInRoom.get(panel.roomId) ?? 0) + 1;
    seenInRoom.set(panel.roomId, panelIndexInRoom);
    ordered.push({
      panel,
      room,
      roomLabel: input.roomLabels.get(room.type) ?? null,
      panelIndexInRoom,
      panelsInRoom: panelsInRoom.get(panel.roomId) ?? 1,
    });
  }
  return { ordered, problems };
}

function rowFor(
  item: PanelInOrder & { roomLabel: PoRoomLabel },
  roomIndex: number | null,
  labels: MeshPoLabels,
  drillConfig: MeshDrillConfig,
): { row: MeshPoRow; problem: null } | { row: null; problem: string } {
  const { panel, panelIndexInRoom, panelsInRoom } = item;
  const category = panel.category;
  const colour = panel.colour;
  if (
    category == null ||
    colour == null ||
    panel.mfgWidthCm == null ||
    panel.mfgHeightCm == null
  ) {
    return { row: null, problem: `${panel.displayLabel} is missing resolved PO values.` };
  }
  const blinds = blindsLabel(panel);
  if (
    category.poProductLabel == null ||
    category.poModelCode == null ||
    category.poMeshTypeCn == null ||
    blinds == null ||
    colour.labelCn == null
  ) {
    return { row: null, problem: `${panel.displayLabel} is missing resolved PO values.` };
  }

  const opening = openingLabel(panel, labels);
  const track = trackLabel(panel, labels);
  const door = doorLabel(panel, labels);
  if (opening == null || track == null || door == null) {
    return { row: null, problem: `${panel.displayLabel} is missing printable opening, track or door wording.` };
  }

  const drillClauses = meshDrillClauses(
    {
      widthCm: panel.mfgWidthCm,
      heightCm: panel.mfgHeightCm,
      drill: category.drill,
      topTrackInstall: panel.topTrackInstall,
      bottomTrackInstall: panel.bottomTrackInstall,
      supportFrameEligible: category.supportFrameInput,
      hasSupportFrame: panel.hasSupportFrame,
      topFrameInstall: panel.topFrameInstall,
      bottomFrameInstall: panel.bottomFrameInstall,
      sideFrameInstall: panel.sideFrameInstall,
    },
    drillConfig,
  );
  if (drillClauses == null) {
    return {
      row: null,
      problem: `${panel.displayLabel} cannot produce valid drill holes; the measurement needs checking.`,
    };
  }

  return {
    row: {
      room: meshRoomLabel(
        // Readiness has already refused a missing Chinese name, so this label
        // is present on every row reaching the formatter.
        item.roomLabel,
        roomIndex,
        panelIndexInRoom,
        panelsInRoom,
      ),
      product: category.poProductLabel,
      model: category.poModelCode,
      colour: colour.labelCn,
      sqm: squareMetres(panel.mfgWidthCm, panel.mfgHeightCm),
      widthM: metres(panel.mfgWidthCm),
      heightM: metres(panel.mfgHeightCm),
      meshType: category.poMeshTypeCn,
      blinds,
      track,
      door,
      lock: labels.lock,
      opening,
      windowType: windowTypeLabel(panel, labels),
      drillHoles: drillClauses.join("\n"),
      remarks: category.supportFrameInput
        ? panel.hasSupportFrame === true
          ? labels.remarksSupportFrame
          : labels.remarksNoSupportFrame
        : "",
    },
    problem: null,
  };
}

/**
 * Build one mesh PO per vendor. Room numbering and panel ordering are decided
 * across the complete order before the vendor split, so dividing the order
 * never renumbers a bedroom or changes the sequence of its panels.
 */
export function buildMeshPos(input: MeshPoInput): {
  pos: MeshPoDocData[];
  problems: string[];
} {
  const problems: string[] = [];
  const vendorsById = new Map(input.vendors.map((vendor) => [vendor.id, vendor]));
  const { indexes: roomIndexes } = numberRooms(input.rooms);

  const { ordered, problems: orderingProblems } = orderPanels(input);
  problems.push(...orderingProblems);

  const groups = new Map<string, { vendorId: string; rows: MeshPoRow[] }>();

  for (const item of ordered) {
    const { panel, room } = item;
    const readinessProblems = meshPoReadiness(panel, {
      rooms: input.rooms,
      roomLabels: input.roomLabels,
      drillEdgeMm: input.drillConfig.edgeMm,
    });
    if (readinessProblems.length > 0) {
      problems.push(...readinessProblems.map((readiness) => readiness.message));
      continue;
    }

    if (panel.mfgWidthCm == null || panel.mfgHeightCm == null) {
      problems.push(
        `${panel.displayLabel} has no frozen manufacturing measurement row. Freeze manufacturing before generating; measured sizes are never a PO fallback.`,
      );
      continue;
    }

    const category = panel.category;
    if (category == null) continue;

    if (!category.vendorId) {
      problems.push(
        `${panel.displayLabel} has no vendor. Set one on its mesh category before generating.`,
      );
      continue;
    }
    if (!vendorsById.has(category.vendorId)) {
      problems.push(
        `${panel.displayLabel} points at a vendor that no longer exists. Set its mesh category to a current vendor before generating.`,
      );
      continue;
    }

    const roomLabel = input.roomLabels.get(room.type);
    if (roomLabel?.nameCn == null) continue;

    const roomIndex = roomIndexes.get(room.id) ?? null;
    const rendered = rowFor(
      { ...item, roomLabel },
      roomIndex,
      input.labels,
      input.drillConfig,
    );
    if (rendered.problem != null) {
      problems.push(rendered.problem);
      continue;
    }

    const group = groups.get(category.vendorId) ?? { vendorId: category.vendorId, rows: [] };
    group.rows.push(rendered.row!);
    groups.set(category.vendorId, group);
  }

  const dateLabel = formatPoDate(input.generatedAt);
  const delivery = deliveryOf(input);
  const pos: MeshPoDocData[] = [];
  for (const { vendorId, rows } of groups.values()) {
    pos.push({
      category: "mesh",
      settings: input.settings,
      vendor: vendorsById.get(vendorId)!,
      poNumber: input.poNumber,
      custRef: input.custRef,
      dateLabel,
      delivery,
      orderDetails: null,
      tables: [{ columnSet: "mesh", rows }],
      notes: input.notesByDocument?.get(`${vendorId}:mesh`) ?? null,
    });
  }

  // `pos` is a best-effort preview; a non-empty problems list is a refusal to
  // generate, as it is for the curtain builder.
  return { pos, problems: [...new Set(problems)] };
}
