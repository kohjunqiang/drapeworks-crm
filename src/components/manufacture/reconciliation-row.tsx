"use client";

// One line item on the reconciliation grid: what we measured, the allowance
// applied to it, and what the vendor is being told to build — three columns,
// left to right, so the arithmetic reads as a sentence.
//
// The allowance and the manufacturing figure are two views of ONE number
// (mfg = source + delta). Either is editable and the other follows. Editing
// them is free: no reason is demanded, because with an editable delta every
// manufacturing figure is reachable that way anyway, so requiring one would be
// friction that buys nothing. A reason can still be given and is still stored.
//
// Split out of reconciliation.tsx because the parent already carries the draft
// state, the summary and the confirm dialog; keeping the row here means neither
// file has to be read in full to change the other.

import {
  mfgConstrainingLeaf,
  scaleDoubleDrawSplit,
} from "@/lib/manufacture/double-draw-split";
import {
  beadShapeFor,
  defaultBeads,
  parseBeadCount,
} from "@/lib/manufacture/sfold-beads";
import type { DrawDirection } from "@/lib/db/schema";
import {
  meshBlindChoiceByCode,
  meshBlindChoicePoText,
} from "@/lib/orders/mesh-blind-choices";
import {
  checkMeshPanelRules,
  type MeshDrawRulesByCategory,
} from "@/lib/orders/mesh-draw-rules";
import { meshCmToMm } from "@/lib/po/mesh-drill";
import type { MeshDraw, MeshOpeningType } from "@/lib/validation/mesh";

export type ReconMeshPo = {
  drill: boolean;
  drillEdgeMm: number | null;
  supportFrameInput: boolean;
  trackInput: boolean;
  doorInput: boolean;
  requiresBlindChoice: boolean;
  allowsInvert: boolean;
  topTrackInstall: "front" | "upward" | null;
  bottomTrackInstall: "front" | "downward" | null;
  topTrackConcrete: boolean | null;
  bottomTrackConcrete: boolean | null;
  hasSupportFrame: boolean | null;
  topFrameInstall: "front" | "upward" | null;
  bottomFrameInstall: "front" | "downward" | null;
  sideFrameInstall: "front" | "outward" | null;
  trackWidth: "narrow" | "wide" | null;
  doorBase: "single" | "double" | null;
  blindCode: string | null;
  isInverted: boolean | null;
};

/** A line item with its computed manufacturing candidate, from the server. */
export type ReconLine = {
  lineId: string;
  kind: "window" | "mesh_panel";
  /** "Window 1" / "Panel 2" — position, made 1-based for a human. */
  label: string;
  /** Catalogue labels, verbatim. */
  description: string | null;
  /** A rail with no covering: only the width is procured, so the height
   *  column is absent (null) rather than demanded. Mirrors the width-only
   *  branch in lib/manufacture/preconditions.ts — keep the two agreeing. */
  trackOnly?: boolean;
  sourceWidthCm: number;
  sourceHeightCm: number | null;
  /** The allowance applied. May be ≤ 0, which is a state a human must resolve. */
  mfgWidthCm: number;
  mfgHeightCm: number | null;
  /** Measured left/right allocation for an off-centre double draw — windows only. */
  splitLeftCm?: number | null;
  splitRightCm?: number | null;
  /** Measured mesh leaf allocation, used only for the draw-rule check. */
  meshSplitLeftCm?: number | null;
  meshSplitRightCm?: number | null;
  /** Mesh draw-rule inputs, present only on mesh panels. */
  meshCategoryId?: string | null;
  meshDraw?: MeshDraw | null;
  openingType?: MeshOpeningType | null;
  isLShape?: boolean;
  drawRulesExempt?: boolean;
  /** Phase 19 order and panel inset inputs; undefined/false keeps legacy mesh behaviour. */
  meshPoEnabled?: boolean;
  hasInsetHorizontal?: boolean;
  hasInsetVertical?: boolean;
  /** The admin-configured manufacturing inset deduction, for the caption only. */
  insetDeductionCm?: number | null;
  meshPo?: ReconMeshPo;
  /** Whether this curtain takes S-fold runners — false on blinds and panels. */
  sFold: boolean;
  /** The window's draw direction; decides one bead count or a left/right pair. */
  draw: DrawDirection | null;
  /**
   * What produced the height delta, for display only — e.g. "Touch (−2 cm)"
   * on a saved drop, "Standard allowance (−8 cm)" on a legacy window that
   * still uses the configured allowance. Null on blinds and mesh panels.
   */
  heightBasisLabel: string | null;
};

/** What a person has typed into one row. Seeded from the computed candidate. */
export type RowDraft = {
  width: string;
  height: string;
  widthDelta: string;
  heightDelta: string;
  splitLeft: string;
  splitRight: string;
  beadCount: string;
  beadLeft: string;
  beadRight: string;
  reason: string;
};

/** Whether this line uses the curtain PO-split inputs. Mesh never does. */
export function expectsPoSplit(
  line: Pick<ReconLine, "splitLeftCm" | "splitRightCm">,
): boolean {
  return line.splitLeftCm != null && line.splitRightCm != null;
}

