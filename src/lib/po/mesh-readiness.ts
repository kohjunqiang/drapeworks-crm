// Shared Phase 19 confirmation gate for mesh panels. Pure and input-only so
// the manufacture page, confirm precondition and PO loader cannot drift apart.

import { meshBlindChoiceByCode } from "@/lib/orders/mesh-blind-choices";
import type { MeshDraw } from "@/lib/validation/mesh";

import {
  numberRooms,
  type PoRoom,
  type PoRoomLabel,
} from "./build";
import {
  meshCmToMm,
  type MeshBottomFrameInstall,
  type MeshBottomTrackInstall,
  type MeshSideFrameInstall,
  type MeshTopFrameInstall,
  type MeshTopTrackInstall,
} from "./mesh-drill";

export type MeshTrackWidth = "narrow" | "wide";
export type MeshDoorBase = "single" | "double";

/** The PO configuration and capability flags for one mesh category. */
export type MeshPoCategoryConfig = {
  id: string;
  name: string;
  vendorId: string | null;
  poProductLabel: string | null;
  poModelCode: string | null;
  poMeshTypeCn: string | null;
  poBlindsCn: string | null;
  /** MaxGuard 2-in-1 takes the blind fabric from each panel, never its legacy category literal. */
  requiresBlindChoice: boolean;
  poTrackCn: string | null;
  poDoorCn: string | null;
  /** AirGuard and HomeGuard are the drilled products. */
  drill: boolean;
  /** AirGuard is the only product with support-frame inputs. */
  supportFrameInput: boolean;
  /** MaxGuard 2-in-1 chooses 窄边/宽边 on the panel. */
  trackInput: boolean;
  /** MaxGuard and MaxGuard 2-in-1 choose the door base on the panel. */
  doorInput: boolean;
};

export type MeshPoColourConfig = {
  id: string;
  name: string;
  labelCn: string | null;
};

/**
 * One panel as the readiness gate needs it. `mfgWidthCm` and `mfgHeightCm` are
 * the effective manufacturing dimensions (including overrides). The optional
 * measured dimensions may be present on a loaded row, but are deliberately
 * never consulted: there is no measured-size fallback once manufacturing values
 * exist.
 */
export type MeshPoReadinessPanel = {
  id: string;
  /** Caller-supplied display identity used in every problem message. */
  displayLabel: string;
  roomId: string;
  position: number;
  draw: MeshDraw | null;
  categoryId: string | null;
  colourId: string | null;
  category: MeshPoCategoryConfig | null;
  colour: MeshPoColourConfig | null;
  mfgWidthCm: number | null;
  mfgHeightCm: number | null;
  widthCm?: number | null;
  heightCm?: number | null;
  splitLeftCm: number | null;
  splitRightCm: number | null;
  hasInsetHorizontal: boolean;
  hasInsetVertical: boolean;
  topTrackInstall: MeshTopTrackInstall | null;
  bottomTrackInstall: MeshBottomTrackInstall | null;
  hasSupportFrame: boolean | null;
  topFrameInstall: MeshTopFrameInstall | null;
  bottomFrameInstall: MeshBottomFrameInstall | null;
  sideFrameInstall: MeshSideFrameInstall | null;
  blindCode: string | null;
  trackWidth: MeshTrackWidth | null;
  doorBase: MeshDoorBase | null;
};

export type MeshPoReadinessContext = {
  /** The complete order roster; room numbering is never vendor-scoped. */
  rooms: readonly PoRoom[];
  roomLabels: ReadonlyMap<string, PoRoomLabel>;
  /** mesh_drill_edge_mm; spacing is irrelevant to validation. */
  drillEdgeMm: number;
};

export type MeshPoReadinessProblemCode =
  | "missing-draw"
  | "unsupported-draw"
  | "missing-category"
  | "missing-colour"
  | "missing-top-track-install"
  | "missing-bottom-track-install"
  | "missing-support-frame"
  | "missing-top-frame-install"
  | "missing-bottom-frame-install"
  | "missing-side-frame-install"
  | "missing-blind-choice"
  | "invalid-blind-choice"
  | "missing-track-width"
  | "missing-door-base"
  | "drill-width-too-short"
  | "drill-height-too-short"
  | "category-missing-po-config"
  | "colour-missing-label"
  | "room-missing-label"
  | "room-numbering-problem";

/** Group A is fixed on the order; group B is fixed in Admin. */
export type MeshPoReadinessProblem = {
  group: "A" | "B";
  code: MeshPoReadinessProblemCode;
  panelId: string;
  panelLabel: string;
  message: string;
};

function problem(
  panel: MeshPoReadinessPanel,
  group: "A" | "B",
  code: MeshPoReadinessProblemCode,
  detail: string,
): MeshPoReadinessProblem {
  return {
    group,
    code,
    panelId: panel.id,
    panelLabel: panel.displayLabel,
    message: `${panel.displayLabel}: ${detail}`,
  };
}

function drillLengthTooShort(lengthCm: number, edgeMm: number): boolean {
  return meshCmToMm(lengthCm) <= edgeMm * 2;
}

/**
 * Printable category configuration gaps. On a fixed-blind product, literal
 * values such as N/A and TBD are complete configuration; only null means the
 * PO cannot print the cell. A blind-choice product ignores that legacy column
 * entirely because each panel carries the printable factory code. A null fixed
 * track or door is a gap only when the category does not take that value from
 * the panel.
 */
