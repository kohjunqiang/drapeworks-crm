"use client";

import { useEffect } from "react";
import { useBatchEdit } from "@/components/leads/batch-edit-context";

export function useLeadBulkSelection() {
  return useBatchEdit()?.selection;
}

const cardSelectToggleId = "lead-card-select-toggle";
const selectionFocusSelector = "[data-lead-selection-focus]";
const resultsFocusSelector = "[data-card-results],[data-table-results]";
const protectedFocusSelector = 'textarea, select, input:not([type="checkbox"]), [contenteditable], [role="dialog"], [role="alertdialog"]';
const openLayerSelector = '[role="dialog"], [role="alertdialog"], [data-popover]';

function controlDisabled(element: HTMLElement) {
  return element instanceof HTMLButtonElement || element instanceof HTMLInputElement ? element.disabled : false;
}

function firstVisible(selector: string) {
  if (typeof document === "undefined") return null;
  for (const element of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
    if (element.getClientRects().length > 0 && !controlDisabled(element)) return element;
  }
  return null;
}

function resultsHeading() {
  return typeof document === "undefined" ? null : document.getElementById("lead-results-heading");
}

function focusAndReveal(element: HTMLElement) {
  element.focus({ preventScroll: true });
  if (document.activeElement !== element) return;
  const rect = element.getBoundingClientRect();
  let bottom = window.innerHeight - 8;
  for (const fixed of Array.from(document.querySelectorAll<HTMLElement>("[data-fixed]"))) {
    if (fixed.contains(element)) continue;
    const fixedRect = fixed.getBoundingClientRect();
    const overlaps = fixedRect.left < rect.right && fixedRect.right > rect.left && fixedRect.top < window.innerHeight && fixedRect.bottom > 0;
    if (overlaps) bottom = Math.min(bottom, fixedRect.top - 8);
  }
  const top = 8;
  const delta = rect.top < top ? rect.top - top : rect.bottom > bottom ? rect.bottom - bottom : 0;
  if (delta) window.scrollBy({ top: delta, behavior: "instant" });
}

function focusMovementAllowed(source: HTMLElement | null) {
  if (document.querySelector(openLayerSelector)) return false;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) return true;
  if (active.closest(protectedFocusSelector)) return false;
  if (active === source && active.getClientRects().length === 0) return true;
  return Boolean(active.closest(selectionFocusSelector) || active.closest('[role="toolbar"][aria-label="Bulk lead actions"]'));
}

export function restoreSelectionEntryFocus() {
  if (typeof window === "undefined") return;
  const source = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  window.requestAnimationFrame(() => {
    if (!focusMovementAllowed(source)) return;
    const target = firstVisible(`#${cardSelectToggleId}`) ?? firstVisible('[data-lead-selection-focus="table-page"]') ?? resultsHeading();
    if (target) focusAndReveal(target);
  });
}

function equivalentSelectionControl(source: HTMLElement, desktop: boolean) {
  const kind = source.getAttribute("data-lead-selection-focus");
  const leadId = source.getAttribute("data-lead-selection-lead-id");
  let target: HTMLElement | null = null;
  if ((kind === "row-card" || kind === "row-table") && leadId) {
    const rowKind = desktop ? "row-table" : "row-card";
    target = Array.from(document.querySelectorAll<HTMLElement>(`[data-lead-selection-focus="${rowKind}"]`))
      .find(element => element.getAttribute("data-lead-selection-lead-id") === leadId && element.getClientRects().length > 0 && !controlDisabled(element)) ?? null;
  }
  const pageKind = desktop ? "table-page" : "card-page";
  if (!target && (kind === "card-page" || kind === "table-page" || desktop)) target = firstVisible(`[data-lead-selection-focus="${pageKind}"]`);
  if (!target && desktop) target = firstVisible('[data-lead-selection-focus="table-page"]');
  if (!target && !desktop) target = firstVisible(`#${cardSelectToggleId}`) ?? firstVisible('[data-lead-selection-focus="card-page"]');
  return target ?? resultsHeading();
}

function useSelectionBreakpointFocus() {
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const desktop = window.matchMedia("(min-width: 1100px)");
    let lastControl: HTMLElement | null = null;
    const remember = (event: FocusEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      lastControl = target?.closest<HTMLElement>(selectionFocusSelector) ?? (target?.closest(resultsFocusSelector) ? target : null);
    };
    const onChange = () => {
      if (document.querySelector(openLayerSelector)) return;
      const active = document.activeElement;
      const activeElement = active instanceof HTMLElement ? active : null;
      if (activeElement?.closest(protectedFocusSelector)) return;
      const activeControl = activeElement?.closest<HTMLElement>(selectionFocusSelector) ?? null;
      const activeResultsControl = activeElement?.closest(resultsFocusSelector) && activeElement.getClientRects().length === 0 ? activeElement : null;
      const source = activeControl ?? activeResultsControl ?? (active === document.body ? lastControl : null);
      if (!source) return;
      const selectionSource = Boolean(source.closest(selectionFocusSelector));
      window.requestAnimationFrame(() => {
        if (!focusMovementAllowed(source)) return;
        const target = selectionSource ? equivalentSelectionControl(source, desktop.matches) : resultsHeading();
        if (target) focusAndReveal(target);
      });
    };
    document.addEventListener("focusin", remember);
    desktop.addEventListener("change", onChange);
    return () => {
      document.removeEventListener("focusin", remember);
      desktop.removeEventListener("change", onChange);
    };
  }, []);
}

