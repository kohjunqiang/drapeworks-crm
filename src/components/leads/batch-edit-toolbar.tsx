"use client";

import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { BatchConflictPanel, BatchExpandedFields, BatchField, BatchLeadError } from "@/components/leads/batch-edit-fields";
import { useBatchEdit } from "@/components/leads/batch-edit-context";

const secondary = "inline-flex min-h-11 items-center justify-center rounded-lg border border-slate-300 bg-white px-3 text-sm font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50";

export function LeadBatchToolbar({ consultants }: { consultants: { id: string; full_name: string | null }[] }) {
  const ctx = useBatchEdit();
  if (!ctx) return null;
  const { grid, changedCount, saving, storedCount, selection } = ctx;

  return <>
    {!grid && storedCount > 0 && <section aria-label="Stored lead draft" className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-teal-200 bg-teal-50 p-2 text-sm">
      <span className="mr-auto px-1">{storedCount} stored lead {storedCount === 1 ? "draft" : "drafts"}</span>
      <button type="button" onClick={ctx.recoverGrid} disabled={selection.busy} className={secondary}>Recover drafts</button>
      <button type="button" onClick={ctx.discardStored} disabled={selection.busy} className={secondary}>Discard drafts</button>
    </section>}
    <Dialog open={!!grid} onOpenChange={open => { if (!open) ctx.cancelAll(); }}>
      {grid && <DialogContent showCloseButton={false}
        finalFocus={() => document.querySelector<HTMLElement>("#lead-grid-trigger:not(:disabled)") ?? document.getElementById("lead-results-heading")}
        className="sm:max-w-3xl max-[760px]:inset-x-0 max-[760px]:top-auto max-[760px]:bottom-0 max-[760px]:w-full max-[760px]:max-w-none max-[760px]:max-h-[86dvh] max-[760px]:translate-x-0 max-[760px]:translate-y-0 max-[760px]:rounded-b-none">
        <DialogTitle>Edit as grid</DialogTitle>
        <DialogDescription>{grid.targets.length} selected {grid.targets.length === 1 ? "lead" : "leads"} · separate drafts</DialogDescription>
        <form className="grid gap-3" onSubmit={event => { event.preventDefault(); ctx.saveAll(); }}>
          {grid.loading && <p role="status" className="text-sm text-slate-600">Loading selected leads…</p>}
          {grid.message && <p role="alert" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">{grid.message}</p>}
          {grid.storageFailed && <p role="alert" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
            Your browser could not store this draft. Save the grid changes now or leave the grid open and retry when browser storage is available.
          </p>}
          {ctx.saveErrors.filter(error => !grid.entries[error.leadId]).map((error, index) => <p key={index} role="alert" className="text-sm text-red-700">{error.message}</p>)}
          {grid.targets.map(target => {
            const entry = grid.entries[target.id];
            if (!entry) return null;
            return <fieldset key={target.id} className="grid gap-3 rounded-lg border border-slate-200 p-3">
              <legend className="px-1 font-semibold">{entry.snapshot.name}{target.lead_ref ? ` · ${target.lead_ref}` : ""}</legend>
              <BatchConflictPanel leadId={target.id}/>
              <BatchLeadError leadId={target.id}/>
              <div className="grid gap-3 sm:grid-cols-2">
                <BatchField leadId={target.id} field="funnel_stage"/>
                <BatchField leadId={target.id} field="next_action_date"/>
                <BatchField leadId={target.id} field="closure_reason"/>
                <BatchField leadId={target.id} field="action_detail"/>
              </div>
              <button type="button" disabled={saving} onClick={() => ctx.setExpanded(target.id, !entry.expanded)}
                aria-expanded={entry.expanded} aria-controls={`grid-more-${target.id}`} className={`${secondary} justify-self-start`}>
                {entry.expanded ? "Fewer fields" : "More fields"}
              </button>
              <div id={`grid-more-${target.id}`} hidden={!entry.expanded}>
                {entry.expanded && <BatchExpandedFields leadId={target.id} consultants={consultants}/>}
              </div>
            </fieldset>;
          })}
          <div className="sticky bottom-0 -mx-4 -mb-4 flex flex-wrap justify-end gap-2 border-t border-slate-200 bg-white p-3">
            {changedCount > 0 && <button type="button" onClick={() => ctx.cancelAll(true)} disabled={saving} className={secondary}>Keep draft and close</button>}
            <button type="button" onClick={() => ctx.cancelAll()} disabled={saving} className={secondary}>Cancel</button>
            <button type="submit" disabled={saving || grid.loading || !changedCount}
              className="min-h-11 rounded-lg bg-teal-700 px-4 text-sm font-semibold text-white hover:bg-teal-800 disabled:opacity-50">
              {saving ? "Saving…" : "Save grid changes"}
            </button>
          </div>
        </form>
      </DialogContent>}
    </Dialog>
  </>;
}
