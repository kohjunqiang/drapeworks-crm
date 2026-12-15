// Everything that has to be true before an order's manufacturing measurements
// can be frozen and the order handed to a vendor.
//
// Pure on purpose, so it can run anywhere.
//
// HONESTY NOTE: today only the confirm action calls this. The reconciliation
// screen re-derives the same rules in its own client code rather than importing
// it. The two agree — each rule was checked case by case — but they agree by
// coincidence of two authors, not by construction. If you change a rule here,
// change it in src/components/manufacture/reconciliation-row.tsx too, or the
// screen will start promising something the action refuses. Wiring the screen
// to this function is the real fix and is worth doing.

import type { FulfilmentStatus } from "@/lib/db/schema";
import {
  checkMeshPanelRules,
  type MeshDrawRulesByCategory,
} from "@/lib/orders/mesh-draw-rules";
import { meshPanelLabel, windowLabel } from "@/lib/orders/window-label";
import {
  meshPoReadiness,
  type MeshPoReadinessProblem,
} from "@/lib/po/mesh-readiness";
import { STATUS_LABELS } from "@/lib/status-flow";

import { mfgConstrainingLeaf } from "./double-draw-split";
import {
  applyAllowance,
  applyTrackAllowance,
  effectiveAllowance,
  isManufacturable,
  resolveAllowance,
  type AllowanceBook,
  type AllowanceLine,
} from "./allowance";
import type { ManufactureLine } from "./load";

/** What a human typed for one line. Shaped to match the confirm payload's lines. */
export type LineOverride = {
  overrideWidthCm?: number | null;
  overrideHeightCm?: number | null;
  mfgSplitLeftCm?: number | null;
  mfgSplitRightCm?: number | null;
  overrideReason?: string | null;
};

/** Overrides keyed by `ManufactureLine.lineId`. */
export type OverrideMap = ReadonlyMap<string, LineOverride>;

export type PreconditionResult =
  | { ok: true }
  | { ok: false; reasons: string[] };

// Manufacturing measurements are derived between taking the money and placing
// the vendor order. Any other status means someone is on the wrong screen.
const CONFIRMABLE_FROM: FulfilmentStatus = "deposit_received";

const LINE_LABELS: Record<AllowanceLine, string> = {
  curtain: "Curtain",
  blind: "Blind",
  mesh: "Mesh",
};

// Room label verbatim — it is what the consultant wrote on site, and it is how
// whoever has to fix the problem will find the piece.
function locate(line: ManufactureLine): string {
  // position is 0-based in the database; every screen shows it 1-based. A
  // message naming "window 0" sends the reader looking for a row that does not
  // exist on the page they are staring at.
  return line.kind === "window"
    ? `${line.roomLabel} ${windowLabel(line.position, line.windowName)}`
    : `${line.roomLabel} ${meshPanelLabel(line.position, line.windowName)}`;
}

export type ManufactureMeshPoProblemCode =
  | MeshPoReadinessProblem["code"]
  | "missing-readiness-context"
  | "invalid-drill-edge";

export type ManufactureMeshPoProblem = Omit<MeshPoReadinessProblem, "code"> & {
  code: ManufactureMeshPoProblemCode;
};

function manufactureMeshPoProblem(
  line: ManufactureLine,
  code: "missing-readiness-context" | "invalid-drill-edge",
  detail: string,
): ManufactureMeshPoProblem {
  return {
    group: "B",
    code,
    panelId: line.lineId,
    panelLabel: locate(line),
    message: `${locate(line)}: ${detail}`,
  };
}

export function meshPoReadinessForLine(
  line: ManufactureLine,
  effectiveWidthCm: number | null,
  effectiveHeightCm: number | null,
): ManufactureMeshPoProblem[] {
  if (line.kind !== "mesh_panel" || line.meshPoEnabled !== true) {
    return [];
  }
  if (line.meshPo == null) {
    return [manufactureMeshPoProblem(
      line,
      "missing-readiness-context",
      "mesh PO readiness inputs are missing, so confirmation cannot be checked.",
    )];
  }

  const panel = {
    ...line.meshPo.panel,
    id: line.lineId,
    displayLabel: locate(line),
    position: line.position,
    mfgWidthCm: effectiveWidthCm,
    mfgHeightCm: effectiveHeightCm,
  };
  const edgeMm = line.meshPo.context.drillEdgeMm;
  const validEdge =
    typeof edgeMm === "number" &&
    Number.isInteger(edgeMm) &&
    edgeMm > 0;
  const drilled = panel.category?.drill === true;
  const problems: ManufactureMeshPoProblem[] = meshPoReadiness(
    panel,
    {
      ...line.meshPo.context,
      drillEdgeMm: edgeMm ?? 0,
    },
  ).filter((problem) =>
    validEdge || !drilled ||
    (problem.code !== "drill-width-too-short" &&
      problem.code !== "drill-height-too-short")
  );

  if (drilled && !validEdge) {
    problems.push(manufactureMeshPoProblem(
      line,
      "invalid-drill-edge",
      "mesh drill edge distance is missing or invalid; set a positive whole number of millimetres before confirming.",
    ));
  }
  return problems;
}