export function meshPoCategoryConfigGaps(
  category: MeshPoCategoryConfig,
): string[] {
  const missing: string[] = [];
  if (category.poProductLabel == null) missing.push("product label");
  if (category.poModelCode == null) missing.push("model code");
  if (category.poMeshTypeCn == null) missing.push("mesh type");
  if (!category.requiresBlindChoice && category.poBlindsCn == null) missing.push("blinds");
  if (!category.trackInput && category.poTrackCn == null) missing.push("track type");
  if (!category.doorInput && category.poDoorCn == null) missing.push("door base");
  return missing;
}

/**
 * Return every §8 problem for one panel. A missing category suppresses the
 * category-dependent checks rather than cascading into guesses about whether
 * that unknown product drills or takes panel choices.
 */
export function meshPoReadiness(
  panel: MeshPoReadinessPanel,
  context: MeshPoReadinessContext,
): MeshPoReadinessProblem[] {
  const problems: MeshPoReadinessProblem[] = [];
  const add = (
    group: "A" | "B",
    code: MeshPoReadinessProblemCode,
    detail: string,
  ) => {
    problems.push(problem(panel, group, code, detail));
  };

  if (panel.draw == null) {
    add("A", "missing-draw", "draw is not set.");
  } else if (panel.draw === "Single Top" || panel.draw === "Single Bottom") {
    add("A", "unsupported-draw", `${panel.draw} is not supported for a mesh PO.`);
  }

  const category = panel.category;
  if (category == null) {
    add("A", "missing-category", "category is not set.");
  } else {
    const missingConfig = meshPoCategoryConfigGaps(category);
    if (missingConfig.length > 0) {
      add(
        "B",
        "category-missing-po-config",
        `category ${category.name} is missing PO configuration (${missingConfig.join(", ")}).`,
      );
    }
  }

  const colour = panel.colour;
  if (colour == null) {
    add("A", "missing-colour", "colour is not set.");
  } else if (colour.labelCn == null) {
    add(
      "B",
      "colour-missing-label",
      `colour ${colour.name} has no Chinese PO label.`,
    );
  }

  if (category != null) {
    if (category.drill) {
      if (panel.topTrackInstall == null) {
        add("A", "missing-top-track-install", "top track installation is not set.");
      }
      if (panel.bottomTrackInstall == null) {
        add("A", "missing-bottom-track-install", "bottom track installation is not set.");
      }
      if (
        panel.mfgWidthCm != null &&
        drillLengthTooShort(panel.mfgWidthCm, context.drillEdgeMm)
      ) {
        add(
          "A",
          "drill-width-too-short",
          `manufacturing width is too short for drilling at the configured edge distance; the measurement needs checking.`,
        );
      }
    }

    if (category.supportFrameInput) {
      if (panel.hasSupportFrame == null) {
        add("A", "missing-support-frame", "support frame is not set.");
      } else if (panel.hasSupportFrame) {
        if (panel.topFrameInstall == null) {
          add("A", "missing-top-frame-install", "top frame installation is not set.");
        }
        if (panel.bottomFrameInstall == null) {
          add("A", "missing-bottom-frame-install", "bottom frame installation is not set.");
        }
        if (panel.sideFrameInstall == null) {
          add("A", "missing-side-frame-install", "side frame installation is not set.");
        }
        if (
          category.drill &&
          panel.mfgHeightCm != null &&
          drillLengthTooShort(panel.mfgHeightCm, context.drillEdgeMm)
        ) {
          add(
            "A",
            "drill-height-too-short",
            `manufacturing height is too short for drilling the side frames at the configured edge distance; the measurement needs checking.`,
          );
        }
      }
    }

    if (category.requiresBlindChoice) {
      if (panel.blindCode == null) {
        add("A", "missing-blind-choice", "blind choice is not set.");
      } else if (meshBlindChoiceByCode(panel.blindCode) == null) {
        add(
          "A",
          "invalid-blind-choice",
          `blind choice ${panel.blindCode} is not a recognised factory blind code.`,
        );
      }
    }

    if (category.trackInput && panel.trackWidth == null) {
      add("A", "missing-track-width", "track width is not set.");
    }
    if (category.doorInput && panel.doorBase == null) {
      add("A", "missing-door-base", "door base is not set.");
    }
  }

  const room = context.rooms.find((candidate) => candidate.id === panel.roomId) ?? null;
  const roomLabel = room == null ? null : context.roomLabels.get(room.type) ?? null;
  if (roomLabel?.nameCn == null) {
    add(
      "B",
      "room-missing-label",
      `${room?.type ?? "its room type"} has no Chinese procurement name.`,
    );
  }

  // Room numbering is order-wide. When it is invalid the order cannot be
  // confirmed, so every panel surfaced by this gate carries the same admin-side
  // problem rather than the blocker depending on which panel happened to be
  // inspected first.
  const { problems: numberingProblems } = numberRooms(context.rooms);
  for (const numberingProblem of numberingProblems) {
    add(
      "B",
      "room-numbering-problem",
      `the order's room numbering needs attention before confirming: ${numberingProblem}`,
    );
  }

  return problems;
}
