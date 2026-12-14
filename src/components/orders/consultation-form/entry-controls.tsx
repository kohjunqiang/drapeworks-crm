"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";

import { useRevealOnShow } from "@/components/customers/use-reveal-on-show";
import { DialogActionBar } from "@/components/forms/form-action-bar";
import { ReopenDialog } from "@/components/leads/reopen-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { LEAD_SOURCES } from "@/lib/leads/funnel-types";
import { entryNeedsReopen, entryNotice, type EntryLead, type EntryOffer, type ProductLine } from "@/lib/orders/entry-rules";

// Phase 18 §C / UI items 13–15 and disposition A: the consultation's entry
// state. One idempotency key per form mount; the Won "Add to this enquiry"
// choice; the walk-in Lead source; the same-line confirmation. A refused
// submit (EntryOffer) is resolved here without losing the form's input.

type LeadSource = (typeof LEAD_SOURCES)[number];

export type ConsultationEntryPayload = {
  submission_key: string;
  enquiry_choice?: "add";
  lead_source?: LeadSource;
  confirm_same_line?: boolean;
};

export type EnquiryChoice = "add" | "new";

export type EntryOfferState = {
  offer: EntryOffer;
  error: string;
  /** Which save was refused, so the retry repeats it. */
  draft: boolean;
  linkCustomerId?: string;
};

export function useConsultationEntry(initialChoice: EnquiryChoice | null = null) {
  // A client uuid per form mount: a repeated submit returns the first job.
  const [submissionKey] = useState(() => crypto.randomUUID());
  const [choice, setChoiceState] = useState<EnquiryChoice | null>(initialChoice);
  const [leadSource, setLeadSourceState] = useState<LeadSource>("Other");
  const [offer, setOffer] = useState<EntryOfferState | null>(null);
  // Mirrored synchronously so a retry fired right after a choice submits it.
  const live = useRef<{ choice: EnquiryChoice | null; leadSource: LeadSource; confirmSameLine: boolean }>({
    choice: initialChoice,
    leadSource: "Other",
    confirmSameLine: false,
  });
  return {
    submissionKey,
    choice,
    leadSource,
    offer,
    setOffer,
    setChoice(next: EnquiryChoice | null) {
      live.current.choice = next;
      setChoiceState(next);
    },
    setLeadSource(next: LeadSource) {
      live.current.leadSource = next;
      setLeadSourceState(next);
    },
    /** "Create second quote": stays confirmed for this form mount. */
    confirmSameLine() {
      live.current.confirmSameLine = true;
    },
    /** The entry fields every create action takes (only read in event handlers). */
    payload(walkIn: boolean): ConsultationEntryPayload {
      const current = live.current;
      return {
        submission_key: submissionKey,
        ...(current.choice === "add" ? { enquiry_choice: "add" as const } : {}),
        ...(walkIn ? { lead_source: current.leadSource } : {}),
        ...(current.confirmSameLine ? { confirm_same_line: true } : {}),
      };
    },
  };
}

export type ConsultationEntry = ReturnType<typeof useConsultationEntry>;

const LABEL = "block text-xs font-medium text-slate-600 mb-1";
const SELECT_CLS = "w-full px-3 py-2 border border-slate-200 rounded text-sm focus:outline-none focus:border-teal-500 bg-white min-h-11";

/** UI 15: the walk-in Lead source, only for "Brand new customer". */
export function WalkInLeadSource({ entry }: { entry: ConsultationEntry }) {
  return (
    <div className="mt-2">
      <label htmlFor="walk-in-lead-source" className={LABEL}>Lead source</label>
      <select id="walk-in-lead-source" value={entry.leadSource}
        onChange={(event) => entry.setLeadSource(event.target.value as LeadSource)} className={SELECT_CLS}>
        {LEAD_SOURCES.map((source) => <option key={source} value={source}>{source}</option>)}
      </select>
    </div>
  );
}

/**
 * The Won enquiry's Add / New radios (UI-B2). The radios only set the choice;
 * acting on "New enquiry" is an explicit button (Start new enquiry) next to
 * them or, in the refusal notice, the primary button.
 */
