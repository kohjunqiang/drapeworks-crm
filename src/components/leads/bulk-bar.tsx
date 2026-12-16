"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import type { LeadBulkActionInput, LeadBulkActionResult, LeadBulkOperation } from "@/lib/validation/lead-batch";
import { useBatchEdit } from "@/components/leads/batch-edit-context";
import { matchesOpenedLeadSelection, type LeadBulkSelectionTarget } from "@/components/leads/use-lead-selection";
import { BulkResultToasts, useLeadBulkNotices, type BulkUndo } from "@/components/leads/bulk-result-toast";
import { restoreSelectionEntryFocus } from "@/components/leads/bulk-selection";
import { StagePopover } from "@/components/leads/stage-popover";
import { DatePopover, formatSgDateShort } from "@/components/leads/date-popover";

function bulkOperationLabel(operation: LeadBulkOperation): string {
  if (operation.kind === "stage") {
    return operation.closure_reason ? `${operation.funnel_stage} (${operation.closure_reason})` : `Stage → ${operation.funnel_stage}`;
  }
  return `Next date → ${formatSgDateShort(operation.next_action_date)}`;
}

async function executeBulkAction(input: LeadBulkActionInput): Promise<LeadBulkActionResult> {
  try {
    const { bulkUpdateLeads } = await import("@/lib/actions/leads-batch");
    return await bulkUpdateLeads(input);
  } catch {
    return {
      ok: false,
      status: "failed",
      operation: input.kind === "undo" ? "undo" : input.operation.kind,
      results: [],
      updated_count: 0,
      skipped_count: 0,
      error: "The server did not confirm the result. Check the lead list before trying again.",
    };
  }
}

type PopoverKind = "stage" | "date";
type OpenPopover = { kind: PopoverKind; targets: LeadBulkSelectionTarget[] };
const RESELECT = "The selected leads changed. Reselect the current leads and open the action again.";

