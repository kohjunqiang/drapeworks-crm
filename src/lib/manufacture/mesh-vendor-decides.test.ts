import { describe, expect, it } from "vitest";

import {
  meshVendorDecidesOrderNotes,
  type VendorDecidesLine,
} from "./mesh-vendor-decides";
import type { MeshCategoryDrawRules } from "@/lib/orders/mesh-draw-rules";
import type { MeshSystemBand } from "@/lib/orders/mesh-system";

const BANDS: MeshSystemBand[] = [
  { maxWidthCm: 380, singleSystem: "System 80", doubleSystem: "System 68" },
  { maxWidthCm: 760, singleSystem: null, doubleSystem: "System 80" },
];

const RULES: Record<string, MeshCategoryDrawRules> = {
  max: {
    name: "MaxGuard",
    doubleDrawDynamicEnabled: true,
    doubleDrawMinSurchargeBps: 1000,
    doubleDrawMarginStepBps: 100,
    singleDrawMaxCm: 300,
    doubleDrawMaxCm: 600,
    overLimitAction: "warn",
    allowsSlidingDoor: true,
    allowsLShape: true,
  },
};

const line = (over: Partial<VendorDecidesLine> = {}): VendorDecidesLine => ({
  lineId: "panel-1",
  kind: "mesh_panel",
  roomLabel: "Balcony",
  position: 1,
  meshCategoryId: "max",
  meshDraw: "Double",
  ...over,
});

describe("meshVendorDecidesOrderNotes", () => {
  it("uses the frozen manufacturing width in the vendor ordering note", () => {
    expect(
      meshVendorDecidesOrderNotes(
        [line()],
        new Map([["panel-1", 800]]),
        BANDS,
        RULES,
      ),
    ).toEqual([
      "When ordering: Balcony Panel 2, MaxGuard 8.00 m double — track system to be decided by vendor.",
    ]);
  });

  it("names the panel by its window name when the consultant gave one", () => {
    expect(
      meshVendorDecidesOrderNotes(
        [line({ windowName: "Window 2 (bigger window)" })],
        new Map([["panel-1", 800]]),
        BANDS,
        RULES,
      ),
    ).toEqual([
      "When ordering: Balcony Window 2 (bigger window), MaxGuard 8.00 m double — track system to be decided by vendor.",
    ]);
  });

  it("does not vendor-flag a panel whose smaller frozen manufacturing width resolves normally", () => {
    expect(
      meshVendorDecidesOrderNotes(
        [line()],
        new Map([["panel-1", 700]]),
        BANDS,
        RULES,
      ),
    ).toEqual([]);
  });

  it("does not vendor-flag uncategorised or block-action categories beyond the bands", () => {
    expect(
      meshVendorDecidesOrderNotes(
        [line({ meshCategoryId: null })],
        new Map([["panel-1", 800]]),
        BANDS,
        RULES,
      ),
    ).toEqual([]);
    expect(
      meshVendorDecidesOrderNotes(
        [line({ meshCategoryId: "max" })],
        new Map([["panel-1", 800]]),
        BANDS,
        { max: { ...RULES.max, overLimitAction: "block" } },
      ),
    ).toEqual([]);
  });
});