function AddOrNewChoice({
  lead,
  value,
  onChange,
  name,
  legendClassName = "text-xs text-slate-600",
}: {
  lead: { customerName: string; orderDisplayId: string };
  value: EnquiryChoice;
  onChange: (choice: EnquiryChoice) => void;
  name: string;
  /** "sr-only" where the same sentence is already on screen (the refusal notice). */
  legendClassName?: string;
}) {
  return (
    <fieldset className="mt-2 space-y-2">
      <legend className={legendClassName}>{lead.customerName}&apos;s enquiry is Won with order {lead.orderDisplayId}.</legend>
      <label className="flex min-h-11 items-center gap-2 rounded border border-slate-200 bg-white px-3 text-sm">
        <input type="radio" name={name} checked={value === "add"} onChange={() => onChange("add")} />
        Add to this enquiry
      </label>
      <label className="flex min-h-11 items-center gap-2 rounded border border-slate-200 bg-white px-3 text-sm">
        <input type="radio" name={name} checked={value === "new"} onChange={() => onChange("new")} />
        New enquiry
      </label>
    </fieldset>
  );
}

/**
 * UI 13: what happens to the picked existing customer's lead — joins the open
 * enquiry, Add / New for a Won enquiry, or Reopen for a closed one (opening
 * on pick; Cancel reverts the picker) — plus the same-line notice (UI 14).
 */
export function ExistingCustomerEntry({
  lead,
  entry,
  productLine,
  onReopened,
  onCancelReopen,
}: {
  lead: EntryLead | null;
  entry: ConsultationEntry;
  productLine: ProductLine;
  /** After a Reopen: reload the page data so the new enquiry shows. */
  onReopened: () => void;
  /** Reopen cancelled on pick: revert the customer picker. */
  onCancelReopen: () => void;
}) {
  const [reopenOpen, setReopenOpen] = useState(false);
  const [newEnquiryOpen, setNewEnquiryOpen] = useState(false);
  const autoOpened = useRef(false);
  const closed = lead ? entryNeedsReopen(lead) : false;
  // Lost / Not Qualified (and a Won lead with no order): Reopen opens on pick.
  useEffect(() => {
    if (!closed || autoOpened.current) return;
    autoOpened.current = true;
    const timer = setTimeout(() => setReopenOpen(true), 0);
    return () => clearTimeout(timer);
  }, [closed]);
  if (!lead) return null;
  const notice = entryNotice(lead);
  const sameLine = lead.liveJobs.filter((job) => job.productLine === productLine);
  const choice = entry.choice ?? "new";
  // Say it once: while a refused save's notice (Reopen / Add-or-New) is on
  // screen for this lead, it carries the sentence and the controls.
  const refusalShown = entry.offer !== null && entry.offer.offer.kind !== "same-line" && entry.offer.offer.leadId === lead.leadId;
  return (
    <div className="mt-2 space-y-2">
      {notice ? (
        <p className="rounded border border-teal-200 bg-teal-50 px-3 py-2 text-xs text-teal-900">{notice}</p>
      ) : null}
      {lead.funnelStage === "Won" && lead.cycleOrder && !refusalShown ? (
        <>
          <AddOrNewChoice
            name="enquiry-choice"
            lead={{ customerName: lead.customerName, orderDisplayId: lead.cycleOrder.displayId }}
            value={choice}
            onChange={entry.setChoice} />
          {choice === "new" ? (
            <Button type="button" variant="outline" className="h-11 bg-white sm:h-8" onClick={() => setNewEnquiryOpen(true)}>
              Start new enquiry
            </Button>
          ) : null}
          {/* Cancel keeps the form and the choice; Start new enquiry stays available. */}
          <ReopenDialog leadId={lead.leadId} variant="none" open={newEnquiryOpen} onOpenChange={setNewEnquiryOpen}
            onReopened={() => { entry.setChoice(null); onReopened(); }} />
        </>
      ) : null}
      {closed && !refusalShown ? (
        <div className="flex flex-col gap-2 rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 sm:flex-row sm:items-center sm:justify-between">
          <p>{lead.customerName}&apos;s lead {lead.leadRef} is closed ({lead.funnelStage}). Reopen it to start a new enquiry before saving.</p>
          <Button type="button" variant="outline" className="h-11 shrink-0 bg-white sm:h-8" onClick={() => setReopenOpen(true)}>Reopen</Button>
          {/* UI-B3: only a user dismissal reverts the picker; a successful Reopen keeps it. */}
          <ReopenDialog leadId={lead.leadId} variant="none" open={reopenOpen} onOpenChange={setReopenOpen}
            onCancel={onCancelReopen}
            onReopened={onReopened} />
        </div>
      ) : null}
      {sameLine.length && !closed ? (
        <p className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          This enquiry already has a {productLine === "mesh" ? "mesh" : "curtain"} quote ({sameLine.map((job) => job.displayId).join(", ")}). Saving asks before adding another.
        </p>
      ) : null}
    </div>
  );
}

