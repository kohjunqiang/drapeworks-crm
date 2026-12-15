"use client";

import { Popover } from "@base-ui/react/popover";
import { Phone } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { useLeadBulkSelection } from "@/components/leads/bulk-selection";
import { formatSgDateShort } from "@/components/leads/date-popover";
import type { LeadCellRecord } from "@/components/leads/lead-cell";
import { useLeadRowFeedback } from "@/components/leads/lead-row-feedback";
import { addDays, todayInSingapore, type SgDate } from "@/lib/leads/sg-date";
import { ACTIVE_QUEUE_EXCLUDED_STAGES } from "@/lib/leads/workspace-filters";
import { QUICK_LOG_OUTCOMES, type LeadLogDate, type LeadLogSaveInput, type LeadLogSaveResult, type QuickLogOutcome } from "@/lib/validation/lead-log";

type LogFailure = Extract<LeadLogSaveResult, { ok: false }>;
const uncertain = "The server did not confirm this contact. Check the lead timeline before trying again.";
const option = "inline-flex min-h-10 items-center justify-center rounded-lg border border-slate-300 bg-white px-2.5 text-sm font-medium text-slate-700 hover:bg-teal-50 focus-visible:outline-2 focus-visible:outline-teal-600 disabled:opacity-50 max-[760px]:min-h-11";
const field = "min-h-10 min-w-0 rounded-md border border-slate-300 bg-white px-2 py-1.5 text-sm focus-visible:outline-2 focus-visible:outline-teal-600 disabled:opacity-50 max-[760px]:min-h-11 max-[760px]:text-base";

export async function dispatchLeadLog(input: LeadLogSaveInput, gate: {
  beginWrite: () => boolean;
  finishWrite: (refresh?: boolean) => void;
}, onResult: (result: LeadLogSaveResult) => void): Promise<void> {
  if (!gate.beginWrite()) return;
  const result = await import("@/lib/actions/lead-log").then(({ saveLeadLog }) => saveLeadLog(input))
    .catch((): LeadLogSaveResult => ({ ok: false, code: "save", error: uncertain, lead_id: input.lead_id }));
  try {
    onResult(result);
  } finally {
    gate.finishWrite(result.ok);
  }
}

