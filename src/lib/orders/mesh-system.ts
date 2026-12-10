// Which track system a mesh panel needs.
//
// Decided by total window width and whether the panel is a single or double
// draw. A double draw splits the opening into two leaves, so each leaf carries
// half the span and a lighter system will do; past a certain width a single
// draw is not buildable at all.
//
// Pure and data-driven: the bands come from `mesh_system_bands`, which an admin
// edits in /admin/product/mesh. Nothing here knows about the database, so the same
// function serves the consultation form, the server actions and the tests.
//
// The system is a FABRICATION SPEC, not a price input. It is printed on the
// order for the factory; the quote stays area × the category's per-m² rate.
//
// See docs/specs/phase-11-mesh-product-line.md §5.9.

import {
  checkMeshPanelRules,
  type MeshDrawRuleIssueLevel,
  type MeshDrawRulesByCategory,
} from "@/lib/orders/mesh-draw-rules";
import type { MeshDraw, MeshOpeningType } from "@/lib/validation/mesh";

export type MeshSystemBand = {
  maxWidthCm: number;
  singleSystem: string | null; // null = not possible at this width
  doubleSystem: string | null;
};

export type MeshSystemPanel = {
  widthCm: number | null;
  /** Only the drop needs it; the system itself is decided by width and draw. */
  heightCm?: number | null;
  draw: MeshDraw | undefined;
  /** Category-rule inputs. Absent on legacy callers means no category rules apply. */
  categoryId?: string | null;
  splitLeftCm?: number | null;
  splitRightCm?: number | null;
  openingType?: MeshOpeningType | null;
  isLShape?: boolean | null;
  exempt?: boolean | null;
  /**
   * Wall to the left and right of the opening. The track is cut short by the
   * system's clearance so the panel can be tilted into place. A VERTICAL inset
   * constrains the height instead and does not reach the track, which is why
   * only this axis appears here.
   */
  hasInsetHorizontal?: boolean;
  /** Wall above and below. Takes the same clearance off the drop. */
  hasInsetVertical?: boolean;
};

/**
 * The physical dimensions of one track system, in integer MILLIMETRES.
 *
 * The supplier's figures carry one decimal place in cm and so does the
 * resulting track length, so millimetres keep the whole chain exact integer
 * arithmetic with a single formatting step at the end — the same discipline as
 * money in cents.
 */
export type MeshSystemSpec = {
  name: string;
  rollerMm: number;
  handleMm: number;
  sideTrackMm: number;
  /** The top and bottom rail profile — one figure, charged at both edges. */
  trackHeightMm: number;
  /** Clearance taken off when the opening is inset on that axis. */
  insetDeductionMm: number;
};

export type MeshTrackResult =
  /**
   * The cut length for this panel's track, in millimetres, with the parts that
   * were subtracted. The breakdown is carried so the UI can show the working —
   * a bare number is impossible to sanity-check on site.
   */
  | {
      status: "resolved";
      trackMm: number;
      system: string;
      rollerMm: number;
      handleMm: number;
      /** Zero on a double draw: it carries no side track. */
      sideTrackMm: number;
      /** Roller-and-handle sets: 1 on a single draw, 2 on a double. */
      leaves: 1 | 2;
      /** Clearance taken off for a horizontal inset; zero when there is none. */
      insetMm: number;
    }
  /** Not enough entered yet, or no system resolves. */
  | { status: "incomplete" }
  /** A system was chosen but nobody has entered its dimensions. */
  | { status: "unknown-system"; system: string }
  /** The hardware is wider than the window. */
  | { status: "too-narrow"; system: string; minimumMm: number };

export type MeshSystemResult =
  /** Resolved — this is the system to build. */
  | { status: "resolved"; system: string }
  /** Not enough entered yet to decide. Not an error. */
  | { status: "incomplete" }
  /** No system covers this width and draw. A blocking error. */
  | { status: "not-possible"; widthCm: number; isDouble: boolean }
  /**
   * Beyond the configured matrix for a category whose over-limit action is
   * warn. The order may save, but the vendor chooses the hardware; cost-side
   * system minimums and double-draw hardware stay at zero until then.
   */
  | {
      status: "vendor-decides";
      widthCm: number;
      isDouble: boolean;
      singleLimitCm: number;
      doubleLimitCm: number;
    };