/**
 * A submit the server refused with an EntryOffer (disposition A): Reopen,
 * Add / New enquiry, or the same-line confirmation dialog (UI 14). `onRetry`
 * repeats the same save (final or draft) with the resolved entry state.
 */
export function EntryOfferNotice({
  entry,
  pending,
  onRetry,
}: {
  entry: ConsultationEntry;
  pending: boolean;
  /** Repeats the refused save (final or draft) with the resolved entry state. */
  onRetry: (state: EntryOfferState) => void;
}) {
  const state = entry.offer;
  const ref = useRevealOnShow<HTMLDivElement>(state && state.offer.kind !== "same-line" ? state : null);
  const [reopenOpen, setReopenOpen] = useState(false);
  const goBackRef = useRef<HTMLButtonElement | null>(null);
  if (!state) return null;
  const { offer } = state;
  if (offer.kind === "same-line") {
    const noun = offer.productLine === "mesh" ? "mesh" : "curtain";
    return (
      <Dialog open onOpenChange={(open) => { if (!open) entry.setOffer(null); }}>
        <DialogContent className="sm:max-w-md [&_[data-slot=dialog-close]]:size-11 sm:[&_[data-slot=dialog-close]]:size-7"
          initialFocus={goBackRef}>
          <DialogHeader>
            <DialogTitle>Another {noun} quote for this enquiry?</DialogTitle>
            <DialogDescription>
              This enquiry already has {offer.displayIds.join(", ")}. Create a second {noun} quote alongside it, or go back and edit the one you have.
            </DialogDescription>
          </DialogHeader>
          <DialogActionBar className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button ref={goBackRef} type="button" variant="ghost" className="h-11 sm:h-8" onClick={() => entry.setOffer(null)}>Go back</Button>
            <Button type="button" className="h-11 sm:h-8" disabled={pending} onClick={() => {
              entry.confirmSameLine();
              entry.setOffer(null);
              onRetry(state);
            }}>Create second quote</Button>
          </DialogActionBar>
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <div ref={ref} role="alert" tabIndex={-1}
      className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 outline-none focus-visible:ring-2 focus-visible:ring-amber-400">
      <p>{state.error}</p>
      <p className="mt-1">
        <Link href={`/leads/${offer.leadId}`} className="inline-flex min-h-11 items-center text-teal-700 underline sm:min-h-0">Open lead {offer.leadRef}</Link>
      </p>
      {offer.kind === "choose" ? (() => {
        const choice = entry.choice ?? offer.defaultChoice;
        return (
          <>
            {/* The error above already says the enquiry is Won: the legend is for screen readers only. */}
            <AddOrNewChoice
              name="enquiry-choice-offer"
              legendClassName="sr-only"
              lead={{ customerName: offer.customerName, orderDisplayId: offer.orderDisplayId }}
              value={choice}
              onChange={(next) => entry.setChoice(next)} />
            {/* UI-B2 / PM-B1: the primary button follows the choice. */}
            {choice === "add" ? (
              <Button type="button" className="mt-2 h-11 sm:h-8" disabled={pending}
                onClick={() => { entry.setChoice("add"); entry.setOffer(null); onRetry(state); }}>
                Add to this enquiry and save
              </Button>
            ) : (
              <Button type="button" className="mt-2 h-11 sm:h-8" disabled={pending} onClick={() => setReopenOpen(true)}>
                Start new enquiry and save
              </Button>
            )}
          </>
        );
      })() : (
        <Button type="button" variant="outline" className="mt-2 h-11 bg-white sm:h-8" disabled={pending} onClick={() => setReopenOpen(true)}>Reopen lead {offer.leadRef}</Button>
      )}
      {/* Reopen (closed lead) or the new enquiry (Won): then repeat the refused save. */}
      <ReopenDialog leadId={offer.leadId} variant="none" open={reopenOpen} onOpenChange={setReopenOpen}
        onReopened={() => { entry.setChoice(null); entry.setOffer(null); onRetry(state); }} />
    </div>
  );
}