export type MeshPoBlockerPresentation = {
  message: string;
  guidance: string | null;
  href?: string;
  hrefLabel?: string;
};

export function meshPoBlockerPresentation(
  problem: ManufactureMeshPoProblem,
  options: {
    orderId: string;
    isAdmin: boolean;
    consultantName?: string | null;
  },
): MeshPoBlockerPresentation {
  if (problem.group === "A") {
    if (options.isAdmin) {
      return {
        message: problem.message,
        guidance: null,
        href: `/orders/${options.orderId}/edit`,
        hrefLabel: "Fix on the order",
      };
    }
    const consultant = options.consultantName?.trim() || "the consultant";
    return {
      message: problem.message,
      guidance: `Ask ${consultant} or an admin to fix it on the order.`,
    };
  }

  if (problem.code === "missing-readiness-context") {
    return {
      message: problem.message,
      guidance: options.isAdmin
        ? "Reload the page; if it persists, inspect the order's mesh PO data."
        : "Ask an admin to inspect the order's mesh PO data.",
    };
  }

  const href = problem.code === "category-missing-po-config"
    ? "/admin/product/mesh"
    : "/admin/procurement";
  if (options.isAdmin) {
    return {
      message: problem.message,
      guidance: null,
      href,
      hrefLabel: problem.code === "category-missing-po-config"
        ? "Fix mesh PO configuration"
        : problem.code === "invalid-drill-edge"
          ? "Fix drill settings"
          : "Fix procurement labels",
    };
  }
  return {
    message: problem.message,
    guidance: "Ask an admin to fix the mesh purchase-order configuration.",
  };
}