/**
 * A double draw splits the opening into two leaves; every other draw carries
 * the full span on one. The matrix only distinguishes those two cases, so all
 * four `Single *` directions collapse together.
 */
export function isDoubleDraw(draw: MeshDraw | undefined): boolean {
  return draw === "Double";
}

/**
 * The narrowest band that fits, ordered by width. Ordered here rather than by
 * the bands' `position` column: which system gets built must not depend on a
 * display-ordering value staying in sync.
 *
 * There is deliberately no open-ended band. A width past the last band is
 * "wider than anything we build", which must stay an error rather than
 * silently resolving to the heaviest profile.
 */
export function resolveMeshSystem(
  panel: MeshSystemPanel,
  bands: MeshSystemBand[],
  overLimitAction: "block" | "warn" = "block",
): MeshSystemResult {
  const { widthCm, draw } = panel;

  // A blank row, or one measured but not yet given a draw, is simply not ready.
  if (widthCm == null || widthCm <= 0 || draw == null) {
    return { status: "incomplete" };
  }

  const isDouble = isDoubleDraw(draw);
  const ordered = [...bands].sort((a, b) => a.maxWidthCm - b.maxWidthCm);
  const band = ordered.find((b) => widthCm <= b.maxWidthCm);

  const system = band
    ? isDouble
      ? band.doubleSystem
      : band.singleSystem
    : null;

  if (system) return { status: "resolved", system };

  const limits = meshSystemBandLimits(bands);
  const drawLimitCm = isDouble ? limits.doubleCm : limits.singleCm;
  if (
    overLimitAction === "warn" &&
    drawLimitCm > 0 &&
    widthCm > drawLimitCm
  ) {
    return {
      status: "vendor-decides",
      widthCm,
      isDouble,
      singleLimitCm: limits.singleCm,
      doubleLimitCm: limits.doubleCm,
    };
  }

  return { status: "not-possible", widthCm, isDouble };
}

/**
 * The widest opening each draw can take under the matrix. These are derived
 * from the bands rather than repeated as constants: an admin editing the last
 * band changes the vendor-decides boundary everywhere at once.
 */
export function meshSystemBandLimits(bands: MeshSystemBand[]): {
  singleCm: number;
  doubleCm: number;
} {
  return {
    singleCm: Math.max(
      0,
      ...bands.filter((b) => b.singleSystem != null).map((b) => b.maxWidthCm),
    ),
    doubleCm: Math.max(
      0,
      ...bands.filter((b) => b.doubleSystem != null).map((b) => b.maxWidthCm),
    ),
  };
}

function formatBandLimitMetres(cm: number): string {
  return String(Number((cm / 100).toFixed(2)));
}

/** The customer-safe wording for a warn-category panel beyond the matrix. */
export function meshVendorDecidesMessage(
  categoryName: string,
  result: Extract<MeshSystemResult, { status: "vendor-decides" }>,
): string {
  return `Track system to be decided by vendor — ${categoryName} over ${formatBandLimitMetres(result.singleLimitCm)} m single / ${formatBandLimitMetres(result.doubleLimitCm)} m double.`;
}

/**
 * The track length once the hardware is subtracted from the window width.
 *
 *   single draw:  width − (roller + handle) − side track
 *   double draw:  width − 2 × (roller + handle)
 *
 * A double draw carries a roller and handle on each leaf and no side track;
 * a single carries one stack and a fixed side track down the far edge. The
 * mesh clears the glass either way — the hardware sits over the frame, not the
 * opening.
 *
 * Systems are matched to the matrix by name, case-insensitively and trimmed,
 * because the matrix stores the system as text an admin types. A name with no
 * spec returns `unknown-system` rather than a silently wrong length.
 */
