import type { MeshCategoryDrawRules } from "@/lib/orders/mesh-draw-rules";
import { meshPanelLabel } from "@/lib/orders/window-label";
import {
  isDoubleDraw,
  resolveMeshSystem,
  type MeshSystemBand,
} from "@/lib/orders/mesh-system";
import type { MeshDraw } from "@/lib/validation/mesh";

export type VendorDecidesLine = {
  lineId: string;
  kind: string;
  roomLabel: string;
  position: number;
  /** The consultant's window name; unnamed panels keep "Panel N". */
  windowName?: string | null;
  meshCategoryId?: string | null;
  meshDraw?: MeshDraw | null;
};

/**
 * Amber ordering notes for frozen mesh lines whose track system only the vendor
 * can choose. The width is the frozen MANUFACTURING width because that is what
 * will be ordered and cut, not the wider measured opening.
 */
export function meshVendorDecidesOrderNotes(
  lines: VendorDecidesLine[],
  frozenWidthCmByLine: ReadonlyMap<string, number>,
  bands: MeshSystemBand[],
  rules: Record<string, MeshCategoryDrawRules>,
): string[] {
  return lines.flatMap((line) => {
    if (line.kind !== "mesh_panel") return [];
    const widthCm = frozenWidthCmByLine.get(line.lineId);
    const category = line.meshCategoryId ? rules[line.meshCategoryId] : undefined;
    if (
      widthCm == null ||
      !category ||
      resolveMeshSystem(
        { widthCm, draw: line.meshDraw ?? undefined },
        bands,
        category.overLimitAction,
      ).status !== "vendor-decides"
    ) {
      return [];
    }
    return [
      `When ordering: ${line.roomLabel} ${meshPanelLabel(line.position, line.windowName)}, ${category.name} ${(widthCm / 100).toFixed(2)} m ${isDoubleDraw(line.meshDraw ?? undefined) ? "double" : "single"} — track system to be decided by vendor.`,
    ];
  });
}
