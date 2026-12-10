import {
  meshConstrainingLeaf,
  type MeshLeafCandidate,
} from "@/lib/orders/mesh-draw-rules";

export type DoubleDrawSplit = { leftCm: number; rightCm: number };

/**
 * Carry a measured left/right allocation onto a different total width.
 * The rounded sides always add back to the manufacturing width, so the PO
 * cannot contradict the total width printed beside the split.
 */
export function scaleDoubleDrawSplit(
  manufacturingWidthCm: number,
  measuredLeftCm: number | null | undefined,
  measuredRightCm: number | null | undefined,
): DoubleDrawSplit | null {
  if (
    measuredLeftCm == null ||
    measuredRightCm == null ||
    measuredLeftCm <= 0 ||
    measuredRightCm <= 0 ||
    manufacturingWidthCm <= 0
  ) {
    return null;
  }

  const measuredTotal = measuredLeftCm + measuredRightCm;
  const leftCm = Math.round(
    (manufacturingWidthCm * measuredLeftCm) / measuredTotal,
  );
  return { leftCm, rightCm: Math.round((manufacturingWidthCm - leftCm) * 100) / 100 };
}

/**
 * Carry the save-time constraining mesh leaf onto a manufacturing width.
 *
 * The leaf is chosen on the MEASURED opening first — including the complement
 * of a mismatched split, exactly as order capture checks it — and then scaled.
 * Choosing it after scaling would let a mismatched split change which leaf is
 * the constraint, and deriving it from the frozen PO split is impossible for
 * mesh because mesh panels have no PO split allocation.
 */
export function mfgConstrainingLeaf(
  measuredWidthCm: number | null | undefined,
  manufacturingWidthCm: number | null | undefined,
  meshSplitLeftCm: number | null | undefined,
  meshSplitRightCm: number | null | undefined,
): MeshLeafCandidate | null {
  if (
    measuredWidthCm == null ||
    manufacturingWidthCm == null ||
    measuredWidthCm <= 0 ||
    manufacturingWidthCm <= 0
  ) {
    return null;
  }
  const measuredLeaf = meshConstrainingLeaf(
    measuredWidthCm,
    meshSplitLeftCm,
    meshSplitRightCm,
  );
  if (!measuredLeaf) return null;
  return {
    side: measuredLeaf.side,
    widthCm:
      (measuredLeaf.widthCm * manufacturingWidthCm) / measuredWidthCm,
  };
}