export function resolveMeshTrack(
  panel: MeshSystemPanel,
  bands: MeshSystemBand[],
  specs: MeshSystemSpec[],
): MeshTrackResult {
  const resolved = resolveMeshSystem(panel, bands);
  if (resolved.status !== "resolved") return { status: "incomplete" };

  const key = resolved.system.trim().toLowerCase();
  const spec = specs.find((s) => s.name.trim().toLowerCase() === key);
  if (!spec) {
    return { status: "unknown-system", system: resolved.system };
  }

  const isDouble = isDoubleDraw(panel.draw);
  const leaves = isDouble ? 2 : 1;
  const sideTrackMm = isDouble ? 0 : spec.sideTrackMm;
  const insetMm = panel.hasInsetHorizontal ? spec.insetDeductionMm : 0;
  const hardwareMm =
    (spec.rollerMm + spec.handleMm) * leaves + sideTrackMm + insetMm;

  // widthCm is non-null here: resolveMeshSystem only resolves when it is set.
  const trackMm = (panel.widthCm as number) * 10 - hardwareMm;

  if (trackMm <= 0) {
    return {
      status: "too-narrow",
      system: resolved.system,
      minimumMm: hardwareMm,
    };
  }

  return {
    status: "resolved",
    trackMm,
    system: resolved.system,
    rollerMm: spec.rollerMm,
    handleMm: spec.handleMm,
    sideTrackMm,
    leaves,
    insetMm,
  };
}

export type MeshDropResult =
  /**
   * The cut height of the mesh, with the rails that were subtracted. The
   * vertical counterpart of MeshTrackResult.
   */
  | {
      status: "resolved";
      dropMm: number;
      system: string;
      trackHeightMm: number;
      /** Clearance taken off for a vertical inset; zero when there is none. */
      insetMm: number;
    }
  | { status: "incomplete" }
  | { status: "unknown-system"; system: string }
  | { status: "too-short"; system: string; minimumMm: number };

/**
 * The drop: what is left of the height once the top and bottom rails are
 * subtracted.
 *
 *   drop = height − 2 × track height − vertical inset clearance
 *
 * Both rails are the same profile, so one figure is charged twice. Unlike the
 * track this does not vary with the draw — a double draw splits the opening
 * horizontally, never vertically (§2), so both leaves are full height.
 *
 * The system still comes from width and draw: the drop uses whichever system
 * the panel is already being built on.
 */
export function resolveMeshDrop(
  panel: MeshSystemPanel,
  bands: MeshSystemBand[],
  specs: MeshSystemSpec[],
): MeshDropResult {
  const resolved = resolveMeshSystem(panel, bands);
  if (resolved.status !== "resolved") return { status: "incomplete" };

  const heightCm = panel.heightCm;
  if (heightCm == null || heightCm <= 0) return { status: "incomplete" };

  const key = resolved.system.trim().toLowerCase();
  const spec = specs.find((s) => s.name.trim().toLowerCase() === key);
  if (!spec) return { status: "unknown-system", system: resolved.system };

  const insetMm = panel.hasInsetVertical ? spec.insetDeductionMm : 0;
  const railsMm = spec.trackHeightMm * 2 + insetMm;
  const dropMm = heightCm * 10 - railsMm;

  if (dropMm <= 0) {
    return {
      status: "too-short",
      system: resolved.system,
      minimumMm: railsMm,
    };
  }

  return {
    status: "resolved",
    dropMm,
    system: resolved.system,
    trackHeightMm: spec.trackHeightMm,
    insetMm,
  };
}

/**
 * The panel stacked top to bottom, mirroring meshTrackSegments. Always sums to
 * the measured height.
 */
export function meshDropSegments(
  r: Extract<MeshDropResult, { status: "resolved" }>,
): MeshTrackSegment[] {
  const rail = (label: string) => ({ mm: r.trackHeightMm, label });
  const stack = [rail("top track"), { mm: r.dropMm, label: "drop" }, rail("bottom track")];

  return r.insetMm > 0
    ? [...stack, { mm: r.insetMm, label: "inset" }]
    : stack;
}