export function BulkLeadBar({ actorId }: { actorId: string }) {
  const batch = useBatchEdit();
  const selection = batch?.selection;
  const feedback = useLeadBulkNotices(actorId);
  const [open, setOpen] = useState<OpenPopover | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const stageButtonRef = useRef<HTMLButtonElement>(null);
  const dateButtonRef = useRef<HTMLButtonElement>(null);
  const previousOpenRef = useRef<PopoverKind | null>(null);

  const selectedCount = selection?.selectedCount ?? 0;
  const hasSelection = selectedCount > 0;
  const inactive = !selectedCount || Boolean(selection?.busy || selection?.gridActive);
  const shownPopover = inactive ? null : open?.kind;

  useEffect(() => {
    if (!hasSelection) return;
    let frame = 0;
    function reveal(target: EventTarget | null) {
      if (!(target instanceof HTMLElement) || !target.closest("[data-lead-workspace]") || rootRef.current?.contains(target)) return;
      window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        const toolbar = rootRef.current?.getBoundingClientRect();
        if (!toolbar || target !== document.activeElement) return;
        const control = target.getBoundingClientRect();
        const intersects = control.left < toolbar.right && control.right > toolbar.left && control.top < toolbar.bottom;
        if (intersects && control.bottom > toolbar.top - 8) {
          window.scrollBy({ top: control.bottom - toolbar.top + 8, behavior: "instant" });
        }
      });
    }
    const onFocus = (event: FocusEvent) => reveal(event.target);
    document.addEventListener("focusin", onFocus);
    reveal(document.activeElement);
    return () => {
      document.removeEventListener("focusin", onFocus);
      window.cancelAnimationFrame(frame);
    };
  }, [hasSelection]);

  useEffect(() => {
    if (!open || selectedCount > 0) return;
    const frame = window.requestAnimationFrame(() => {
      toast.error(RESELECT);
      setOpen(null);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, selectedCount]);

  useEffect(() => {
    if (!shownPopover) return;
    const closeOnOutside = (event: MouseEvent | TouchEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(null);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(null);
      }
    };
    document.addEventListener("mousedown", closeOnOutside);
    document.addEventListener("touchstart", closeOnOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("mousedown", closeOnOutside);
      document.removeEventListener("touchstart", closeOnOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [shownPopover]);

  useEffect(() => {
    if (shownPopover) {
      const frame = window.requestAnimationFrame(() => {
        rootRef.current?.querySelector<HTMLElement>(`[data-popover="${shownPopover}"] [data-popover-focus]`)?.focus({ preventScroll: true });
      });
      previousOpenRef.current = shownPopover;
      return () => window.cancelAnimationFrame(frame);
    }
    const previous = previousOpenRef.current;
    if (previous) {
      const trigger = (previous === "stage" ? stageButtonRef : dateButtonRef).current;
      (trigger && !trigger.disabled ? trigger : document.getElementById("lead-results-heading"))?.focus({ preventScroll: true });
      previousOpenRef.current = null;
    }
  }, [shownPopover]);

  const execute = async (operation: LeadBulkOperation) => {
    if (!selection || !open || inactive) return;
    const targets = open.targets;
    if (!matchesOpenedLeadSelection(targets, selection.selectedTargets)) {
      setOpen(null);
      toast.error(RESELECT);
      return;
    }
    if (!selection.beginWrite()) return;
    const input: LeadBulkActionInput = {
      kind: "apply",
      operation,
      leads: targets.map(({ id, expected_updated_at }) => ({ id, expected_updated_at })),
    };
    setOpen(null);
    try {
      const result = await executeBulkAction(input);
      const updated = result.results.filter(row => row.status === "updated").map(row => row.id);
      if (result.status === "applied") selection.clearSelection();
      else selection.deselect(updated);
      if (updated.length === targets.length) restoreSelectionEntryFocus();
      feedback.record(bulkOperationLabel(operation), result, Object.fromEntries(targets.map(({ id, name, lead_ref }) => [id, { name, lead_ref }])));
    } finally {
      selection.finishWrite();
    }
  };

  const undoDisabled = () => Boolean(selection?.busy || selection?.gridActive);

  const undoUpdate = async (noticeId: string, undo: BulkUndo) => {
    if (!selection || undoDisabled() || Date.now() >= undo.expiresAt || !selection.beginWrite()) return;
    setOpen(null);
    try {
      const result = await executeBulkAction(undo.input);
      feedback.settleUndo(noticeId, undo, result);
      feedback.record("Undo", { ...result, operation: "undo" }, undo.identities);
    } finally {
      selection.finishWrite();
    }
  };

  const togglePopover = (kind: PopoverKind) => {
    if (selection) setOpen(current => current?.kind === kind ? null : { kind, targets: selection.selectedTargets });
  };

  return <div data-fixed className="pointer-events-none fixed inset-x-0 bottom-[max(0.5rem,env(safe-area-inset-bottom))] z-40 flex justify-center px-2 sm:bottom-6 sm:px-3">
    {selectedCount > 0 && <div ref={rootRef}
      className="pointer-events-auto relative flex items-center justify-center gap-0.5 rounded-2xl bg-slate-900 p-1.5 text-xs text-white shadow-2xl max-[350px]:flex-wrap sm:gap-1 sm:p-2 sm:text-sm"
      role="toolbar" aria-label="Bulk lead actions">
      <span className="whitespace-nowrap px-1 font-medium sm:px-3" aria-live="polite">{selectedCount} selected</span>
      <button type="button" onClick={() => { selection?.exitCardMode(); setOpen(null); restoreSelectionEntryFocus(); }} disabled={inactive}
        className="inline-flex h-11 w-7 shrink-0 items-center justify-center rounded-lg text-slate-300 hover:bg-slate-800 disabled:opacity-50 sm:w-11"
        aria-label="Clear bulk selection">✕</button>
      <div className="sm:relative">
        <button ref={stageButtonRef} type="button" aria-haspopup="dialog" aria-expanded={shownPopover === "stage"}
          aria-controls={shownPopover === "stage" ? "lead-bulk-stage-popover" : undefined} onClick={() => togglePopover("stage")} disabled={inactive}
          className={`min-h-11 whitespace-nowrap rounded-lg px-1 py-2 enabled:hover:bg-slate-800 disabled:cursor-not-allowed sm:px-3 ${shownPopover === "stage" ? "bg-slate-700" : ""}`}>
          Stage ▾
        </button>
        {shownPopover === "stage" && <div data-popover="stage">
          <StagePopover selectedCount={open?.targets.length ?? selectedCount} submitting={Boolean(selection?.busy)} onApply={execute}/>
        </div>}
      </div>
      <div className="sm:relative">
        <button ref={dateButtonRef} type="button" aria-haspopup="dialog" aria-expanded={shownPopover === "date"}
          aria-controls={shownPopover === "date" ? "lead-bulk-date-popover" : undefined} onClick={() => togglePopover("date")} disabled={inactive}
          className={`min-h-11 whitespace-nowrap rounded-lg px-1 py-2 enabled:hover:bg-slate-800 disabled:cursor-not-allowed sm:px-3 ${shownPopover === "date" ? "bg-slate-700" : ""}`}>
          Next date ▾
        </button>
        {shownPopover === "date" && <div data-popover="date">
          <DatePopover submitting={Boolean(selection?.busy)} onApply={execute}/>
        </div>}
      </div>
      <button id="lead-grid-trigger" type="button" aria-haspopup="dialog" disabled={inactive}
        onClick={() => { setOpen(null); batch?.openGrid(); }}
        className="min-h-11 whitespace-nowrap rounded-lg bg-teal-700 px-1.5 py-2 font-medium enabled:hover:bg-teal-600 disabled:opacity-50 sm:px-3">
        Edit as grid ({selectedCount})
      </button>
    </div>}
    <BulkResultToasts notices={feedback.notices} hidden={Boolean(shownPopover)} onDismiss={feedback.dismiss} onUndo={undoUpdate} undoDisabled={undoDisabled} onDeclined={feedback.markDeclined}/>
  </div>;
}