export function LeadBulkSelectCheckbox({ leadId, leadName, className = "", layout = "table" }: {
  leadId: string;
  leadName: string;
  className?: string;
  layout?: "table" | "card";
}) {
  const selection = useLeadBulkSelection();
  if (!selection || (layout === "card" && !selection.cardMode)) return null;
  const disabled = selection.busy || selection.gridActive;
  const removingLast = layout === "card" && selection.selectedCount === 1 && selection.isSelected(leadId);
  return <label className={`inline-flex h-11 w-11 shrink-0 items-center justify-center min-[1100px]:w-8 ${disabled ? "cursor-not-allowed" : "cursor-pointer"} ${className}`}>
    <input
      type="checkbox"
      className="h-4 w-4 accent-teal-600"
      checked={selection.isSelected(leadId)}
      disabled={disabled}
      data-lead-selection-focus={`row-${layout}`}
      data-lead-selection-lead-id={leadId}
      onChange={event => {
        const click = event.nativeEvent;
        selection.toggleLead(leadId, click instanceof MouseEvent && click.shiftKey);
        if (removingLast) restoreSelectionEntryFocus();
      }}
      aria-label={`Select ${leadName} for bulk update`}
    />
  </label>;
}

export function LeadBulkSelectAllCheckbox() {
  const selection = useLeadBulkSelection();
  if (!selection) return null;
  return <label className="inline-flex h-10 w-8 cursor-pointer items-center justify-center">
    <input
      type="checkbox"
      aria-label="Select all leads on this page for bulk update"
      className="h-4 w-4 accent-teal-600"
      checked={selection.headerState === "all"}
      disabled={selection.busy || selection.gridActive}
      data-lead-selection-focus="table-page"
      ref={element => {
        if (element) element.indeterminate = selection.headerState === "some";
      }}
      onChange={selection.toggleAll}
    />
  </label>;
}

/** Mobile/card counterpart to the table header checkbox. */
export function LeadBulkSelectAllControl() {
  const selection = useLeadBulkSelection();
  if (!selection?.cardMode) return null;
  const disabled = selection.busy || selection.gridActive;
  const clearingAll = selection.headerState === "all" && selection.selectedCount > 0;
  return <label className={`inline-flex min-h-11 items-center gap-2 whitespace-nowrap rounded-lg px-1 text-sm font-medium text-slate-700 hover:bg-slate-100 ${disabled ? "cursor-not-allowed" : "cursor-pointer"}`}>
    <input
      type="checkbox"
      className="h-4 w-4 accent-teal-600"
      checked={selection.headerState === "all"}
      disabled={disabled}
      data-lead-selection-focus="card-page"
      ref={element => {
        if (element) element.indeterminate = selection.headerState === "some";
      }}
      onChange={() => {
        selection.toggleAll();
        if (clearingAll) restoreSelectionEntryFocus();
      }}
    />
    <span>Select page</span>
  </label>;
}

export function LeadBulkCardSelectToggle() {
  const selection = useLeadBulkSelection();
  if (!selection) return null;
  const disabled = selection.busy || selection.gridActive;
  const active = selection.cardMode;
  return <button
    type="button"
    id={cardSelectToggleId}
    data-lead-selection-focus="toggle"
    aria-label={active ? "Cancel lead selection" : "Select leads on this page"}
    aria-pressed={active}
    disabled={disabled}
    onClick={() => active ? selection.exitCardMode() : selection.enterCardMode()}
    className={`inline-flex min-h-11 items-center justify-center whitespace-nowrap rounded-lg border px-3 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-teal-600 disabled:cursor-not-allowed disabled:opacity-50 ${active ? "border-teal-600 bg-teal-50 text-teal-800" : "border-slate-300 bg-white text-slate-700 hover:border-slate-400 hover:bg-slate-100"}`}
  >
    {active ? "Cancel" : "Select"}
  </button>;
}

export function LeadBulkCardSelectionControls() {
  const selection = useLeadBulkSelection();
  const cardMode = selection?.cardMode ?? false;
  const busy = selection?.busy ?? false;
  const gridActive = selection?.gridActive ?? false;
  const exitCardMode = selection?.exitCardMode;

  useSelectionBreakpointFocus();

  useEffect(() => {
    if (!cardMode || !exitCardMode) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || busy || gridActive) return;
      if (typeof window.matchMedia === "function" && window.matchMedia("(min-width: 1100px)").matches) return;
      if (document.querySelector(openLayerSelector)) return;
      if (event.target instanceof Element && event.target.closest(protectedFocusSelector)) return;
      event.preventDefault();
      exitCardMode();
      restoreSelectionEntryFocus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [busy, cardMode, exitCardMode, gridActive]);

  if (!selection) return null;
  return <div className="flex min-w-0 flex-wrap items-center gap-1.5">
    <LeadBulkCardSelectToggle/>
    <LeadBulkSelectAllControl/>
  </div>;
}
