import {
  meshOpeningTypeOf,
} from "./mesh-draw-rules";
import { meshPanelIssues } from "./mesh-system";
import { meshPanelLabel } from "./window-label";
import {
  meshDoubleDrawSurcharge,
  panelSaleArea,
  type MeshPanel,
  type MeshPriceBook,
} from "@/lib/pricing/mesh-calculator";

export type MeshAreaBreakdownPanel = {
  room_id: string;
  position: number;
  /** Consultant-written window name; unnamed panels keep "Panel N". */
  label?: string | null;
  category_id: string | null;
  colour_id: string | null;
  width_cm: number | null;
  height_cm: number | null;
  draw: MeshPanel["draw"];
  split_left_cm: number | null;
  split_right_cm: number | null;
  opening_type: string;
  is_l_shape: boolean;
  draw_rules_exempt: boolean;
};

export type MeshAreaBreakdownItem = {
  label: string;
  dimensions: string;
  measuredSqm: number;
  billableSqm: number;
  surchargePct: number | null;
  surchargeCents: number;
  notices: string[];
  vendorCostNote: boolean;
};

/**
 * The sale-area rows shown on the mesh order page and quote card. Keeping the
 * derivation pure makes the badge amount and vendor-cost note testable without
 * rendering the whole order page.
 */
export function buildMeshAreaBreakdown(
  meshPanels: MeshAreaBreakdownPanel[],
  meshBook: MeshPriceBook,
  roomLabels: Map<string, string>,
): MeshAreaBreakdownItem[] {
  return meshPanels.flatMap((panel) => {
    const calculatorPanel = {
      categoryId: panel.category_id,
      colourId: panel.colour_id,
      widthCm: panel.width_cm,
      heightCm: panel.height_cm,
      draw: panel.draw ?? null,
    };
    const area = panelSaleArea(calculatorPanel);
    if (!area || panel.width_cm == null || panel.height_cm == null) {
      return [];
    }
    const surcharge = meshDoubleDrawSurcharge(calculatorPanel, meshBook);
    const issues = meshPanelIssues(
      [{
        panels: [{
          ...calculatorPanel,
          draw: panel.draw ?? undefined,
          splitLeftCm: panel.split_left_cm,
          splitRightCm: panel.split_right_cm,
          openingType: meshOpeningTypeOf(panel.opening_type),
          isLShape: panel.is_l_shape,
          exempt: panel.draw_rules_exempt,
        }],
      }],
      meshBook.bands,
      meshBook.rules,
    ).filter((issue) => issue.level !== "block");
    return [{
      label: `${roomLabels.get(panel.room_id) ?? "Room"} · ${meshPanelLabel(panel.position, panel.label)}`,
      dimensions: `${panel.width_cm} × ${panel.height_cm} cm`,
      measuredSqm: area.actualCm2 / 10_000,
      // Customer area: measured, rounded up per panel to 0.1 m². The vendor
      // minimum stays on the cost side and is not shown here.
      billableSqm: area.billedCm2 / 10_000,
      surchargePct:
        surcharge.surchargeCents > 0 ? surcharge.effectiveBps / 100 : null,
      surchargeCents: surcharge.surchargeCents,
      notices: issues.map((issue) => issue.message),
      vendorCostNote: issues.some(
        (issue) => issue.code === "system-vendor-decides",
      ),
    }];
  });
}
