"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { bulkUpdateLeads } from "@/lib/actions/leads-batch";
import type { LeadBulkActionInput, LeadBulkActionResult, LeadBulkOperation } from "@/lib/validation/lead-batch";
import { useLeadBulkSelection } from "@/components/leads/bulk-selection";
import { useBatchEdit } from "@/components/leads/batch-edit-context";
import { BulkResultToasts, useLeadBulkNotices, type BulkUndo } from "@/components/leads/bulk-result-toast";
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

type OpenPopover = "stage" | "date" | null;

export function BulkLeadBar({ actorId }: { actorId: string }) {
  const router = useRouter();
  const selection = useLeadBulkSelection();
  const batch = useBatchEdit();
  const feedback = useLeadBulkNotices(actorId);
  const [open, setOpen] = useState<OpenPopover>(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const stageButtonRef = useRef<HTMLButtonElement | null>(null);
  const dateButtonRef = useRef<HTMLButtonElement | null>(null);
  const previousOpenRef = useRef<OpenPopover>(null);

  const selectedCount = selection?.selectedCount ?? 0;
  const inactive = !selectedCount || Boolean(selection?.busy || selection?.gridActive);
  const shownPopover = inactive ? null : open;
  const showGridHint = selection?.gridActive;
  if (open && inactive) setOpen(null);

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
      (previous === "stage" ? stageButtonRef : dateButtonRef).current?.focus({ preventScroll: true });
      previousOpenRef.current = null;
    }
  }, [shownPopover]);

  const execute = async (operation: LeadBulkOperation) => {
    if (!selection || submittingRef.current || inactive) return;
    const targets = selection.selectedTargets;
    const input: LeadBulkActionInput = {
      kind: "apply",
      operation,
      leads: targets.map(({ id, expected_updated_at }) => ({ id, expected_updated_at })),
    };
    submittingRef.current = true;
    selection.setBusy(true);
    setSubmitting(true);
    setOpen(null);
    try {
      const result = await executeBulkAction(input);
      if (result.ok) selection.clearSelection();
      else selection.deselect(result.results.filter(row => row.status === "updated").map(row => row.id));
      feedback.record(bulkOperationLabel(operation), result, Object.fromEntries(targets.map(({ id, name, lead_ref }) => [id, { name, lead_ref }])));
      router.refresh();
    } finally {
      submittingRef.current = false;
      selection.setBusy(false);
      setSubmitting(false);
    }
  };

  const undoDisabled = (undo: BulkUndo) => Boolean(
    selection?.busy || batch?.saving || undo.input.leads.some(({ id }) => batch?.entries[id]),
  );

  const undoUpdate = async (noticeId: string, undo: BulkUndo) => {
    if (!selection || submittingRef.current || undoDisabled(undo) || Date.now() >= undo.expiresAt) return;
    submittingRef.current = true;
    selection.setBusy(true);
    setOpen(null);
    try {
      const result = await executeBulkAction(undo.input);
      feedback.settleUndo(noticeId, undo, result);
      feedback.record("Undo", { ...result, operation: "undo" }, undo.identities);
      router.refresh();
    } finally {
      submittingRef.current = false;
      selection.setBusy(false);
    }
  };

  const togglePopover = (popover: Exclude<OpenPopover, null>) => setOpen(current => current === popover ? null : popover);

  return <div data-fixed className="pointer-events-none fixed inset-x-0 bottom-6 z-40 flex justify-center px-4">
      <div
        ref={rootRef}
        className={`pointer-events-auto relative flex flex-wrap items-center justify-center gap-1 rounded-2xl p-2 text-sm shadow-2xl transition-colors ${selectedCount && !showGridHint ? "bg-slate-900 text-white" : "bg-slate-200 text-slate-500 ring-1 ring-slate-300"}`}
        role="toolbar"
        aria-label="Bulk lead actions"
      >
        <span className="px-2 font-medium sm:px-3" aria-live="polite">{showGridHint ? "Finish grid edits first" : selectedCount ? `${selectedCount} selected` : "Select leads to edit"}</span>
        {selectedCount > 0 && <button
          type="button"
          onClick={() => { selection?.clearSelection(); setOpen(null); }}
          disabled={selection?.busy}
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-800 disabled:opacity-50"
          aria-label="Clear bulk selection"
        >✕</button>}
        <span className={`mx-1 h-6 w-px ${selectedCount ? "bg-slate-700" : "bg-slate-300"}`} aria-hidden="true"/>

        <div className="sm:relative">
          <button
            ref={stageButtonRef}
            type="button"
            aria-haspopup="dialog"
            aria-expanded={shownPopover === "stage"}
            aria-controls={shownPopover === "stage" ? "lead-bulk-stage-popover" : undefined}
            onClick={() => togglePopover("stage")}
            disabled={inactive}
            className={`min-h-11 rounded-lg px-2 py-2 enabled:hover:bg-slate-800 disabled:cursor-not-allowed sm:px-3 ${shownPopover === "stage" ? "bg-slate-700" : ""}`}
          >{submitting ? "Applying…" : "Stage ▾"}</button>
          {shownPopover === "stage" && <div data-popover="stage">
            <StagePopover selectedCount={selectedCount} submitting={submitting} onApply={execute}/>
          </div>}
        </div>

        <div className="sm:relative">
          <button
            ref={dateButtonRef}
            type="button"
            aria-haspopup="dialog"
            aria-expanded={shownPopover === "date"}
            aria-controls={shownPopover === "date" ? "lead-bulk-date-popover" : undefined}
            onClick={() => togglePopover("date")}
            disabled={inactive}
            className={`min-h-11 rounded-lg px-2 py-2 enabled:hover:bg-slate-800 disabled:cursor-not-allowed sm:px-3 ${shownPopover === "date" ? "bg-slate-700" : ""}`}
          >Next date ▾</button>
          {shownPopover === "date" && <div data-popover="date">
            <DatePopover submitting={submitting} onApply={execute}/>
          </div>}
        </div>
      </div>
    <BulkResultToasts notices={feedback.notices} hidden={!!shownPopover} onDismiss={feedback.dismiss} onUndo={undoUpdate} undoDisabled={undoDisabled} onDeclined={feedback.markDeclined}/>
  </div>;
}
