import { describe, expect, it } from "vitest";

import { calculatorDefaults, newCalculatorWindow, type CalculatorRoom, type CalculatorValues } from "@/lib/validation/pricing-calculator";
import type { QuoteIssue } from "./quick-quote";
import {
  defaultWorksheetTab,
  isTabPlaceholder,
  placeholderWindowId,
  removeTabWindow,
  tabCounts,
  tabRows,
  upsertWindow,
  windowKind,
} from "./worksheet-tabs";

const options = [
  { id: "day", name: "Essential", category: "Day" as const, productLine: "curtain" as const, costRmbCents: 2500, saleSgdCents: 6000 },
];
const colours = [
  { id: "white", name: "White", selectable: true },
  { id: "black", name: "Black", selectable: true },
];

function room(patch: Partial<CalculatorRoom> = {}): CalculatorRoom {
  return { id: "living", label: "Living Room", windows: [], ...patch };
}

describe("worksheet tab rows", () => {
  it("classifies mesh separately from every curtain and blind covering", () => {
    expect(windowKind(newCalculatorWindow("mesh", "mesh"))).toBe("mesh");
    for (const covering of ["day", "night", "both", "blind"] as const) expect(windowKind(newCalculatorWindow(covering, covering))).toBe("curtains");
  });

  it("uses deterministic stable placeholder ids per room and kind", () => {
    const living = room();
    expect(tabRows(living, "mesh", options, colours)[0].id).toBe("living-mesh");
    expect(tabRows(living, "mesh", options, colours)[0].id).toBe(tabRows(living, "mesh", options, colours)[0].id);
    expect(tabRows(living, "curtains", options, colours)[0].id).toBe("living-curtain");
    expect(placeholderWindowId(room({ id: "other" }), "mesh")).toBe("other-mesh");
  });

  it("gives mesh placeholders mesh defaults and toilet curtains placeholders the blind default", () => {
    expect(tabRows(room(), "mesh", options, colours)[0]).toMatchObject({ covering: "mesh", meshColourId: "black", meshDraw: "Single Left", active: false });
    expect(tabRows(room({ id: "custom", label: "Guest Toilet" }), "curtains", options, colours)[0].covering).toBe("blind");
    expect(tabRows(room({ id: "preset-5", label: "Master Toilet", preset: true }), "curtains", options, colours)[0].covering).toBe("blind");
  });

  it("returns real rows of the kind, including inactive rows, instead of a placeholder", () => {
    const inactive = { ...newCalculatorWindow("existing"), active: false };
    expect(tabRows(room({ windows: [inactive] }), "curtains", options, colours)).toEqual([inactive]);
  });

  it("keeps a placeholder outside form values until an edit appends it active", () => {
    const living = room();
    const placeholder = tabRows(living, "mesh", options, colours)[0];
    expect(isTabPlaceholder(living, placeholder, "mesh")).toBe(true);
    expect(living.windows).toEqual([]);

    const edited = upsertWindow(living, { ...placeholder, width: "200" });
    expect(living.windows).toEqual([]);
    expect(edited.windows).toEqual([{ ...placeholder, width: "200", active: true }]);
    expect(isTabPlaceholder(edited, edited.windows[0], "mesh")).toBe(false);
  });

  it("upserts an existing edited row in place and activates it", () => {
    const existing = { ...newCalculatorWindow("existing"), active: false, width: "" };
    const living = room({ windows: [existing] });
    const edited = upsertWindow(living, { ...existing, width: "340" });
    expect(edited.windows).toHaveLength(1);
    expect(edited.windows[0]).toMatchObject({ id: "existing", width: "340", active: true });
  });
});

describe("removeTabWindow", () => {
  it("resets a preset room when removing its last real window", () => {
    const mesh = { ...newCalculatorWindow("mesh", "mesh"), active: true };
    const result = removeTabWindow(room({ id: "preset-0", preset: true, windows: [mesh] }), "mesh", options);
    expect(result).not.toBeNull();
    expect(result!.windows).toHaveLength(1);
    expect(result!.windows[0]).toMatchObject({ id: "preset-0-window", active: false, covering: "both", width: "" });
  });

  it("removes a custom room when removing its last real window", () => {
    const mesh = { ...newCalculatorWindow("mesh", "mesh"), active: true };
    expect(removeTabWindow(room({ windows: [mesh] }), "mesh", options)).toBeNull();
  });

  it.each(["preset", "custom"] as const)("removes only the target row when a %s room has another real window", (kind) => {
    const curtain = { ...newCalculatorWindow("curtain"), active: true };
    const mesh = { ...newCalculatorWindow("mesh", "mesh"), active: true };
    const living = room({ preset: kind === "preset" ? true : undefined, windows: [curtain, mesh] });
    const result = removeTabWindow(living, "mesh", options);
    expect(result).not.toBeNull();
    expect(result!.windows).toEqual([curtain]);
    expect(tabRows(result!, "mesh", options, colours)[0]).toMatchObject({ id: "living-mesh", active: false });
  });
});

describe("worksheet tab counts and initial tab", () => {
  function values(): CalculatorValues {
    return {
      ...calculatorDefaults,
      rooms: [room({ windows: [
        { ...newCalculatorWindow("inactive"), active: false },
        { ...newCalculatorWindow("legacy") },
        { ...newCalculatorWindow("curtain"), active: true },
        { ...newCalculatorWindow("mesh", "mesh"), active: true },
      ] })],
    };
  }

  it("counts included windows by kind and ignores inactive windows", () => {
    expect(tabCounts(values(), [])).toEqual({
      curtains: { count: 2, needsInput: false },
      mesh: { count: 1, needsInput: false },
    });
  });

  it("marks a tab for pending or error issues on included windows of that kind, but not warnings or inactive rows", () => {
    const issues: QuoteIssue[] = [
      { severity: "error", kind: "invalid_measurement", windowId: "inactive", message: "inactive" },
      { severity: "pending", kind: "missing_width", windowId: "inactive", message: "inactive pending" },
      { severity: "warning", kind: "mesh_draw_rule", windowId: "mesh", message: "warning" },
    ];
    expect(tabCounts(values(), issues)).toMatchObject({
      curtains: { needsInput: false },
      mesh: { needsInput: false },
    });
    expect(tabCounts(values(), [...issues, { severity: "pending", kind: "missing_selection", windowId: "mesh", message: "pending" }]).mesh.needsInput).toBe(true);
    expect(tabCounts(values(), [...issues, { severity: "error", kind: "invalid_measurement", windowId: "mesh", message: "error" }]).mesh.needsInput).toBe(true);
    expect(tabCounts(values(), [...issues, { severity: "error", kind: "invalid_measurement", windowId: "curtain", message: "error" }]).curtains.needsInput).toBe(true);
  });

  it("opens mesh only when no included curtain or blind exists and mesh does", () => {
    expect(defaultWorksheetTab(values())).toBe("curtains");
    const meshOnly: CalculatorValues = {
      ...calculatorDefaults,
      rooms: [room({ windows: [
        { ...newCalculatorWindow("inactive"), active: false },
        { ...newCalculatorWindow("mesh", "mesh"), active: true },
      ] })],
    };
    expect(defaultWorksheetTab(meshOnly)).toBe("mesh");
  });
});
