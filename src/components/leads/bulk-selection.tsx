"use client";

import { createContext, useContext, useState, type ReactNode } from "react";

import { useLeadSelection, type LeadBulkSelectionTarget, type LeadBulkSelectionValue } from "@/components/leads/use-lead-selection";
import { useBatchEdit } from "@/components/leads/batch-edit-context";

type BulkSelectionContext = LeadBulkSelectionValue & {
  busy: boolean;
  setBusy: (busy: boolean) => void;
  gridActive: boolean;
};

const LeadBulkSelectionContext = createContext<BulkSelectionContext | null>(null);

export function LeadBulkSelectionProvider({ children, targets, scopeKey }: {
  children: ReactNode;
  targets: readonly LeadBulkSelectionTarget[];
  scopeKey: string;
}) {
  const selection = useLeadSelection(targets, scopeKey);
  const batch = useBatchEdit();
  const [busy, setBusy] = useState(false);
  const gridActive = Boolean(batch?.selectedCount || batch?.saving);
  return <LeadBulkSelectionContext.Provider value={{ ...selection, gridActive, busy, setBusy }}>{children}</LeadBulkSelectionContext.Provider>;
}

export function useLeadBulkSelection() {
  return useContext(LeadBulkSelectionContext);
}

export function LeadBulkSelectCheckbox({ leadId, leadName, className = "" }: {
  leadId: string;
  leadName: string;
  className?: string;
}) {
  const selection = useLeadBulkSelection();
  if (!selection) return null;
  const disabled = selection.busy || selection.gridActive;
  return <label className={`inline-flex h-11 w-11 shrink-0 items-center justify-center ${disabled ? "cursor-not-allowed" : "cursor-pointer"} ${className}`}>
    <input
      type="checkbox"
      className="h-4 w-4 accent-teal-600"
      checked={selection.isSelected(leadId)}
      disabled={disabled}
      onChange={event => {
        const click = event.nativeEvent;
        selection.toggleLead(leadId, click instanceof MouseEvent && click.shiftKey);
      }}
      aria-label={`Select ${leadName} for bulk update`}
    />
  </label>;
}

export function LeadBulkSelectAllCheckbox() {
  const selection = useLeadBulkSelection();
  if (!selection) return null;
  return <label className="inline-flex h-11 w-11 cursor-pointer items-center justify-center">
    <input
      type="checkbox"
      aria-label="Select all leads on this page for bulk update"
      className="h-4 w-4 accent-teal-600"
      checked={selection.headerState === "all"}
      disabled={selection.busy || selection.gridActive}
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
  if (!selection) return null;
  return <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-lg px-2 text-sm font-medium text-slate-700 hover:bg-slate-100">
    <input
      type="checkbox"
      className="h-4 w-4 accent-teal-600"
      checked={selection.headerState === "all"}
      disabled={selection.busy || selection.gridActive}
      ref={element => {
        if (element) element.indeterminate = selection.headerState === "some";
      }}
      onChange={selection.toggleAll}
    />
    <span>Select all on this page</span>
  </label>;
}

/** Accurate page-only selection banner; there is deliberately no cross-page pseudo-selection. */
export function LeadBulkPageBanner() {
  const selection = useLeadBulkSelection();
  if (!selection?.allPageSelected || !selection.selectedCount) return null;
  return <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-teal-200 bg-teal-50 px-3 py-2 text-sm text-teal-900">
    <span>All <b>{selection.selectedCount}</b> leads on this page are selected.</span>
    <button type="button" onClick={selection.clearSelection} disabled={selection.busy} className="min-h-11 rounded px-1 font-semibold underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600 disabled:opacity-50">Clear selection</button>
  </div>;
}