export type RowState = {
  widthCm: number | null;
  heightCm: number | null;
  widthOverridden: boolean;
  heightOverridden: boolean;
  splitOverridden: boolean;
  beadsOverridden: boolean;
  overridden: boolean;
  /** Recomputed against the source, so the figure shown always reconciles. */
  widthDeltaCm: number | null;
  heightDeltaCm: number | null;
  /** The allowance draft is not a whole number of centimetres. */
  widthDeltaInvalid: boolean;
  heightDeltaInvalid: boolean;
  splitLeftCm: number | null;
  splitRightCm: number | null;
  beadCount: number | null;
  beadLeft: number | null;
  beadRight: number | null;
  errors: string[];
  /** Non-blocking category-rule notices — priced-range and grandfathered rows. */
  warnings: string[];
};

export function draftFor(line: ReconLine): RowDraft {
  const split = scaleDoubleDrawSplit(
    line.mfgWidthCm,
    line.splitLeftCm,
    line.splitRightCm,
  );
  const beads = line.sFold ? defaultBeads(beadLine(line)) : null;
  return {
    width: String(line.mfgWidthCm),
    height: line.mfgHeightCm == null ? "" : String(line.mfgHeightCm),
    // Rounded to the same 2-decimal precision deltaFromSize displays at, so a
    // decimal source like 120.25 cannot float-error an integer allowance into
    // "-1.9999999999999716" and get itself rejected as fractional.
    widthDelta: String(Math.round((line.mfgWidthCm - line.sourceWidthCm) * 100) / 100),
    heightDelta:
      line.mfgHeightCm == null || line.sourceHeightCm == null
        ? ""
        : String(
            Math.round((line.mfgHeightCm - line.sourceHeightCm) * 100) / 100,
          ),
    splitLeft: split ? String(split.leftCm) : "",
    splitRight: split ? String(split.rightCm) : "",
    // Bead defaults come from the MEASURED width — a manufacturing allowance
    // edit must never move them, which is also why syncDraft leaves these
    // fields alone.
    beadCount: beads?.kind === "single" ? String(beads.count) : "",
    beadLeft: beads?.kind === "pair" ? String(beads.left) : "",
    beadRight: beads?.kind === "pair" ? String(beads.right) : "",
    reason: "",
  };
}

// The measured facts the bead defaults derive from — the opening, never the
// manufacturing width.
function beadLine(line: ReconLine): Parameters<typeof defaultBeads>[0] {
  return {
    draw: line.draw,
    widthCm: line.sourceWidthCm,
    splitLeftCm: line.splitLeftCm,
    splitRightCm: line.splitRightCm,
  };
}