export function checkConfirmPreconditions(
  lines: ManufactureLine[],
  book: AllowanceBook,
  status: FulfilmentStatus,
  overrides: OverrideMap,
  meshRules: MeshDrawRulesByCategory = {},
): PreconditionResult {
  const reasons: string[] = [];

  if (status !== CONFIRMABLE_FROM) {
    reasons.push(
      `This order is at "${STATUS_LABELS[status]}". Manufacturing measurements can only be confirmed from "${STATUS_LABELS[CONFIRMABLE_FROM]}".`,
    );
  }

  if (lines.length === 0) {
    reasons.push("This order has nothing to manufacture.");
  }

  for (const line of lines) {
    const override = overrides.get(line.lineId);
    const overridden =
      override?.overrideWidthCm != null || override?.overrideHeightCm != null;

    const allowance = resolveAllowance(book, line.line);
    if (!allowance) {
      // Deduplicated below: one unconfigured line would otherwise repeat this
      // once per affected piece.
      reasons.push(
        `${LINE_LABELS[line.line]} allowance is not configured. Set it under Product → Allowances before confirming.`,
      );
      for (const readiness of meshPoReadinessForLine(line, null, null)) {
        reasons.push(readiness.message);
      }
      continue;
    }

    // A track-only rail confirms on width alone: there is no fabric panel to
    // cut, so a missing height must not block the order's other lines — and
    // no curtain drop reaches it either.
    if (line.trackOnly) {
      const appliedTrack = applyTrackAllowance(
        { widthCm: line.widthCm, heightCm: line.heightCm },
        allowance,
      );
      if (!appliedTrack) {
        reasons.push(
          `${locate(line)} has no measured width to work from.`,
        );
        continue;
      }
      const trackWidth = override?.overrideWidthCm ?? appliedTrack.mfgWidthCm;
      const trackHeight =
        line.heightCm != null
          ? (override?.overrideHeightCm ?? appliedTrack.mfgHeightCm)
          : null;
      if (trackWidth <= 0 || (trackHeight != null && trackHeight <= 0)) {
        reasons.push(
          `${locate(line)} would be cut at ${trackWidth} cm${trackHeight != null ? ` × ${trackHeight} cm` : ""}, which is not a buildable rail size.`,
        );
      }
      continue;
    }

    // The window's saved curtain drop REPLACES the configured height delta —
    // the same effectiveAllowance the screen and the confirm action use, so
    // the check cannot refuse a number the action would have accepted.
    const effective = effectiveAllowance(
      line.line,
      line.curtainHeightPreference,
      allowance,
      {
        meshPoEnabled: line.meshPoEnabled,
        hasInsetHorizontal: line.hasInsetHorizontal,
        hasInsetVertical: line.hasInsetVertical,
        mfgInsetDeductionCm: allowance.mfgInsetDeductionCm,
      },
    );
    if (effective.missingInsetDeductionAxes.length > 0) {
      const axes = effective.missingInsetDeductionAxes;
      reasons.push(
        `${locate(line)} has an inset affecting the ${axes.length === 2 ? "width and height" : axes[0]}, but the mesh inset deduction is not configured. Set it under Product → Allowances before confirming.`,
      );
      for (const readiness of meshPoReadinessForLine(line, null, null)) {
        reasons.push(readiness.message);
      }
      continue;
    }
    const applied = applyAllowance(
      { widthCm: line.widthCm, heightCm: line.heightCm },
      effective.allowance,
    );
    if (!applied) {
      reasons.push(
        `${locate(line)} has no measured width and height to work from.`,
      );
      for (const readiness of meshPoReadinessForLine(line, null, null)) {
        reasons.push(readiness.message);
      }
      continue;
    }

    // An override replaces the computed dimension, so it is the override that
    // has to be buildable — but only for the dimension it actually covers.
    const effectiveWidth = override?.overrideWidthCm ?? applied.mfgWidthCm;
    const effectiveHeight = override?.overrideHeightCm ?? applied.mfgHeightCm;

    for (const readiness of meshPoReadinessForLine(
      line,
      effectiveWidth,
      effectiveHeight,
    )) {
      reasons.push(readiness.message);
    }

    if (effectiveWidth <= 0 || effectiveHeight <= 0) {
      reasons.push(
        !isManufacturable(applied) && !overridden
          ? `${locate(line)} works out to ${applied.mfgWidthCm} × ${applied.mfgHeightCm} cm after the allowance, which cannot be manufactured. Change the allowance or the measurement.`
          : `${locate(line)} would be manufactured at ${effectiveWidth} × ${effectiveHeight} cm, which is not a buildable size.`,
      );
    }

    // Manufacturing re-checks the category rules against the width that will
    // actually be cut. The measured mesh split chooses its constraining leaf
    // on the opening first, then scales with the manufacturing width; no split
    // at all means an even pair. Mesh has no PO-split allocation, so the
    // curtain split fields play no part here. Warnings stay advisory exactly
    // as they do at order capture; only block-level issues stop confirmation.
    if (line.kind === "mesh_panel") {
      const leafOverride = mfgConstrainingLeaf(
        applied.sourceWidthCm,
        effectiveWidth,
        line.meshSplitLeftCm,
        line.meshSplitRightCm,
      );
      for (const issue of checkMeshPanelRules(
        {
          categoryId: line.meshCategoryId ?? null,
          widthCm: effectiveWidth,
          draw: line.meshDraw ?? null,
          splitLeftCm: null,
          splitRightCm: null,
          openingType: line.openingType ?? "window",
          isLShape: line.isLShape ?? false,
          exempt: line.drawRulesExempt ?? false,
        },
        meshRules,
        { leafOverride },
      )) {
        if (issue.level === "block") {
          reasons.push(`${locate(line)}: ${issue.message}`);
        }
      }
    }

    const hasMeasuredSplit =
      line.kind === "window" &&
      line.splitLeftCm != null &&
      line.splitRightCm != null;
    const hasManufacturingSplit =
      override?.mfgSplitLeftCm != null && override?.mfgSplitRightCm != null;
    if (line.kind === "mesh_panel" && hasManufacturingSplit) {
      reasons.push(`${locate(line)} does not use PO split widths.`);
    } else if (hasMeasuredSplit && !hasManufacturingSplit) {
      reasons.push(`${locate(line)} needs both left and right PO split widths.`);
    } else if (!hasMeasuredSplit && hasManufacturingSplit) {
      reasons.push(`${locate(line)} does not have a measured double-draw split.`);
    } else if (
      hasManufacturingSplit &&
      Math.abs(override.mfgSplitLeftCm! + override.mfgSplitRightCm! - effectiveWidth) > 0.000001
    ) {
      reasons.push(
        `${locate(line)} PO split must add up to its ${effectiveWidth} cm manufacturing width.`,
      );
    }
  }

  if (reasons.length === 0) return { ok: true };
  return { ok: false, reasons: [...new Set(reasons)] };
}
