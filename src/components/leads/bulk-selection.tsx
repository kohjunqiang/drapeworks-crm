"use client";

import { useBatchEdit } from "@/components/leads/batch-edit-context";

export function useLeadBulkSelection() {
  return useBatchEdit()?.selection;
}
export function LeadBulkSelectCheckbox({ leadId, leadName, className = "" }: {
  leadId: string;
  leadName: string;
  className?: string;
}) {
  const selection = useLeadBulkSelection();
  if (!selection) return null;
  const disabled = selection.busy || selection.gridActive;
  return <label className={`inline-flex h-11 w-11 shrink-0 items-center justify-center min-[1100px]:w-8 ${disabled ? "cursor-not-allowed" : "cursor-pointer"} ${className}`}>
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
  return <label className="inline-flex h-10 w-8 cursor-pointer items-center justify-center">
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
  return <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 whitespace-nowrap rounded-lg px-1 text-sm font-medium text-slate-700 hover:bg-slate-100">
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
    <span>Select page</span>
  </label>;
}
