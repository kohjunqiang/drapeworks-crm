import {
  CURTAIN_HEIGHT_DELTA_CM,
  type CurtainHeightPreference,
} from "@/lib/curtain-height-preference";
import type { CurtainProductLine } from "@/lib/db/schema";

// The three lines an allowance can be configured for. Curtains and blinds are
// the two curtain_series product lines; mesh is its own product.
export type AllowanceLine = CurtainProductLine | "mesh";

export type Allowance = {
  widthDeltaCm: number;
  heightDeltaCm: number;
};

/** The configured base allowance plus the separately administered mesh inset deduction. */
export type ConfiguredAllowance = Allowance & {
  mfgInsetDeductionCm?: number | null;
};

// null means UNCONFIGURED. A configured allowance of 0/0 is a real answer
// ("manufacture at the measured size") and must not be confused with it.
export type AllowanceBook = Record<AllowanceLine, ConfiguredAllowance | null>;

export function resolveAllowance(
  book: AllowanceBook,
  line: AllowanceLine,
): ConfiguredAllowance | null {
  return book[line] ?? null;
}

export type MeshInsetAllowanceInput = {
  meshPoEnabled?: boolean | null;
  hasInsetHorizontal?: boolean | null;
  hasInsetVertical?: boolean | null;
  mfgInsetDeductionCm?: number | null;
};

export type InsetDeductionAxis = "width" | "height";

export type LineAllowance = {
  /** The allowance to apply — height delta already substituted when a preference governs it. */
  allowance: Allowance;
  /** What produced the height delta: the window's saved drop, or the configured allowance. */
  heightSource: "preference" | "configured";
  heightPreference: CurtainHeightPreference | null;
  /** Inset axes that need the admin-configured deduction but cannot use it because it is absent or invalid. */
  missingInsetDeductionAxes: InsetDeductionAxis[];
};

