import type { CalculatorRoom, CalculatorValues, CalculatorWindow } from "@/lib/validation/pricing-calculator";
import type { MeshCatalogueOption } from "./order-quote";
import { clearWorksheetRoom, newQuickQuoteWindow, type QuickQuoteOption, type QuoteIssue } from "./quick-quote";

export type WorksheetTab = "curtains" | "mesh";
export const WORKSHEET_TABS: WorksheetTab[] = ["curtains", "mesh"];

export function windowKind(window: Pick<CalculatorWindow, "covering">): WorksheetTab {
  return window.covering === "mesh" ? "mesh" : "curtains";
}

export function defaultCovering(room: Pick<CalculatorRoom, "id" | "label" | "preset">, tab: WorksheetTab): CalculatorWindow["covering"] {
  if (tab === "mesh") return "mesh";
  return (room.preset ? ["preset-5", "preset-6"].includes(room.id) : room.label.includes("Toilet")) ? "blind" : "both";
}

export function placeholderWindowId(room: Pick<CalculatorRoom, "id">, tab: WorksheetTab): string {
  return `${room.id}-${tab === "mesh" ? "mesh" : "curtain"}`;
}

export function tabRows(
  room: CalculatorRoom,
  tab: WorksheetTab,
  options: readonly QuickQuoteOption[],
  colours: readonly MeshCatalogueOption[] = [],
): CalculatorWindow[] {
  const rows = room.windows.filter((window) => windowKind(window) === tab);
  if (rows.length) return rows;
  return [{
    ...newQuickQuoteWindow(placeholderWindowId(room, tab), options, defaultCovering(room, tab), tab === "mesh" ? colours : []),
    active: false,
  }];
}

export function isTabPlaceholder(room: CalculatorRoom, window: CalculatorWindow, tab: WorksheetTab): boolean {
  return window.id === placeholderWindowId(room, tab) && !room.windows.some((existing) => existing.id === window.id);
}

export function upsertWindow(room: CalculatorRoom, window: CalculatorWindow): CalculatorRoom {
  const next = { ...window, active: true };
  return {
    ...room,
    windows: room.windows.some((existing) => existing.id === window.id)
      ? room.windows.map((existing) => existing.id === window.id ? next : existing)
      : [...room.windows, next],
  };
}

export function removeTabWindow(room: CalculatorRoom, windowId: string, options: readonly QuickQuoteOption[]): CalculatorRoom | null {
  const windows = room.windows.filter((window) => window.id !== windowId);
  if (windows.length) return { ...room, windows };
  return room.preset ? clearWorksheetRoom(room, options) : null;
}

export function tabCounts(values: CalculatorValues, issues: readonly QuoteIssue[]): Record<WorksheetTab, { count: number; needsInput: boolean }> {
  const counts: Record<WorksheetTab, { count: number; needsInput: boolean }> = {
    curtains: { count: 0, needsInput: false },
    mesh: { count: 0, needsInput: false },
  };
  const included = new Map<string, WorksheetTab>();
  for (const room of values.rooms) {
    for (const window of room.windows) {
      if (window.active === false) continue;
      const kind = windowKind(window);
      included.set(window.id, kind);
      counts[kind].count += 1;
    }
  }
  for (const issue of issues) {
    if (issue.severity === "warning" || !issue.windowId) continue;
    const kind = included.get(issue.windowId);
    if (kind) counts[kind].needsInput = true;
  }
  return counts;
}

export function defaultWorksheetTab(values: CalculatorValues): WorksheetTab {
  let curtains = 0;
  let mesh = 0;
  for (const room of values.rooms) {
    for (const window of room.windows) {
      if (window.active === false) continue;
      if (windowKind(window) === "mesh") mesh += 1;
      else curtains += 1;
    }
  }
  return curtains === 0 && mesh > 0 ? "mesh" : "curtains";
}
