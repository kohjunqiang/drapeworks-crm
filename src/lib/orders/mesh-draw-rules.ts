// Per-category mesh draw rules.
//
// Pure and deliberately shared by the consultation form, the order actions,
// manufacturing and the pricing calculator. A rule expressed once here cannot
// drift into four slightly different answers depending on which screen asked.
//
// Widths are centimetres; messages render metres. Limits are inclusive and a
// null limit means the category has no limit on that axis.

import type { MeshDraw, MeshOpeningType } from "@/lib/validation/mesh";

export type MeshOverLimitAction = "block" | "warn";

export type MeshCategoryDrawRules = {
  /** Catalogue name, verbatim — messages are read on site beside that name. */
  name: string;
  /** Whether a double draw gets the dynamic per-window customer surcharge. */
  doubleDrawDynamicEnabled: boolean;
  /** Floor for the dynamic double-draw surcharge, in basis points. */
  doubleDrawMinSurchargeBps: number;
  /** Margin improvement the dynamic surcharge must protect, in basis points. */
  doubleDrawMarginStepBps: number;
  /** Null = no width limit. */
  singleDrawMaxCm: number | null;
  doubleDrawMaxCm: number | null;
  /** warn downgrades width and leaf checks only; opening-shape rules always block. */
  overLimitAction: MeshOverLimitAction;
  allowsSlidingDoor: boolean;
  allowsLShape: boolean;
};

export type MeshDrawRulesByCategory = Record<string, MeshCategoryDrawRules>;

export type MeshDrawRulePanel = {
  categoryId?: string | null;
  widthCm?: number | null;
  draw?: MeshDraw | null;
  splitLeftCm?: number | null;
  splitRightCm?: number | null;
  openingType?: MeshOpeningType | null;
  isLShape?: boolean | null;
  /** Grandfathered by the draw-rules migration; see draw_rules_exempt. */
  exempt?: boolean | null;
};

export type MeshDrawRuleIssueLevel = "block" | "warn" | "vendor";

/** The saved shape a grandfathered panel must keep to remain exempt. */
export type MeshPanelRuleSnapshot = {
  exempt: boolean;
  categoryId: string | null;
  widthCm: number | null;
  draw: MeshDraw | null;
  splitLeftCm: number | null;
  splitRightCm: number | null;
  openingType: MeshOpeningType;
  isLShape: boolean;
};

/** Whether the panel still has exactly the shape its exemption belongs to. */
export function meshPanelMatchesRuleSnapshot(
  panel: MeshDrawRulePanel,
  snapshot: MeshPanelRuleSnapshot | undefined,
): boolean {
  if (!snapshot?.exempt) return false;
  const isDouble = panel.draw === "Double";
  const splitLeftCm = isDouble ? (panel.splitLeftCm ?? null) : null;
  const splitRightCm = isDouble ? (panel.splitRightCm ?? null) : null;
  return (
    (panel.categoryId || null) === snapshot.categoryId &&
    (panel.widthCm ?? null) === snapshot.widthCm &&
    (panel.draw ?? null) === snapshot.draw &&
    splitLeftCm === snapshot.splitLeftCm &&
    splitRightCm === snapshot.splitRightCm &&
    (panel.openingType ?? "window") === snapshot.openingType &&
    (panel.isLShape === true) === snapshot.isLShape
  );
}