// Positive centimetres with up to two decimal places, matching manufactureLineSchema. Rejecting
// the string rather than coercing it means "29 8" or "298.555" surfaces as an
// error the person can see, instead of quietly becoming 298.
export function parseCm(s: string): number | null {
  const t = s.trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Phase 19 mesh is the only line whose manufacturing allowance may need decimal precision. */
export function allowsDecimalDeltas(
  line: Partial<Pick<ReconLine, "kind" | "meshPoEnabled">>,
): boolean {
  return line.kind === "mesh_panel" && line.meshPoEnabled === true;
}

// A delta may be negative, zero, or positive — the sign is the whole point.
// Whole centimetres only except on a Phase 19 mesh panel, where inset-driven
// manufacturing sizes legitimately need up to two decimal places. Returns null
// for anything unparseable, including a lone "-" mid-typing, so the caller can
// leave the paired field alone rather than blanking it.
export function parseDelta(s: string, allowDecimals = false): number | null {
  const t = s.trim();
  if (allowDecimals) {
    if (!/^-?\d+(?:\.\d{1,2})?$/.test(t)) return null;
    const n = Number(t);
    if (!Number.isFinite(n)) return null;
    return Number.isSafeInteger(Math.round(n * 100)) ? n : null;
  }
  if (!/^-?\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : null;
}

/** The delta implied by a typed manufacturing size. "" when it does not parse. */
export function deltaFromSize(size: string, sourceCm: number): string | null {
  const n = parseCm(size);
  return n == null ? null : String(Math.round((n - sourceCm) * 100) / 100);
}

/** The manufacturing size implied by a typed delta. null when it does not parse. */
export function sizeFromDelta(
  delta: string,
  sourceCm: number,
  allowDecimals = false,
): string | null {
  const d = parseDelta(delta, allowDecimals);
  return d == null ? null : String(Math.round((sourceCm + d) * 100) / 100);
}

/**
 * Merge a keystroke into a row's draft, keeping the allowance and the
 * manufacturing figure in step.
 *
 * They are two views of one number (mfg = source + delta), so whichever the
 * person typed wins and the other follows. When what they typed does not parse
 * yet — a lone "-" part-way through typing "-12" — the paired field is left
 * alone rather than blanked out from under them.
 *
 * Pure and exported so it can be tested: this is the arithmetic that decides
 * what gets cut, and it lives in a "use client" module where nothing else can
 * reach it.
 */
export function syncDraft(
  line: Pick<ReconLine, "sourceWidthCm" | "sourceHeightCm"> &
    Partial<Pick<ReconLine, "kind" | "meshPoEnabled">>,
  current: RowDraft,
  next: Partial<RowDraft>,
): RowDraft {
  const merged = { ...current, ...next };
  const decimalDeltas = allowsDecimalDeltas(line);

  if (next.width !== undefined) {
    const delta = deltaFromSize(merged.width, line.sourceWidthCm);
    if (delta !== null) merged.widthDelta = delta;
  } else if (next.widthDelta !== undefined) {
    const size = sizeFromDelta(
      merged.widthDelta,
      line.sourceWidthCm,
      decimalDeltas,
    );
    if (size !== null) merged.width = size;
  }

  // A heightless rail has no height column to reconcile — leave it alone.
  if (line.sourceHeightCm == null) return merged;

  if (next.height !== undefined) {
    const delta = deltaFromSize(merged.height, line.sourceHeightCm);
    if (delta !== null) merged.heightDelta = delta;
  } else if (next.heightDelta !== undefined) {
    const size = sizeFromDelta(
      merged.heightDelta,
      line.sourceHeightCm,
      decimalDeltas,
    );
    if (size !== null) merged.height = size;
  }

  return merged;
}

function dimError(
  axis: "width" | "height",
  typed: string,
  computed: number,
): string {
  // Distinguish "the allowance produced something unbuildable" from "you
  // mistyped". The first is not the person's mistake and needs different
  // instructions.
  if (typed.trim() === String(computed) && computed <= 0) {
    return `The allowance takes this ${axis} to ${computed} cm, which cannot be manufactured. Change the allowance or the ${axis}.`;
  }
  return `Manufacturing ${axis} must be a positive number with up to 2 decimal places.`;
}

export function evaluateRow(
  line: ReconLine,
  draft: RowDraft,
  meshRules: MeshDrawRulesByCategory = {},
): RowState {
  const widthCm = parseCm(draft.width);
  const heightCm = parseCm(draft.height);
  // A track-only rail confirms on width alone — the height column is absent,
  // so nothing about it can be invalid or overridden.
  const heightless = line.trackOnly === true;
  // The allowance is validated in its own right, not just by the size it
  // implies: an unparseable draft leaves the paired size untouched, so without
  // this check a lone "-" would confirm the stale Make it never recomputed.
  const decimalDeltas = allowsDecimalDeltas(line);
  const widthDeltaInvalid = parseDelta(draft.widthDelta, decimalDeltas) == null;
  const heightDeltaInvalid =
    !heightless && parseDelta(draft.heightDelta, decimalDeltas) == null;
  const expectsSplit = expectsPoSplit(line);
  const splitLeftCm = expectsSplit ? parseCm(draft.splitLeft) : null;
  const splitRightCm = expectsSplit ? parseCm(draft.splitRight) : null;
  const defaultSplit = scaleDoubleDrawSplit(
    widthCm ?? line.mfgWidthCm,
    line.splitLeftCm,
    line.splitRightCm,
  );

  // "Adjusted" means "differs from what the configured allowance produced",
  // not "was typed in". Retyping 298 over a computed 298 is not an adjustment
  // and must not be flagged — nothing about the order changed.
  const widthOverridden = widthCm != null && widthCm !== line.mfgWidthCm;
  const heightOverridden =
    !heightless && heightCm != null && heightCm !== line.mfgHeightCm;
  const splitOverridden = expectsSplit && splitLeftCm != null && splitRightCm != null && (
    splitLeftCm !== defaultSplit?.leftCm || splitRightCm !== defaultSplit?.rightCm
  );
  // Beads are validated against the MEASURED default, same source as the
  // server derives: a non-default count is an override, and so is a value
  // that does not parse — the field was seeded valid, so an unreadable one
  // is something a person typed.
  const beadDefault = line.sFold ? defaultBeads(beadLine(line)) : null;
  const beadCount =
    beadDefault?.kind === "single" ? parseBeadCount(draft.beadCount) : null;
  const beadLeft =
    beadDefault?.kind === "pair" ? parseBeadCount(draft.beadLeft) : null;
  const beadRight =
    beadDefault?.kind === "pair" ? parseBeadCount(draft.beadRight) : null;
  const beadsOverridden =
    (beadDefault?.kind === "single" &&
      beadCount != null &&
      beadCount !== beadDefault.count) ||
    (beadDefault?.kind === "pair" &&
      beadLeft != null &&
      beadRight != null &&
      (beadLeft !== beadDefault.left || beadRight !== beadDefault.right));

  const overridden =
    widthOverridden || heightOverridden || splitOverridden || beadsOverridden;

  const errors: string[] = [];
  const warnings: string[] = [];
  const deltaCopy = decimalDeltas
    ? "a number of centimetres with up to 2 decimal places"
    : "a whole number of centimetres";
  if (widthDeltaInvalid) {
    errors.push(`The width allowance must be ${deltaCopy}.`);
  }
  if (heightDeltaInvalid) {
    errors.push(`The height allowance must be ${deltaCopy}.`);
  }
  if (widthCm == null) {
    errors.push(dimError("width", draft.width, line.mfgWidthCm));
  }
  if (!heightless && heightCm == null) {
    errors.push(
      dimError("height", draft.height, line.mfgHeightCm ?? Number.NaN),
    );
  }

  // The server applies category rules to the manufacturing width. Mirror that
  // here so the Confirm button is never enabled for a row the action will reject.
  if (line.kind === "mesh_panel") {
    const leafOverride = mfgConstrainingLeaf(
      line.sourceWidthCm,
      widthCm,
      line.meshSplitLeftCm,
      line.meshSplitRightCm,
    );
    for (const issue of checkMeshPanelRules(
      {
        categoryId: line.meshCategoryId ?? null,
        widthCm,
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
      if (issue.level === "block") errors.push(issue.message);
      else warnings.push(issue.message);
    }

    const meshPo = line.meshPoEnabled === true ? line.meshPo : undefined;
    const drillEdgeMm = meshPo?.drillEdgeMm;
    const validDrillEdge =
      typeof drillEdgeMm === "number" &&
      Number.isInteger(drillEdgeMm) &&
      drillEdgeMm > 0;
    if (meshPo?.drill === true && validDrillEdge) {
      if (
        widthCm != null &&
        meshCmToMm(widthCm) <= drillEdgeMm * 2
      ) {
        errors.push(
          "manufacturing width is too short for drilling at the configured edge distance; the measurement needs checking.",
        );
      }
      if (
        meshPo.supportFrameInput &&
        meshPo.hasSupportFrame === true &&
        heightCm != null &&
        meshCmToMm(heightCm) <= drillEdgeMm * 2
      ) {
        errors.push(
          "manufacturing height is too short for drilling the side frames at the configured edge distance; the measurement needs checking.",
        );
      }
    }
  }

  if (expectsSplit && (splitLeftCm == null || splitRightCm == null)) {
    errors.push("Enter positive centimetres with up to 2 decimal places for both PO split widths.");
  } else if (
    expectsSplit &&
    widthCm != null &&
    Math.abs(splitLeftCm! + splitRightCm! - widthCm) > 0.000001
  ) {
    errors.push(
      `The PO split must add up to the ${widthCm} cm manufacturing width.`,
    );
  }
  if (beadDefault?.kind === "single" && beadCount == null) {
    errors.push("The S-fold bead count must be a positive even whole number.");
  }
  if (
    beadDefault?.kind === "pair" &&
    (beadLeft == null || beadRight == null)
  ) {
    errors.push(
      "Enter a positive even whole number for both the left and right bead counts.",
    );
  }

  return {
    widthCm,
    heightCm,
    widthOverridden,
    heightOverridden,
    splitOverridden,
    beadsOverridden,
    overridden,
    // Null when the axis's own delta draft is invalid: the paired size is
    // stale mid-typing, so a delta recomputed from it would count a value the
    // person never entered as a resize. The widthCm/heightCm pair is left
    // alone — that stale Make is what stays visible until typing finishes.
    widthDeltaCm:
      widthCm == null || widthDeltaInvalid
        ? null
        : Math.round((widthCm - line.sourceWidthCm) * 100) / 100,
    heightDeltaCm:
      heightless || heightCm == null || heightDeltaInvalid || line.sourceHeightCm == null
        ? null
        : Math.round((heightCm - line.sourceHeightCm) * 100) / 100,
    widthDeltaInvalid,
    heightDeltaInvalid,
    splitLeftCm,
    splitRightCm,
    beadCount,
    beadLeft,
    beadRight,
    errors,
    warnings,
  };
}

// Alignment is deliberately NOT set here. Two same-specificity Tailwind classes
// resolve by stylesheet order rather than by the order they appear in the
// attribute, so a per-input `text-center` could not reliably beat a `text-right`
// baked into this string. Each input states its own alignment instead.
const INPUT_BASE =
  "min-h-11 px-3 py-2.5 sm:min-h-0 sm:px-2 sm:py-1 border rounded text-base sm:text-sm tabular-nums font-semibold " +
  "focus:outline-none focus:border-teal-500 disabled:bg-slate-50 disabled:text-slate-500";

function toneFor(invalid: boolean, adjusted: boolean): string {
  if (invalid) return "border-rose-400 bg-rose-50 text-rose-900";
  if (adjusted) return "border-amber-400 bg-amber-50 text-amber-900";
  return "border-slate-200 bg-white text-slate-900";
}

/**
 * The allowance box is coloured by SIGN, not by validity: red takes material
 * off the opening, green adds it, and a zero allowance is quiet because it
 * changes nothing.
 *
 * Note that negative is the ordinary case — curtains ship at −2/−4 — so most
 * rows read red on a healthy order. The colour is answering "which way does
 * this go", not "is something wrong"; errors still surface on the
 * manufacturing box and in the row's error list.
 */
export function deltaTone(delta: string, allowDecimals = false): string {
  const d = parseDelta(delta, allowDecimals);
  if (d == null) return "border-slate-300 bg-white text-slate-900";
  if (d < 0) return "border-rose-300 bg-rose-50 text-rose-700";
  if (d > 0) return "border-emerald-300 bg-emerald-50 text-emerald-700";
  return "border-slate-200 bg-white text-slate-400";
}

/** The inset explanation under an affected axis, using the configured deduction verbatim. */
export function insetCaptionForAxis(
  line: Partial<Pick<
    ReconLine,
    | "kind"
    | "meshPoEnabled"
    | "hasInsetHorizontal"
    | "hasInsetVertical"
    | "insetDeductionCm"
  >>,
  axis: "width" | "height",
): string | null {
  if (line.kind !== "mesh_panel" || line.meshPoEnabled !== true) return null;
  const affected =
    axis === "width"
      ? line.hasInsetHorizontal === true
      : line.hasInsetVertical === true;
  const deduction = line.insetDeductionCm;
  if (
    !affected ||
    typeof deduction !== "number" ||
    !Number.isFinite(deduction) ||
    deduction <= 0
  ) {
    return null;
  }
  const placement = axis === "width" ? "left & right" : "top & bottom";
  return `Includes inset ${placement} (−${deduction} cm)`;
}

/** An overridden axis no longer includes its automatic inset deduction, so its caption goes with it. */
export function visibleInsetCaption(
  line: Parameters<typeof insetCaptionForAxis>[0],
  axis: "width" | "height",
  overridden: boolean,
): string | null {
  return overridden ? null : insetCaptionForAxis(line, axis);
}

/**
 * One axis across all three columns.
 *
 * On mobile the axis is a real grid group: the three cells stack together and
 * Height gets a rule above it, so the two axes can't read as one list of six
 * cells. From `sm:` up it becomes `display: contents` — which discards the
 * group's margin/border/padding — so the six cells of a two-axis row turn into
 * direct children of ONE grid. That is what keeps Width and Height aligned by
 * construction on desktop — the previous flex-per-column layout let the two
 * rows size independently and drift apart whenever a value was wider.
 */
function AxisRow({
  axis,
  lineId,
  pieceLabel,
  sourceCm,
  size,
  delta,
  invalid,
  deltaInvalid,
  adjusted,
  disabled,
  basisCaption,
  decimalDeltas,
  onSize,
  onDelta,
}: {
  axis: "Width" | "Height";
  lineId: string;
  pieceLabel: string;
  sourceCm: number;
  size: string;
  delta: string;
  invalid: boolean;
  /** The allowance draft is not a whole number — flagged on the delta box. */
  deltaInvalid: boolean;
  adjusted: boolean;
  disabled: boolean;
  /** Where the seeded delta came from — a saved drop or the standard allowance. */
  basisCaption?: string | null;
  /** Whether this line accepts up to two decimal places in its allowance inputs. */
  decimalDeltas: boolean;
  onSize: (v: string) => void;
  onDelta: (v: string) => void;
}) {
  const lower = axis.toLowerCase();
  return (
    <div
      className={`grid gap-y-2 sm:contents ${
        axis === "Height" ? "mt-4 border-t border-slate-200 pt-4" : ""
      }`}
    >
      <div className="flex items-center gap-2 min-w-0">
        <span className="w-14 shrink-0 text-xs text-slate-500">{axis}</span>
        <span className="text-sm text-slate-600 tabular-nums">
          {sourceCm} cm
        </span>
      </div>

      <div className="flex items-center gap-1.5 sm:justify-center">
        <span className="sm:hidden w-14 shrink-0 text-xs text-slate-500">
          Allowance
        </span>
        <span className="flex flex-col gap-0.5">
          <span className="flex items-center gap-1.5">
            <input
              id={`${lineId}-${lower}-delta`}
              inputMode="text"
              aria-label={`${pieceLabel} ${lower} allowance in cm`}
              aria-invalid={deltaInvalid}
              disabled={disabled}
              value={delta}
              onChange={(e) => onDelta(e.target.value)}
              className={`w-16 text-center ${INPUT_BASE} ${deltaInvalid ? "border-rose-400 bg-rose-50 text-rose-900" : deltaTone(delta, decimalDeltas)}`}
            />
            <span className="text-xs text-slate-400">cm</span>
          </span>
          {basisCaption && (
            <span className="text-[11px] leading-tight text-slate-400">
              {basisCaption}
            </span>
          )}
        </span>
      </div>

      <div className="flex items-center gap-1.5 sm:justify-end">
        <span className="sm:hidden w-14 shrink-0 text-xs text-slate-500">
          Make
        </span>
        <input
          id={`${lineId}-${lower}`}
          inputMode="decimal"
          aria-label={`${pieceLabel} manufacturing ${lower} in cm`}
          aria-invalid={invalid}
          disabled={disabled}
          value={size}
          onChange={(e) => onSize(e.target.value)}
          className={`w-20 text-right ${INPUT_BASE} ${toneFor(invalid, adjusted)}`}
        />
        <span className="text-xs text-slate-400">cm</span>
      </div>
    </div>
  );
}

export type MeshPoInputItem = {
  label: string;
  value: string;
  note?: string;
};

function installLabel(value: string | null): string {
  if (value == null) return "Not set";
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function yesNo(value: boolean | null): string {
  if (value == null) return "Not set";
  return value ? "Yes" : "No";
}

export function meshPoInputItems(line: ReconLine): MeshPoInputItem[] {
  const po = line.meshPoEnabled === true ? line.meshPo : undefined;
  if (line.kind !== "mesh_panel" || po == null) return [];

  const items: MeshPoInputItem[] = [
    { label: "Draw", value: line.meshDraw ?? "Not set" },
  ];
  if (
    line.meshDraw === "Double" &&
    line.meshSplitLeftCm != null &&
    line.meshSplitRightCm != null
  ) {
    items.push({
      label: "Measured split",
      value: `Left ${line.meshSplitLeftCm} cm / Right ${line.meshSplitRightCm} cm`,
    });
  }
  if (po.drill) {
    items.push(
      { label: "Top track installation", value: installLabel(po.topTrackInstall) },
      { label: "Bottom track installation", value: installLabel(po.bottomTrackInstall) },
    );
    if (po.topTrackConcrete != null) {
      items.push({ label: "Top track concrete", value: yesNo(po.topTrackConcrete) });
    }
    if (po.bottomTrackConcrete != null) {
      items.push({ label: "Bottom track concrete", value: yesNo(po.bottomTrackConcrete) });
    }
  }

  if (po.supportFrameInput) {
    items.push({ label: "Support frame", value: yesNo(po.hasSupportFrame) });
    if (po.hasSupportFrame === true) {
      items.push(
        { label: "Top frame installation", value: installLabel(po.topFrameInstall) },
        { label: "Bottom frame installation", value: installLabel(po.bottomFrameInstall) },
        { label: "Side frame installation", value: installLabel(po.sideFrameInstall) },
      );
    }
  }

  if (po.trackInput) {
    items.push({
      label: "Track width",
      value: po.trackWidth == null
        ? "Not set"
        : po.trackWidth === "narrow"
          ? "窄边 thin"
          : "宽边 thick",
    });
  }
  if (po.doorInput) {
    items.push({
      label: "Door base",
      value: po.doorBase == null
        ? "Not set"
        : po.doorBase === "single"
          ? "单面 single-sided"
          : "双面 double-sided",
    });
  }
  if (po.requiresBlindChoice) {
    const choice = meshBlindChoiceByCode(po.blindCode);
    items.push({
      label: "Blind",
      value: choice == null ? po.blindCode ?? "Not set" : meshBlindChoicePoText(choice),
      note: choice?.blackout === true ? "Blackout — CRM only" : undefined,
    });
  }
  if (po.allowsInvert && po.isInverted != null) {
    items.push({ label: "Inverted", value: yesNo(po.isInverted) });
  }
  return items;
}

export function ReconciliationRow({
  line,
  roomLabel,
  draft,
  state,
  disabled,
  onChange,
  onReset,
}: {
  line: ReconLine;
  /** Only used for the inputs' accessible names. `line.label` is "Window 1",
   *  which repeats in every room — the room is what tells them apart. */
  roomLabel: string;
  draft: RowDraft;
  state: RowState;
  disabled: boolean;
  onChange: (patch: Partial<RowDraft>) => void;
  onReset: () => void;
}) {
  const tone =
    state.errors.length > 0
      ? "bg-rose-50/60"
      : state.overridden
        ? "bg-amber-50/50"
        : "";
  const piece = `${roomLabel} ${line.label}`;
  const hasSplit = expectsPoSplit(line);
  const splitTotal = state.splitLeftCm != null && state.splitRightCm != null
    ? state.splitLeftCm + state.splitRightCm
    : null;
  const splitValid = splitTotal != null && state.widthCm != null && Math.abs(splitTotal - state.widthCm) < 0.000001;
  const decimalDeltas = allowsDecimalDeltas(line);
  const meshPoItems = meshPoInputItems(line);

  return (
    <div className={`border-t border-slate-100 px-4 py-3 ${tone}`}>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 mb-2">
        <span className="text-sm font-semibold text-slate-900">
          {line.label}
        </span>
        {line.description && (
          <span className="text-xs text-slate-500 break-words">
            {line.description}
          </span>
        )}
        {state.overridden && (
          <span className="inline-flex items-center rounded bg-amber-100 border border-amber-300 px-1.5 py-0.5 text-[11px] font-medium text-amber-900">
            Adjusted
          </span>
        )}
      </div>

      {/* One grid for both axes and all three columns, so Width and Height line
          up by construction rather than by two independent flex rows agreeing
          about their own widths. */}
      {/* 1fr on both flanks puts the allowance in the visual centre, between
          the two measurements it relates. */}
      <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] gap-x-4 gap-y-2 sm:items-center">
        <AxisRow
          axis="Width"
          lineId={line.lineId}
          pieceLabel={piece}
          sourceCm={line.sourceWidthCm}
          size={draft.width}
          delta={draft.widthDelta}
          invalid={state.widthCm == null}
          deltaInvalid={state.widthDeltaInvalid}
          adjusted={state.widthOverridden}
          disabled={disabled}
          basisCaption={visibleInsetCaption(
            line,
            "width",
            state.widthOverridden,
          )}
          decimalDeltas={decimalDeltas}
          onSize={(width) => onChange({ width })}
          onDelta={(widthDelta) => onChange({ widthDelta })}
        />
        {hasSplit && (
          <fieldset className="sm:col-span-3 rounded-md bg-slate-50 px-3 py-3 ring-1 ring-inset ring-slate-200">
            <legend className="sr-only">Double-draw width split</legend>
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <div className="text-xs font-semibold text-slate-700">
                Double-draw width split
              </div>
              <div className="text-[11px] text-slate-500">
                Left + right must equal the {state.widthCm ?? "—"} cm manufacturing width
              </div>
            </div>
            <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="rounded-md border border-slate-200 bg-white px-3 py-2.5">
                <div className="text-[11px] font-medium text-slate-500">Measured split</div>
                <div className="mt-1.5 grid grid-cols-2 gap-3 tabular-nums">
                  <div>
                    <div className="text-[11px] text-slate-400">Left</div>
                    <div className="mt-0.5 text-sm font-semibold text-slate-700">
                      {line.splitLeftCm} <span className="text-xs font-normal text-slate-400">cm</span>
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-400">Right</div>
                    <div className="mt-0.5 text-sm font-semibold text-slate-700">
                      {line.splitRightCm} <span className="text-xs font-normal text-slate-400">cm</span>
                    </div>
                  </div>
                </div>
              </div>

              <div className="rounded-md border border-slate-200 bg-white px-3 py-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-medium text-slate-500">PO split</span>
                  {splitValid ? (
                    <span className="text-[11px] font-medium text-emerald-700">
                      Total {splitTotal} cm ✓
                    </span>
                  ) : (
                    <span className="text-[11px] font-medium text-rose-700">
                      Total {splitTotal ?? "—"} cm · needs {state.widthCm ?? "—"} cm
                    </span>
                  )}
                </div>
                <div className="mt-1.5 grid grid-cols-2 gap-3">
                  <label className="block text-[11px] text-slate-500">
                    Left
                    <span className="mt-0.5 flex items-center gap-1">
                      <input
                        inputMode="decimal"
                        aria-label={`${piece} PO left split in cm`}
                        disabled={disabled}
                        value={draft.splitLeft}
                        onChange={(e) => onChange({ splitLeft: e.target.value })}
                        className={`min-w-0 w-full rounded border min-h-11 px-3 py-2.5 sm:min-h-0 sm:px-2 sm:py-1 text-right text-base sm:text-sm font-semibold text-slate-900 focus:outline-none focus:border-teal-600 ${
                          state.splitLeftCm == null ? "border-rose-400 bg-rose-50" : "border-slate-300 bg-white"
                        }`}
                      />
                      <span className="text-xs text-slate-400">cm</span>
                    </span>
                  </label>
                  <label className="block text-[11px] text-slate-500">
                    Right
                    <span className="mt-0.5 flex items-center gap-1">
                      <input
                        inputMode="decimal"
                        aria-label={`${piece} PO right split in cm`}
                        disabled={disabled}
                        value={draft.splitRight}
                        onChange={(e) => onChange({ splitRight: e.target.value })}
                        className={`min-w-0 w-full rounded border min-h-11 px-3 py-2.5 sm:min-h-0 sm:px-2 sm:py-1 text-right text-base sm:text-sm font-semibold text-slate-900 focus:outline-none focus:border-teal-600 ${
                          state.splitRightCm == null ? "border-rose-400 bg-rose-50" : "border-slate-300 bg-white"
                        }`}
                      />
                      <span className="text-xs text-slate-400">cm</span>
                    </span>
                  </label>
                </div>
              </div>
            </div>
          </fieldset>
        )}
        {line.trackOnly ? (
          <p className="text-xs text-slate-500 sm:col-span-3">
            Rail — the track order cuts to this width; there is no height to
            make.
          </p>
        ) : (
          <AxisRow
            axis="Height"
            lineId={line.lineId}
            pieceLabel={piece}
            sourceCm={line.sourceHeightCm ?? 0}
            size={draft.height}
            delta={draft.heightDelta}
            invalid={state.heightCm == null}
            deltaInvalid={state.heightDeltaInvalid}
            adjusted={state.heightOverridden}
            disabled={disabled}
            basisCaption={
              line.heightBasisLabel ??
              visibleInsetCaption(line, "height", state.heightOverridden)
            }
            decimalDeltas={decimalDeltas}
            onSize={(height) => onChange({ height })}
            onDelta={(heightDelta) => onChange({ heightDelta })}
          />
        )}
      </div>

      {meshPoItems.length > 0 && (
        <div className="mt-3 rounded-md bg-slate-50 px-3 py-3 ring-1 ring-inset ring-slate-200">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <div className="text-xs font-semibold text-slate-700">PO inputs</div>
            <div className="text-[11px] text-slate-500">Read only — ask the consultant or an admin to correct them</div>
          </div>
          <div className="mt-2 grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-2 lg:grid-cols-3">
            {meshPoItems.map((item) => (
              <div key={item.label}>
                <div className="text-[11px] font-medium text-slate-500">{item.label}</div>
                <div className="mt-0.5 text-sm font-medium text-slate-700">
                  {item.value}
                </div>
                {item.note && (
                  <div className="mt-0.5 text-[11px] font-medium text-amber-700">
                    {item.note}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {line.sFold && (
        <fieldset className="mt-3 rounded-md bg-slate-50 px-3 py-3 ring-1 ring-inset ring-slate-200">
          <legend className="sr-only">S-fold beads</legend>
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <div className="text-xs font-semibold text-slate-700">
              S-fold beads
            </div>
            <div className="text-[11px] text-slate-500">
              Based on measured width; rounded up to an even count
            </div>
          </div>
          {beadShapeFor(line.draw) === "pair" ? (
            <div className="mt-2 grid grid-cols-2 gap-3">
              <label className="block text-[11px] text-slate-500">
                Left
                <span className="mt-0.5 flex items-center gap-1">
                  <input
                    inputMode="numeric"
                    aria-label={`${piece} S-fold left bead count`}
                    aria-invalid={state.beadLeft == null}
                    disabled={disabled}
                    value={draft.beadLeft}
                    onChange={(e) => onChange({ beadLeft: e.target.value })}
                    className={`min-w-0 w-full rounded border min-h-11 px-3 py-2.5 sm:min-h-0 sm:px-2 sm:py-1 text-right text-base sm:text-sm font-semibold text-slate-900 focus:outline-none focus:border-teal-600 ${
                      state.beadLeft == null
                        ? "border-rose-400 bg-rose-50"
                        : state.beadsOverridden
                          ? "border-amber-400 bg-amber-50"
                          : "border-slate-300 bg-white"
                    }`}
                  />
                </span>
              </label>
              <label className="block text-[11px] text-slate-500">
                Right
                <span className="mt-0.5 flex items-center gap-1">
                  <input
                    inputMode="numeric"
                    aria-label={`${piece} S-fold right bead count`}
                    aria-invalid={state.beadRight == null}
                    disabled={disabled}
                    value={draft.beadRight}
                    onChange={(e) => onChange({ beadRight: e.target.value })}
                    className={`min-w-0 w-full rounded border min-h-11 px-3 py-2.5 sm:min-h-0 sm:px-2 sm:py-1 text-right text-base sm:text-sm font-semibold text-slate-900 focus:outline-none focus:border-teal-600 ${
                      state.beadRight == null
                        ? "border-rose-400 bg-rose-50"
                        : state.beadsOverridden
                          ? "border-amber-400 bg-amber-50"
                          : "border-slate-300 bg-white"
                    }`}
                  />
                </span>
              </label>
            </div>
          ) : (
            <div className="mt-2">
              <label className="block text-[11px] text-slate-500">
                Beads
                <span className="mt-0.5 flex items-center gap-1">
                  <input
                    inputMode="numeric"
                    aria-label={`${piece} S-fold bead count`}
                    aria-invalid={state.beadCount == null}
                    disabled={disabled}
                    value={draft.beadCount}
                    onChange={(e) => onChange({ beadCount: e.target.value })}
                    className={`w-24 rounded border min-h-11 px-3 py-2.5 sm:min-h-0 sm:px-2 sm:py-1 text-right text-base sm:text-sm font-semibold text-slate-900 focus:outline-none focus:border-teal-600 ${
                      state.beadCount == null
                        ? "border-rose-400 bg-rose-50"
                        : state.beadsOverridden
                          ? "border-amber-400 bg-amber-50"
                          : "border-slate-300 bg-white"
                    }`}
                  />
                </span>
              </label>
            </div>
          )}
        </fieldset>
      )}

      {state.overridden && (
        <div className="mt-3">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
            <label
              htmlFor={`${line.lineId}-reason`}
              className="text-xs font-medium text-amber-900"
            >
              Why? (optional — goes on the record)
            </label>
            <button
              type="button"
              onClick={onReset}
              disabled={disabled}
              className="inline-flex items-center min-h-11 px-2 sm:min-h-0 sm:px-0 text-xs text-slate-500 hover:text-slate-900 underline underline-offset-2"
            >
              Reset to {line.mfgWidthCm}{line.mfgHeightCm != null ? ` × ${line.mfgHeightCm}` : ""} cm
            </button>
          </div>
          <textarea
            id={`${line.lineId}-reason`}
            rows={2}
            maxLength={500}
            disabled={disabled}
            value={draft.reason}
            onChange={(e) => onChange({ reason: e.target.value })}
            placeholder="e.g. site re-measure — the ledge is 4cm proud of the wall"
            className="w-full px-3 py-2 border border-amber-300 rounded text-base sm:text-sm bg-white focus:outline-none focus:border-amber-500"
          />
        </div>
      )}

      {state.warnings.length > 0 && (
        <ul className="mt-2 space-y-0.5 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          {state.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      )}

      {state.errors.length > 0 && (
        <ul className="mt-2 space-y-0.5 text-xs text-rose-700">
          {state.errors.map((e) => (
            <li key={e}>⚠ {e}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
