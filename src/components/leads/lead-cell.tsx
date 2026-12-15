"use client";

import Link from "next/link";
import { Popover } from "@base-ui/react/popover";
import { ChevronDown } from "lucide-react";
import { useRef, useState } from "react";
import { useLeadBulkSelection } from "@/components/leads/bulk-selection";
import { useLeadRowFeedback, type LeadRowState } from "@/components/leads/lead-row-feedback";
import { FunnelStagePill } from "@/components/leads/funnel-stage-pill";
import { formatSgDateShort, strictlyNextMonday } from "@/components/leads/date-popover";
import { DeclineQuoteDialog } from "@/components/orders/decline-quote-dialog";
import { addDays, todayInSingapore, type SgDate } from "@/lib/leads/sg-date";
import { CLOSURE_REASONS, FUNNEL_STAGES, LEAD_OUTCOMES } from "@/lib/leads/funnel-types";
import { ACTIVE_QUEUE_EXCLUDED_STAGES } from "@/lib/leads/workspace-filters";
import type { LeadCellOperation, LeadCellSaveResult } from "@/lib/validation/lead-cell";

type LeadCellFailure = Extract<LeadCellSaveResult, { ok: false }>;
type ClosureStage = "Lost" | "Not Qualified";
type OwnerOption = { id: string; full_name: string | null };
type Column =
  | { kind: "stage" }
  | { kind: "outcome" }
  | { kind: "next_action_date"; today?: SgDate }
  | { kind: "owner"; name: string; options: OwnerOption[] };

export type LeadCellRecord = LeadRowState & { id: string; name: string; version?: string; remark: string | null };

const FIELD_NAMES = { stage: "stage", outcome: "outcome", owner: "owner", next_action_date: "next action date" } as const;
const optionClass = "flex min-h-10 w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 text-left text-sm hover:bg-teal-50 aria-pressed:bg-teal-50 aria-pressed:text-teal-800 focus-visible:outline-2 focus-visible:outline-teal-600 disabled:opacity-50 max-[760px]:min-h-11";
const buttonClass = "inline-flex min-h-10 items-center justify-center rounded-lg border border-slate-300 bg-white px-3 text-sm font-medium hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-teal-600 disabled:opacity-50";
const confirmClass = "inline-flex min-h-10 items-center justify-center rounded-lg bg-teal-700 px-3 text-sm font-medium text-white hover:bg-teal-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-600 disabled:opacity-50";
const controlClass = "min-h-11 w-full rounded-lg border border-slate-300 bg-white px-2 py-1 text-sm focus-visible:outline-2 focus-visible:outline-teal-600 max-[760px]:text-base";
const STALE_MESSAGE = "This lead has changed. Reload it before applying your correction.";

function afterCorrection(lead: LeadCellRecord, operation: LeadCellOperation): LeadRowState {
  const next: LeadRowState = {
    funnel_stage: lead.funnel_stage, last_outcome: lead.last_outcome,
    next_action_date: lead.next_action_date, owner_id: lead.owner_id,
  };
  switch (operation.kind) {
    case "stage":
      return { ...next, funnel_stage: operation.funnel_stage, next_action_date: operation.funnel_stage === "Lost" || operation.funnel_stage === "Not Qualified" ? null : next.next_action_date };
    case "outcome": return { ...next, last_outcome: operation.last_outcome };
    case "owner": return { ...next, owner_id: operation.owner_id };
    case "next_action_date": return { ...next, next_action_date: operation.next_action_date };
  }
}

export function LeadCellRecovery({ failure, onReload, onDecline, busy }: {
  failure: LeadCellFailure;
  onReload: () => void;
  onDecline: () => void;
  busy: boolean;
}) {
  const job = failure.job;
  return <div className="rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-sm text-amber-950">
    <p role="alert">{failure.error}</p>
    {job && <div className="mt-1 flex flex-wrap items-center gap-2">
      <Link href={`/orders/${job.id}`} className="inline-flex min-h-10 items-center font-medium underline">Open {job.display_id}</Link>
      {job.kind === "quote" && job.can_decline && <button type="button" className={buttonClass} onClick={onDecline} disabled={busy}>Decline quote</button>}
    </div>}
    {(failure.code === "conflict" || failure.code === "save") && <button type="button" className={`mt-1 ${buttonClass}`} onClick={onReload} disabled={busy}>Reload lead</button>}
  </div>;
}