export function LogPopover({ lead, today = todayInSingapore() }: { lead: LeadCellRecord; today?: SgDate }) {
  const selection = useLeadBulkSelection();
  const feedback = useLeadRowFeedback();
  const [open, setOpen] = useState(false);
  const [version, setVersion] = useState(lead.version);
  const [outcome, setOutcome] = useState<QuickLogOutcome | null>(null);
  const [note, setNote] = useState("");
  const [date, setDate] = useState("");
  const [failure, setFailure] = useState<LogFailure | null>(null);
  const [reloadRequested, setReloadRequested] = useState(false);
  const [timelineOpened, setTimelineOpened] = useState(false);
  const [saving, setSaving] = useState(false);
  const locked = Boolean(selection?.busy || selection?.gridActive);

  if (!lead.version || ACTIVE_QUEUE_EXCLUDED_STAGES.some(stage => stage === lead.funnel_stage)) return null;

  const stale = version !== lead.version || failure?.code === "conflict";
  const confirmationUnknown = failure?.code === "save";
  const blocked = stale || confirmationUnknown || failure?.code === "unavailable" || failure?.code === "closed" || failure?.code === "forbidden";
  const canSubmit = Boolean(outcome && !locked && !blocked);
  const currentDate = lead.next_action_date ? formatSgDateShort(lead.next_action_date) : "No date";
  const controlId = `${lead.id}:log`;
  const timelineHref = `/leads/${lead.id}#lead-timeline`;
  const quickDates = [
    { label: "Today", date: today },
    { label: "Tomorrow", date: addDays(today, 1) },
    { label: "+2d", date: addDays(today, 2) },
    { label: "+1 week", date: addDays(today, 7) },
  ];

  async function submit(datePolicy: LeadLogDate) {
    if (!selection || !canSubmit || !outcome || !version) return;
    await dispatchLeadLog({
      lead_id: lead.id, expected_updated_at: version, last_outcome: outcome,
      note: note.trim() || undefined, date: datePolicy,
    }, {
      beginWrite: () => {
        if (!selection.beginWrite()) return false;
        setSaving(true);
        setFailure(null);
        return true;
      },
      finishWrite: refresh => {
        setSaving(false);
        selection.finishWrite(refresh);
      },
    }, result => {
      if (!result.ok) {
        setFailure(result);
        feedback?.({ id: lead.id, name: lead.name, message: result.error, kind: "error", href: timelineHref, linkLabel: "Check timeline", returnTo: controlId });
        return;
      }
      const nextDate = datePolicy.kind === "set" ? datePolicy.next_action_date : lead.next_action_date;
      feedback?.({
        id: lead.id, name: lead.name, kind: "saved", returnTo: controlId,
        href: timelineHref, linkLabel: "View timeline",
        message: `Contact logged · ${outcome}. ${nextDate ? `Next action ${formatSgDateShort(nextDate)}.` : "No next action date."}`,
        after: { funnel_stage: lead.funnel_stage, last_outcome: outcome, next_action_date: nextDate, owner_id: lead.owner_id },
      });
      setOpen(false);
    });
  }

  return <Popover.Root open={open} onOpenChange={next => {
    if (locked) return;
    if (next) {
      if (confirmationUnknown) {
        // A dismissed uncertain response still needs a timeline check. Keep
        // this draft unavailable for resubmission on the same mounted row.
        setOpen(true);
        return;
      }
      setVersion(lead.version);
      setOutcome(null);
      setNote("");
      setDate("");
      setFailure(null);
      setReloadRequested(false);
      setTimelineOpened(false);
    }
    setOpen(next);
  }}>
    <Popover.Trigger type="button" disabled={locked} data-lead-control={controlId} aria-label={`Log interaction for ${lead.name}`}
      className="inline-flex min-h-9 shrink-0 items-center justify-center gap-1 rounded-lg border border-teal-200 bg-teal-50 px-1.5 text-xs font-semibold text-teal-800 hover:border-teal-600 focus-visible:outline-2 focus-visible:outline-teal-600 disabled:opacity-50 max-[760px]:min-h-11 max-[760px]:px-2">
      <Phone aria-hidden="true" className="size-3 shrink-0"/>Log
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Backdrop className="fixed inset-0 z-50 bg-slate-900/25 min-[761px]:hidden"/>
      <Popover.Positioner sideOffset={5} align="end" positionMethod="fixed"
        className="z-50 max-[760px]:inset-x-0! max-[760px]:top-auto! max-[760px]:bottom-0! max-[760px]:transform-none!">
        <Popover.Popup className="max-h-[min(36rem,86dvh)] w-[min(25rem,calc(100vw-1.5rem))] space-y-2 overflow-y-auto rounded-xl border border-slate-200 bg-white p-3 text-sm shadow-lg outline-none max-[760px]:w-full max-[760px]:rounded-b-none">
          <Popover.Title className="font-semibold">Log interaction</Popover.Title>
          <Popover.Description className="text-xs text-slate-600">{lead.name}</Popover.Description>
          {(failure || stale) && <div className="space-y-1.5 rounded-lg border border-amber-200 bg-amber-50 p-2 text-sm text-amber-950">
            <p role="alert">{failure?.error ?? "This lead changed. Reload it before logging the contact."}</p>
            <div className="flex flex-wrap items-center gap-2">
              <Link href={timelineHref} target={confirmationUnknown ? "_blank" : undefined}
                onClick={() => setTimelineOpened(true)} className="inline-flex min-h-10 items-center font-medium underline">Check timeline{confirmationUnknown ? " (new tab)" : ""}</Link>
              {(confirmationUnknown ? timelineOpened : stale) && <button type="button" className={option} disabled={locked}
                onClick={() => {
                  if (!selection?.beginWrite()) return;
                  setReloadRequested(true);
                  selection.finishWrite();
                }}>Reload lead</button>}
              {reloadRequested && !locked && (confirmationUnknown ? timelineOpened : stale && version !== lead.version) && <button type="button" className={option}
                onClick={() => {
                  setVersion(lead.version);
                  setReloadRequested(false);
                  setTimelineOpened(false);
                  setFailure(null);
                }}>{confirmationUnknown ? "Continue after checking timeline" : "Continue with latest lead"}</button>}
            </div>
          </div>}
          <fieldset className="space-y-1 rounded-lg border border-slate-200 p-2">
            <legend className="px-1 text-xs font-semibold">Outcome</legend>
            <div className="flex flex-wrap gap-1.5">
              {QUICK_LOG_OUTCOMES.map(choice => <button type="button" key={choice} aria-pressed={outcome === choice} disabled={locked || blocked}
                onClick={() => setOutcome(choice)} className={`${option} aria-pressed:border-teal-700 aria-pressed:bg-teal-700 aria-pressed:text-white`}>{choice}</button>)}
            </div>
          </fieldset>
          <label className="block text-xs font-medium text-slate-700">Timeline note (optional)
            <textarea rows={2} maxLength={2000} value={note} disabled={locked || blocked} onChange={event => setNote(event.target.value)}
              placeholder="Add a note to the timeline" className={`mt-1 w-full ${field}`}/>
          </label>
          <fieldset className="space-y-2 rounded-lg border border-slate-200 p-2">
            <legend className="px-1 text-xs font-semibold">Next action date</legend>
            <p className="text-xs text-slate-600">Current date · {currentDate}</p>
            <p className="text-xs font-medium text-slate-700">Choosing a shortcut or confirming a custom date saves the contact. Add any note first.</p>
            <div className="flex flex-wrap gap-1.5">
              {quickDates.map(choice => <button type="button" key={choice.label} className={option} disabled={!canSubmit}
                aria-label={`${choice.label} · ${formatSgDateShort(choice.date)}`}
                onClick={() => void submit({ kind: "set", next_action_date: choice.date })}>{choice.label}</button>)}
              <button type="button" className={option} disabled={!canSubmit} onClick={() => void submit({ kind: "keep" })}>Keep date · {currentDate}</button>
            </div>
            <form className="flex flex-wrap items-end gap-1.5" onSubmit={event => {
              event.preventDefault();
              if (event.currentTarget.checkValidity() && date) void submit({ kind: "set", next_action_date: date });
            }}>
              <label className="inline-flex flex-col gap-1 text-xs font-medium text-slate-700">Custom date
                <input type="date" required value={date} className={field} disabled={!canSubmit} onChange={event => setDate(event.target.value)}/>
              </label>
              <button type="submit" className={option} disabled={!canSubmit || !date}>Confirm &amp; log</button>
            </form>
          </fieldset>
          <div className="flex items-center justify-between gap-2 border-t border-slate-200 pt-2">
            <p role="status" className="text-xs text-slate-600">{saving ? "Logging contact…" : ""}</p>
            <Popover.Close disabled={locked} className={option}>Cancel</Popover.Close>
          </div>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}