/**
 * The panel laid out left to right, in millimetres, as it sits in the window.
 *
 *   single:  roller · handle · track · side track
 *   double:  roller · handle · track · handle · roller
 *
 * A double mirrors the hardware on the far leaf instead of a side track, which
 * is why the sequence is symmetric. A horizontal inset appends its clearance as
 * a further segment.
 *
 * The segments always sum to the window width, and that is the point: it reads
 * as a check, not as a formula.
 */
export type MeshTrackSegment = { mm: number; label: string };

export function meshTrackSegments(
  r: Extract<MeshTrackResult, { status: "resolved" }>,
): MeshTrackSegment[] {
  const roller = { mm: r.rollerMm, label: "roller" };
  const handle = { mm: r.handleMm, label: "handle" };
  const track = { mm: r.trackMm, label: "track" };

  const layout =
    r.leaves === 2
      ? [roller, handle, track, handle, roller]
      : [roller, handle, track, { mm: r.sideTrackMm, label: "side track" }];

  return r.insetMm > 0
    ? [...layout, { mm: r.insetMm, label: "inset" }]
    : layout;
}

/** Millimetres as centimetres for display: 1852 → "185.2". */
export function formatMmAsCm(mm: number): string {
  const cm = mm / 10;
  return Number.isInteger(cm) ? String(cm) : cm.toFixed(1);
}

/** Human-readable reason, shared by the form and the server actions. */
export function meshSystemErrorMessage(
  r: Extract<MeshSystemResult, { status: "not-possible" }>,
): string {
  return r.isDouble
    ? `No system covers a ${r.widthCm} cm double draw — it is wider than anything buildable.`
    : `No system covers a ${r.widthCm} cm single draw. Split it into a double draw, or reduce the width.`;
}

export type MeshSystemProblem = {
  roomIndex: number;
  panelIndex: number;
  level: MeshDrawRuleIssueLevel;
  code:
    | "sliding-door"
    | "l-shape"
    | "single-width"
    | "double-width"
    | "leaf-width"
    | "system-not-possible"
    | "system-vendor-decides";
  message: string;
};

/**
 * Every category-rule and system-resolution issue across the order. Blocks,
 * priced-range warnings and vendor-decides notes are all returned so the form
 * can render them together; callers that enforce use meshSystemProblems.
 */
export function meshPanelIssues(
  rooms: { panels: MeshSystemPanel[] }[],
  bands: MeshSystemBand[],
  rules: MeshDrawRulesByCategory = {},
): MeshSystemProblem[] {
  const problems: MeshSystemProblem[] = [];

  rooms.forEach((room, roomIndex) => {
    room.panels.forEach((panel, panelIndex) => {
      for (const issue of checkMeshPanelRules(panel, rules)) {
        problems.push({
          roomIndex,
          panelIndex,
          level: issue.level,
          code: issue.code,
          message: issue.message,
        });
      }

      const category = panel.categoryId ? rules[panel.categoryId] : undefined;
      const resolved = resolveMeshSystem(
        panel,
        bands,
        category?.overLimitAction ?? "block",
      );
      if (resolved.status === "not-possible") {
        problems.push({
          roomIndex,
          panelIndex,
          level: "block",
          code: "system-not-possible",
          message: meshSystemErrorMessage(resolved),
        });
      } else if (resolved.status === "vendor-decides") {
        problems.push({
          roomIndex,
          panelIndex,
          level: "vendor",
          code: "system-vendor-decides",
          message: meshVendorDecidesMessage(
            category?.name ?? "This category",
            resolved,
          ),
        });
      }
    });
  });

  return problems;
}

/**
 * Every panel across the order that cannot be built or submitted. Unlike the
 * mesh pricing warnings this is a BLOCKING check — an unbuildable panel must
 * not reach the factory — so the server actions reject on a non-empty result
 * and the form refuses to submit. Warnings remain visible through
 * meshPanelIssues but never block.
 */
export function meshSystemProblems(
  rooms: { panels: MeshSystemPanel[] }[],
  bands: MeshSystemBand[],
  rules: MeshDrawRulesByCategory = {},
): MeshSystemProblem[] {
  return meshPanelIssues(rooms, bands, rules).filter(
    (problem) => problem.level === "block",
  );
}