export function LeadCell({ lead, column }: { lead: LeadCellRecord; column: Column }) {
  const selection = useLeadBulkSelection();
  const feedback = useLeadRowFeedback();
  const [open, setOpen] = useState(false);
  const [failure, setFailure] = useState<LeadCellFailure | null>(null);
  const [version, setVersion] = useState(lead.version);
  const [reloadRequested, setReloadRequested] = useState(false);
  const [closing, setClosing] = useState<ClosureStage | null>(null);
  const [reason, setReason] = useState("");
  const [remark, setRemark] = useState("");
  const [date, setDate] = useState(lead.next_action_date ?? "");
  const [reviewDate, setReviewDate] = useState(false);
  const [decline, setDecline] = useState<NonNullable<LeadCellFailure["job"]> | null>(null);
  const declineCompleted = useRef(false);
  const locked = Boolean(selection?.busy || selection?.gridActive);
  const label = FIELD_NAMES[column.kind];
  const controlId = `${lead.id}:${column.kind}`;
  const terminal = ACTIVE_QUEUE_EXCLUDED_STAGES.some(stage => stage === lead.funnel_stage);
  const value = column.kind === "stage" ? <FunnelStagePill stage={lead.funnel_stage}/>
    : column.kind === "outcome" ? lead.last_outcome ?? "No outcome"
    : column.kind === "owner" ? column.name
    : lead.next_action_date ? formatSgDateShort(lead.next_action_date) : terminal ? "—" : "Set date";

  if (!lead.version || terminal) return <span className="text-slate-600 [overflow-wrap:anywhere]">{value}</span>;

  const stale = open && version !== lead.version;
  const blocked = locked || stale || failure?.code === "conflict" || failure?.code === "save";
  const canAdopt = reloadRequested && !locked && lead.version !== version;
  const activeError = failure ?? (stale ? { ok: false, code: "conflict", error: STALE_MESSAGE } satisfies LeadCellFailure : null);

  const reset = () => {
    setVersion(lead.version);
    setFailure(null);
    setReloadRequested(false);
    setClosing(null);
    setReason("");
    setRemark("");
    setDate(lead.next_action_date ?? "");
    setReviewDate(false);
  };

  const save = async (operation: LeadCellOperation) => {
    if (!selection || blocked || !version || !selection.beginWrite()) return;
    setFailure(null);
    let refresh = false;
    try {
      const { saveLeadCell } = await import("@/lib/actions/lead-cell");
      const result = await saveLeadCell({ lead_id: lead.id, expected_updated_at: version, operation });
      if (!result.ok) {
        setFailure(result);
        feedback?.({ id: lead.id, name: lead.name, message: result.error, kind: "error", returnTo: controlId });
        return;
      }
      refresh = result.status === "updated";
      if (refresh) {
        feedback?.({
          id: lead.id, name: lead.name,
          message: `${label.charAt(0).toUpperCase() + label.slice(1)} updated.`,
          kind: "saved", after: afterCorrection(lead, operation), returnTo: controlId,
        });
      }
      setOpen(false);
    } catch {
      const error = "The server did not confirm the change. Reload the lead before trying again.";
      setFailure({ ok: false, code: "save", error });
      feedback?.({ id: lead.id, name: lead.name, message: error, kind: "error", returnTo: controlId });
    } finally {
      selection.finishWrite(refresh);
    }
  };

  const beginDecline = () => {
    if (!selection || !failure?.job?.can_decline || failure.job.kind !== "quote" || !selection.beginWrite()) return;
    declineCompleted.current = false;
    setDecline(failure.job);
    setOpen(false);
  };

  const pickDate = (next: string) => {
    setDate(next);
    setReviewDate(true);
    setFailure(null);
  };
  const today = column.kind === "next_action_date" ? column.today ?? todayInSingapore() : undefined;
  const quickDates = today ? [
    { label: "Today", date: today }, { label: "Tomorrow", date: addDays(today, 1) },
    { label: "+2d", date: addDays(today, 2) }, { label: "Next Monday", date: strictlyNextMonday(today) },
  ] : [];

  return <>
    <Popover.Root open={open} onOpenChange={next => {
      if (locked) return;
      if (next) reset();
      setOpen(next);
    }}>
      <Popover.Trigger disabled={locked} data-lead-control={controlId} aria-label={`Edit ${label} for ${lead.name}`}
        className="inline-flex min-h-8 max-w-full min-w-0 items-center gap-0.5 rounded-md px-0.5 py-0.5 text-left leading-4 text-slate-700 hover:bg-teal-50 focus-visible:outline-2 focus-visible:outline-teal-600 disabled:opacity-50 max-[760px]:min-h-11">
        <span className="min-w-0 [overflow-wrap:anywhere]">{value}</span><ChevronDown aria-hidden="true" className="size-3 shrink-0 text-teal-700"/>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Backdrop className="fixed inset-0 z-50 bg-slate-900/25 min-[761px]:hidden"/>
        <Popover.Positioner sideOffset={5} align="start" positionMethod="fixed"
          className="z-50 max-[760px]:inset-x-0! max-[760px]:top-auto! max-[760px]:bottom-0! max-[760px]:transform-none!">
          <Popover.Popup className="max-h-[min(34rem,86dvh)] w-[min(22rem,calc(100vw-1.5rem))] space-y-2 overflow-y-auto rounded-xl border border-slate-200 bg-white p-3 text-sm shadow-lg outline-none max-[760px]:w-full max-[760px]:rounded-b-none">
            <Popover.Title className="font-semibold">{column.kind === "outcome" ? "Correct outcome" : `Edit ${label}`}</Popover.Title>
            <Popover.Description className="text-xs text-slate-600">{lead.name}{column.kind === "outcome" ? " · Corrects the outcome only. Use Log to record a contact." : ""}</Popover.Description>
            {activeError && <LeadCellRecovery failure={activeError} busy={locked} onDecline={beginDecline} onReload={() => {
              if (!selection?.beginWrite()) return;
              setReloadRequested(true);
              selection.finishWrite();
            }}/>}
            {canAdopt && <button type="button" className={buttonClass} onClick={() => {
              setVersion(lead.version);
              setFailure(null);
              setReloadRequested(false);
            }}>Continue with latest lead</button>}
            {reloadRequested && !canAdopt && !locked && activeError?.code === "save" && <button type="button" className={buttonClass} onClick={() => {
              setVersion(lead.version);
              setFailure(null);
              setReloadRequested(false);
            }}>Continue after checking the lead</button>}
            {column.kind === "stage" && (closing ? <form className="space-y-2" onSubmit={event => {
              event.preventDefault();
              const closure_reason = CLOSURE_REASONS.find(item => item === reason);
              if (closure_reason) void save({ kind: "stage", funnel_stage: closing, closure_reason, action_detail: remark.trim() || null });
            }}>
              <p>Mark {lead.name} {closing}. This clears the next action date.</p>
              <label className="block text-xs font-medium">Closure reason
                <select required value={reason} onChange={event => setReason(event.target.value)} className={`mt-1 ${controlClass}`}>
                  <option value="">Choose a reason</option>
                  {CLOSURE_REASONS.map(item => <option value={item} key={item}>{item}</option>)}
                </select>
              </label>
              {!lead.remark && <label className="block text-xs font-medium">Remark (optional)
                <textarea rows={2} maxLength={2000} value={remark} onChange={event => setRemark(event.target.value)} className={`mt-1 ${controlClass}`}/>
              </label>}
              <div className="flex justify-end gap-2">
                <button type="button" className={buttonClass} onClick={() => { setClosing(null); setFailure(null); }}>Back to stages</button>
                <button type="submit" className={confirmClass} disabled={blocked || !reason}>Confirm {closing}</button>
              </div>
            </form> : <div className="space-y-0.5">
              {FUNNEL_STAGES.filter(stage => stage !== "Won").map(stage => <button type="button" className={optionClass} key={stage}
                aria-pressed={lead.funnel_stage === stage} disabled={blocked} onClick={() => {
                  if (stage === "Lost" || stage === "Not Qualified") { setClosing(stage); setFailure(null); }
                  else void save({ kind: "stage", funnel_stage: stage });
                }}>{stage}{lead.funnel_stage === stage && <span aria-hidden="true">✓</span>}</button>)}
              <p className="px-2 text-xs text-slate-600">Won follows the order after a deposit is recorded.</p>
            </div>)}
            {column.kind === "outcome" && <div className="space-y-0.5">
              {[null, ...LEAD_OUTCOMES].map(outcome => <button type="button" className={optionClass} key={outcome ?? ""}
                aria-pressed={lead.last_outcome === outcome} disabled={blocked} onClick={() => void save({ kind: "outcome", last_outcome: outcome })}>
                {outcome ?? "No outcome"}{lead.last_outcome === outcome && <span aria-hidden="true">✓</span>}
              </button>)}
            </div>}
            {column.kind === "owner" && <div className="space-y-0.5">
              <p className="px-2 text-xs text-slate-600">Current owner · {column.name}</p>
              {column.options.map(owner => <button type="button" className={optionClass} key={owner.id}
                aria-pressed={lead.owner_id === owner.id} disabled={blocked} onClick={() => void save({ kind: "owner", owner_id: owner.id })}>
                {owner.full_name ?? "Unnamed"}{lead.owner_id === owner.id && <span aria-hidden="true">✓</span>}
              </button>)}
            </div>}
            {column.kind === "next_action_date" && (reviewDate ? <div className="space-y-3">
              <p>{date ? `Set the next action date to ${formatSgDateShort(date)}?` : "Clear the next action date?"}</p>
              <div className="flex justify-end gap-2">
                <button type="button" className={buttonClass} onClick={() => { setReviewDate(false); setFailure(null); }}>Back</button>
                <button type="button" className={confirmClass} disabled={blocked}
                  onClick={() => void save({ kind: "next_action_date", next_action_date: date || null })}>Confirm date</button>
              </div>
            </div> : <form className="space-y-2" onSubmit={event => { event.preventDefault(); pickDate(date); }}>
              <p className="text-xs text-slate-600">Current date · {lead.next_action_date ? formatSgDateShort(lead.next_action_date) : "No date"}</p>
              <div className="flex flex-wrap gap-1.5">
                {quickDates.map(choice => <button type="button" className={buttonClass} key={choice.label} disabled={blocked} onClick={() => pickDate(choice.date)}>{choice.label}</button>)}
                {lead.next_action_date && <button type="button" className={buttonClass} disabled={blocked} onClick={() => pickDate("")}>Clear date</button>}
              </div>
              <label className="block text-xs font-medium">Choose a date<input type="date" required value={date}
                disabled={blocked} className={`mt-1 ${controlClass}`} onChange={event => setDate(event.target.value)}/></label>
              <button type="submit" className={confirmClass} disabled={blocked || !date}>Review date</button>
            </form>)}
            <div className="flex justify-end border-t border-slate-200 pt-2">
              <Popover.Close className={buttonClass} disabled={locked}>Close</Popover.Close>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
    {decline && <DeclineQuoteDialog quotes={[{ id: decline.id, displayId: decline.display_id }]} variant="none" open
      initialReason={reason} onOpenChange={next => {
        if (next) return;
        setDecline(null);
        window.requestAnimationFrame(() => {
          if (declineCompleted.current) return;
          setOpen(true);
          selection?.finishWrite(false);
        });
      }} onDeclined={() => {
        declineCompleted.current = true;
        setOpen(false);
        feedback?.({ id: lead.id, name: lead.name, message: `Quote ${decline.display_id} declined.`, kind: "saved", returnTo: controlId });
        selection?.finishWrite();
      }}/>}
  </>;
}