export type MeshDrawRuleIssue = {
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

/** Database text/check values, narrowed at the boundary. */
export function meshOverLimitActionOf(
  value: string | null | undefined,
): MeshOverLimitAction {
  return value === "warn" ? "warn" : "block";
}

export function meshOpeningTypeOf(
  value: string | null | undefined,
): MeshOpeningType {
  return value === "sliding_door" ? "sliding_door" : "window";
}

// Limits read naturally without trailing zeroes (1.5 m, 3 m); the measured
// panel keeps both decimals so 2.30 m cannot be misread as 2.3 cm by a tired
// consultant. This matches the reviewed rule-message mockup.
function formatLimitMetres(cm: number): string {
  return String(Number((cm / 100).toFixed(2)));
}

function formatMeasuredMetres(cm: number): string {
  return (cm / 100).toFixed(2);
}

// Widths are entered in centimetres at centimetre precision. When metre
// rounding makes an over-limit width display as the limit itself ("max 1.5 m —
// this is 1.50 m"), the centimetre figure is the clearer one.
function formatMeasuredCentimetres(cm: number): string {
  return String(Number(cm.toFixed(2)));
}

function formatMeasuredWidthForLimit(measuredCm: number, limitCm: number): string {
  const metres = formatMeasuredMetres(measuredCm);
  return Number(metres) === Number(formatLimitMetres(limitCm))
    ? `${formatMeasuredCentimetres(measuredCm)} cm`
    : `${metres} m`;
}

export type MeshLeafCandidate = { side: "Left" | "Right"; widthCm: number };

/**
 * The constraining leaf of a double draw.
 *
 * When a split is entered we check both the entered leaf and its complement
 * from the panel width. That is deliberately conservative for a mismatched
 * split: 150 + 75 across a 300 opening leaves a 225 cm remainder, and the
 * factory cannot make the numbers all true at once. With no split entered the
 * leaves are treated as even.
 */
export function meshConstrainingLeaf(
  widthCm: number,
  splitLeftCm?: number | null,
  splitRightCm?: number | null,
): MeshLeafCandidate | null {
  const left = splitLeftCm != null && splitLeftCm > 0 ? splitLeftCm : null;
  const right = splitRightCm != null && splitRightCm > 0 ? splitRightCm : null;

  if (left == null && right == null) {
    return widthCm > 0
      ? { side: "Left", widthCm: widthCm / 2 }
      : null;
  }

  const candidates: MeshLeafCandidate[] = [];
  if (left != null) {
    candidates.push(
      { side: "Left", widthCm: left },
      { side: "Right", widthCm: widthCm - left },
    );
  }
  if (right != null) {
    candidates.push(
      { side: "Right", widthCm: right },
      { side: "Left", widthCm: widthCm - right },
    );
  }

  const possible = candidates.filter(
    (candidate) => Number.isFinite(candidate.widthCm) && candidate.widthCm > 0,
  );
  if (possible.length === 0) return null;
  return possible.reduce((largest, candidate) =>
    candidate.widthCm > largest.widthCm ? candidate : largest,
  );
}

function withoutFinalPeriod(message: string): string {
  return message.endsWith(".") ? message.slice(0, -1) : message;
}

function grandfatheredMessage(
  categoryName: string,
  reason: string,
): string {
  return `Saved before the new ${categoryName} rules — ${withoutFinalPeriod(reason)}. Change the category, width or draw to update it.`;
}

export type MeshDrawRuleCheckOptions = {
  /**
   * A leaf already carried onto the width being checked. Undefined derives the
   * leaf from the panel's own width and splits; an explicit null means no leaf
   * can be derived and suppresses only the leaf check.
   */
  leafOverride?: MeshLeafCandidate | null;
};

/**
 * Every category-rule issue for one panel.
 *
 * `exempt` does not erase the rule: it downgrades each block to the amber
 * grandfather notice, so the reader still sees exactly what is non-compliant.
 * Warn categories are priced at the normal rate; that consequence is part of
 * the warning text rather than something each UI composes itself.
 */
export function checkMeshPanelRules(
  panel: MeshDrawRulePanel,
  rules: MeshDrawRulesByCategory,
  options: MeshDrawRuleCheckOptions = {},
): MeshDrawRuleIssue[] {
  const categoryId = panel.categoryId ?? null;
  const category = categoryId ? rules[categoryId] : undefined;
  if (!categoryId || !category) return [];

  const issues: MeshDrawRuleIssue[] = [];
  const push = (
    level: "block" | "warn",
    code: MeshDrawRuleIssue["code"],
    message: string,
  ) => {
    if (panel.exempt === true && level === "block") {
      issues.push({
        level: "warn",
        code,
        message: grandfatheredMessage(category.name, message),
      });
    } else {
      issues.push({ level, code, message });
    }
  };

  if (panel.openingType === "sliding_door" && !category.allowsSlidingDoor) {
    push(
      "block",
      "sliding-door",
      `${category.name} can't be used for a sliding door.`,
    );
  }
  if (panel.isLShape === true && !category.allowsLShape) {
    push(
      "block",
      "l-shape",
      `${category.name} can't be used for an L shape.`,
    );
  }

  const widthCm = panel.widthCm;
  const draw = panel.draw;
  if (widthCm == null || widthCm <= 0 || draw == null) return issues;

  const widthLevel = category.overLimitAction === "warn" ? "warn" : "block";
  const warnSuffix =
    widthLevel === "warn"
      ? ` Beyond ${category.name}'s priced range — priced at the normal rate, confirm with the vendor.`
      : "";

  if (draw === "Double") {
    if (
      category.doubleDrawMaxCm != null &&
      widthCm > category.doubleDrawMaxCm
    ) {
      push(
        widthLevel,
        "double-width",
        `${category.name} double draw is max ${formatLimitMetres(category.doubleDrawMaxCm)} m — this is ${formatMeasuredWidthForLimit(widthCm, category.doubleDrawMaxCm)}.${warnSuffix}`,
      );
    }

    if (category.singleDrawMaxCm != null) {
      const leaf = options.leafOverride !== undefined
        ? options.leafOverride
        : meshConstrainingLeaf(
          widthCm,
          panel.splitLeftCm,
          panel.splitRightCm,
        );
      if (leaf && leaf.widthCm > category.singleDrawMaxCm) {
        push(
          widthLevel,
          "leaf-width",
          `${leaf.side} leaf ${formatMeasuredWidthForLimit(leaf.widthCm, category.singleDrawMaxCm)} is over the ${formatLimitMetres(category.singleDrawMaxCm)} m leaf max.${warnSuffix}`,
        );
      }
    }
  } else if (
    category.singleDrawMaxCm != null &&
    widthCm > category.singleDrawMaxCm
  ) {
    push(
      widthLevel,
      "single-width",
      `${category.name} single draw is max ${formatLimitMetres(category.singleDrawMaxCm)} m — this is ${formatMeasuredWidthForLimit(widthCm, category.singleDrawMaxCm)}.${warnSuffix}`,
    );
  }

  return issues;
}
