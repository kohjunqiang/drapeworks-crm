// Phase 18 §C: /orders/new entry rules — which enquiry a new job joins. Pure
// and client-safe: the consultation form uses it for the existing-customer
// notices (UI 13/14) and the server action is the authority (orders/entry.ts).

import { addDays, type SgDate } from "@/lib/leads/sg-date";

/** "Add to this enquiry" is the default while the enquiry's order is under this many days old. */
export const ADD_TO_ENQUIRY_DEFAULT_DAYS = 30;

export type ProductLine = "curtain" | "mesh";

/** What the consultation needs to know about a customer's live lead. */
export type EntryLead = {
  leadId: string;
  leadRef: string;
  customerName: string;
  funnelStage: string;
  /** The current enquiry's Order (deposit recorded), if any. */
  cycleOrder: { displayId: string; orderedOn: SgDate } | null;
  /** The current enquiry's live (not declined) non-draft jobs. */
  liveJobs: { displayId: string; productLine: ProductLine }[];
};

export type EntryOffer =
  /** The enquiry is closed: Reopen it first (Lost / Not Qualified, or a Won lead without an order). */
  | { kind: "reopen"; leadId: string; leadRef: string; customerName: string; stage: string }
  /** Won with an order: "Add to this enquiry" or "New enquiry" (Reopen). */
  | { kind: "choose"; leadId: string; leadRef: string; customerName: string; orderDisplayId: string; defaultChoice: "add" | "new" }
  /** A second live job of the same product line in this enquiry (UI 14). */
  | { kind: "same-line"; leadId: string; productLine: ProductLine; displayIds: string[] };

export type EntryDecision = { ok: true } | { ok: false; error: string; offer: EntryOffer };

const CLOSED_LOST = new Set(["Lost", "Not Qualified"]);

/** Whether "Add to this enquiry" is the preselected choice (order under 30 days old). */
export function addIsDefault(orderedOn: SgDate, today: SgDate): boolean {
  return addDays(orderedOn, ADD_TO_ENQUIRY_DEFAULT_DAYS) > today;
}

/**
 * Whether a new job may join the lead's current enquiry. Open lead → yes.
 * Lost / Not Qualified → Reopen first. Won → only "Add to this enquiry", and
 * only when the enquiry holds an order; a manually-Won lead goes through New
 * enquiry (Reopen). The server refuses a job on a closed enquiry otherwise.
 */
export function entryDecision(lead: EntryLead, choice: "add" | null | undefined, today: SgDate): EntryDecision {
  if (CLOSED_LOST.has(lead.funnelStage)) {
    return {
      ok: false,
      error: `${lead.customerName}'s lead ${lead.leadRef} is closed (${lead.funnelStage}). Reopen it to start a new enquiry.`,
      offer: { kind: "reopen", leadId: lead.leadId, leadRef: lead.leadRef, customerName: lead.customerName, stage: lead.funnelStage },
    };
  }
  if (lead.funnelStage === "Won") {
    if (!lead.cycleOrder) {
      return {
        ok: false,
        error: `${lead.customerName}'s lead ${lead.leadRef} is Won without an order. Start a new enquiry to add a quote.`,
        offer: { kind: "reopen", leadId: lead.leadId, leadRef: lead.leadRef, customerName: lead.customerName, stage: lead.funnelStage },
      };
    }
    if (choice === "add") return { ok: true };
    return {
      ok: false,
      error: `${lead.customerName}'s enquiry is Won with order ${lead.cycleOrder.displayId}. Add this quote to that enquiry or start a new one.`,
      offer: {
        kind: "choose",
        leadId: lead.leadId,
        leadRef: lead.leadRef,
        customerName: lead.customerName,
        orderDisplayId: lead.cycleOrder.displayId,
        defaultChoice: addIsDefault(lead.cycleOrder.orderedOn, today) ? "add" : "new",
      },
    };
  }
  return { ok: true };
}

/**
 * A second same-line live job (quote or order, as job-band's liveJobs) asks
 * first; curtain + mesh never prompts.
 */
export function sameLineDecision(lead: EntryLead, productLine: ProductLine, confirmed: boolean | undefined): EntryDecision {
  const same = lead.liveJobs.filter((job) => job.productLine === productLine);
  if (!same.length || confirmed) return { ok: true };
  const noun = productLine === "mesh" ? "mesh" : "curtain";
  return {
    ok: false,
    error: `Another ${noun} quote for this enquiry? It already has ${same.map((job) => job.displayId).join(", ")}.`,
    offer: { kind: "same-line", leadId: lead.leadId, productLine, displayIds: same.map((job) => job.displayId) },
  };
}

/** The existing-customer picker notice (UI 13), before any submit. */
export function entryNotice(lead: EntryLead | null): string | null {
  if (!lead) return null;
  if (CLOSED_LOST.has(lead.funnelStage) || lead.funnelStage === "Won") return null;
  return `Joins ${lead.customerName}'s current enquiry (lead ${lead.leadRef}).`;
}

/** Lost / Not Qualified, or a Won lead without an order: Reopen before adding a job. */
export function entryNeedsReopen(lead: EntryLead): boolean {
  return CLOSED_LOST.has(lead.funnelStage) || (lead.funnelStage === "Won" && !lead.cycleOrder);
}

/** The preselected Add / New radio for a Won enquiry with an order (30-day rule); null otherwise. */
export function defaultEnquiryChoice(lead: EntryLead | null, today: SgDate): "add" | "new" | null {
  if (!lead || lead.funnelStage !== "Won" || !lead.cycleOrder) return null;
  return addIsDefault(lead.cycleOrder.orderedOn, today) ? "add" : "new";
}