function roundCm(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * The allowance a line item actually manufactures to.
 *
 * A saved curtain height preference REPLACES the configured curtain height
 * delta — manufacturing height is measured + preference, never
 * measured + allowance + preference. Width is untouched, and so are blinds
 * and mesh: a preference only exists on a curtain window. A null preference
 * (any window saved before the field) keeps the configured delta verbatim, so
 * the three call sites — the reconciliation screen, the precondition check
 * and the confirm action — all see the same effective allowance.
 */
export function effectiveAllowance(
  line: AllowanceLine,
  heightPreference: CurtainHeightPreference | null | undefined,
  allowance: ConfiguredAllowance,
  inset: MeshInsetAllowanceInput = {},
): LineAllowance {
  const preference =
    line === "curtain" ? (heightPreference ?? null) : null;
  const base: Allowance = preference == null
    ? "mfgInsetDeductionCm" in allowance
      ? {
          widthDeltaCm: allowance.widthDeltaCm,
          heightDeltaCm: allowance.heightDeltaCm,
        }
      : allowance
    : {
        widthDeltaCm: allowance.widthDeltaCm,
        heightDeltaCm: CURTAIN_HEIGHT_DELTA_CM[preference],
      };
  const result = {
    heightSource: preference == null
      ? ("configured" as const)
      : ("preference" as const),
    heightPreference: preference,
  };

  const insetApplies = line === "mesh" && inset.meshPoEnabled === true;
  if (!insetApplies) {
    return { ...result, allowance: base, missingInsetDeductionAxes: [] };
  }

  const affectsWidth = inset.hasInsetHorizontal === true;
  const affectsHeight = inset.hasInsetVertical === true;
  if (!affectsWidth && !affectsHeight) {
    return { ...result, allowance: base, missingInsetDeductionAxes: [] };
  }

  const deduction = inset.mfgInsetDeductionCm;
  const configured =
    typeof deduction === "number" && Number.isFinite(deduction) && deduction > 0;
  if (!configured) {
    return {
      ...result,
      allowance: base,
      missingInsetDeductionAxes: [
        ...(affectsWidth ? ["width" as const] : []),
        ...(affectsHeight ? ["height" as const] : []),
      ],
    };
  }

  return {
    ...result,
    allowance: {
      widthDeltaCm: roundCm(
        base.widthDeltaCm - (affectsWidth ? deduction : 0),
      ),
      heightDeltaCm: roundCm(
        base.heightDeltaCm - (affectsHeight ? deduction : 0),
      ),
    },
    missingInsetDeductionAxes: [],
  };
}

export type SourceDims = {
  widthCm: number | null;
  heightCm: number | null;
};

export type AppliedAllowance = {
  sourceWidthCm: number;
  sourceHeightCm: number;
  widthDeltaCm: number;
  heightDeltaCm: number;
  mfgWidthCm: number;
  mfgHeightCm: number;
};

export type FinalManufacturingSize = {
  mfgWidthCm: number;
  mfgHeightCm: number;
  widthDeltaCm: number;
  heightDeltaCm: number;
};

/**
 * Resolve the final manufacturing size after a human override.
 *
 * The calculated size already includes every automatic deduction. An override
 * therefore replaces it outright rather than receiving those deductions a
 * second time. Delta rounding is opt-in for Phase 19 mesh, whose sizes are
 * hundredths; legacy lines keep their historical raw subtraction exactly.
 */
export function finalManufacturingSize({
  sourceWidthCm,
  sourceHeightCm,
  calculatedWidthCm,
  calculatedHeightCm,
  overrideWidthCm,
  overrideHeightCm,
  roundDeltasToHundredths = false,
}: {
  sourceWidthCm: number;
  sourceHeightCm: number;
  calculatedWidthCm: number;
  calculatedHeightCm: number;
  overrideWidthCm?: number | null;
  overrideHeightCm?: number | null;
  roundDeltasToHundredths?: boolean;
}): FinalManufacturingSize {
  const mfgWidthCm = overrideWidthCm ?? calculatedWidthCm;
  const mfgHeightCm = overrideHeightCm ?? calculatedHeightCm;
  const widthDeltaCm = mfgWidthCm - sourceWidthCm;
  const heightDeltaCm = mfgHeightCm - sourceHeightCm;
  return {
    mfgWidthCm,
    mfgHeightCm,
    widthDeltaCm: roundDeltasToHundredths ? roundCm(widthDeltaCm) : widthDeltaCm,
    heightDeltaCm: roundDeltasToHundredths ? roundCm(heightDeltaCm) : heightDeltaCm,
  };
}

/**
 * Apply an allowance to a measured opening.
 *
 * Returns null when the opening was never measured — that is a data problem
 * upstream, not an arithmetic one. When the opening IS measured, the result is
 * always returned even if the allowance swallows it, so the caller can show a
 * human the impossible number rather than silently clamping it. Use
 * `isManufacturable` to gate on that.
 */
export function applyAllowance(
  dims: SourceDims,
  allowance: Allowance,
): AppliedAllowance | null {
  const { widthCm, heightCm } = dims;
  if (widthCm == null || heightCm == null) return null;
  if (widthCm <= 0 || heightCm <= 0) return null;

  return {
    sourceWidthCm: widthCm,
    sourceHeightCm: heightCm,
    widthDeltaCm: allowance.widthDeltaCm,
    heightDeltaCm: allowance.heightDeltaCm,
    mfgWidthCm: roundCm(widthCm + allowance.widthDeltaCm),
    mfgHeightCm: roundCm(heightCm + allowance.heightDeltaCm),
  };
}

// A vendor cannot build a panel with a dimension of zero or less.
export function isManufacturable(a: AppliedAllowance): boolean {
  return a.mfgWidthCm > 0 && a.mfgHeightCm > 0;
}

/**
 * Track-only rails: only the width is procured. A measured height still gets
 * the height allowance applied; an unmeasured one is stored as 0 ("no height
 * to cut") rather than fabricated, and never blocks confirmation.
 */
export function applyTrackAllowance(
  dims: SourceDims,
  allowance: Allowance,
): AppliedAllowance | null {
  const { widthCm, heightCm } = dims;
  if (widthCm == null || widthCm <= 0) return null;
  const hasHeight = heightCm != null && heightCm > 0;

  return {
    sourceWidthCm: widthCm,
    sourceHeightCm: hasHeight ? heightCm : 0,
    widthDeltaCm: allowance.widthDeltaCm,
    heightDeltaCm: hasHeight ? allowance.heightDeltaCm : 0,
    mfgWidthCm: roundCm(widthCm + allowance.widthDeltaCm),
    mfgHeightCm: hasHeight
      ? roundCm(heightCm + allowance.heightDeltaCm)
      : 0,
  };
}
