// Phase 18 §C decline / un-decline rules that do not need a database: the
// invoice-ledger refusal (PM S6) and the consequence line the dialog shows.
// Kept free of server-only imports so it can be unit-tested directly.

import { jobBand, liveJobs, type BandJob } from "@/lib/leads/job-band";

export const DECLINE_LEDGER_PENDING_MESSAGE =
  "An invoice or payment for this quote is still being recorded or is unconfirmed in Zoho Books. Reconcile it in the invoice workspace before declining.";
export const DECLINE_INVOICE_ADMIN_MESSAGE =
  "This quote has a Zoho invoice. Ask an admin to decline it — the invoice must be voided in Zoho Books.";
export const DECLINE_INVOICE_VOID_REMINDER =
  "This quote has a Zoho invoice. Declining does not change Zoho Books — void the invoice there.";
export const DECLINE_NOT_A_QUOTE_MESSAGE = "Only a submitted quote can be declined.";
export const DECLINE_FORBIDDEN_MESSAGE = "Only the quote's consultant or an admin can decline it.";
/** E-S4: a quotation mid-send would be marked sent in Zoho after the decline. */
export const DECLINE_QUOTE_SENDING_MESSAGE = "This quote is being sent to the customer. Wait for the send to finish, then decline it.";
export const UNDECLINE_CLOSED_LEAD_MESSAGE = "Reopen the lead, then un-decline this quote";
export const UNDECLINE_NOT_DECLINED_MESSAGE = "This quote is not declined.";

export type DeclineLedger = {
  invoice_id: string | null;
  invoice_number?: string | null;
  invoice_state: string | null;
  payment_state: string | null;
  claim_token: string | null;
  legacy_unresolved: boolean | null;
} | null | undefined;

/**
 * Role, ownership and stage rules for declining one job: the owning
 * consultant or an admin, on a non-draft quote-stage job.
 */
export function declineRoleRefusal(
  role: string,
  userId: string,
  job: { declined_at: Date | string | null; is_draft: boolean; stage: string; consultant_id: string | null },
): string | null {
  if (job.declined_at) return "This quote is already declined.";
  if (job.is_draft || job.stage !== "quote") return DECLINE_NOT_A_QUOTE_MESSAGE;
  if (role === "admin") return null;
  if (role === "consultant" && job.consultant_id === userId) return null;
  return DECLINE_FORBIDDEN_MESSAGE;
}

const inFlight = (state: string | null | undefined) => state === "pending" || state === "uncertain";

/**
 * PM S6: refuse while any ledger operation is pending or uncertain; when an
 * invoice is linked, only an admin may decline (and must void it in Zoho).
 * Returns the refusal, or null when the role may decline.
 */
export function declineLedgerRefusal(ledger: DeclineLedger, role: string): string | null {
  if (!ledger) return null;
  if (inFlight(ledger.invoice_state) || inFlight(ledger.payment_state) || ledger.claim_token || ledger.legacy_unresolved) {
    return DECLINE_LEDGER_PENDING_MESSAGE;
  }
  if (ledger.invoice_id && role !== "admin") return DECLINE_INVOICE_ADMIN_MESSAGE;
  return null;
}

/** An admin declining an invoiced quote is reminded to void it in Zoho. */
export function declineInvoiceReminder(ledger: DeclineLedger): string | null {
  return ledger?.invoice_id ? DECLINE_INVOICE_VOID_REMINDER : null;
}

const CLOSED_STAGES = new Set(["Won", "Lost", "Not Qualified"]);
export const isClosedLeadStage = (stage: string) => CLOSED_STAGES.has(stage);

export type ConsequenceLead = { funnel_stage: string; cycle: number | null } | null;
export type ConsequenceJob = { id: string; lead_cycle: number | null };

const BAND_TARGET = { order: "Won", sent: "Decision Pending", draft: "Send Quotation" } as const;

/**
 * The line the Decline dialog shows (UI item 6), computed from the lead and
 * its current-cycle non-draft jobs as the derive trigger will see them after
 * the decline.
 */
export function declineConsequence(job: ConsequenceJob, lead: ConsequenceLead, currentCycleJobs: readonly BandJob[]): string {
  if (!lead) return "No lead follows this quote.";
  if (job.lead_cycle !== null && lead.cycle !== null && job.lead_cycle !== lead.cycle) {
    return `This quote is from an earlier enquiry — the lead stays ${lead.funnel_stage}.`;
  }
  const remaining = liveJobs(currentCycleJobs.filter((other) => other.id !== job.id));
  if (!remaining.length) {
    return lead.funnel_stage === "Lost" || lead.funnel_stage === "Not Qualified"
      ? `The lead stays ${lead.funnel_stage}.`
      : "The lead will be marked Lost.";
  }
  const band = jobBand(remaining);
  if (band.kind === "none") return "The lead will be marked Lost.";
  const followed = band.job.display_id;
  if ((band.allowed as readonly string[]).includes(lead.funnel_stage)) {
    return `The lead stays ${lead.funnel_stage} — it still follows ${followed}.`;
  }
  return `The lead moves to ${BAND_TARGET[band.kind]} — it follows ${followed}.`;
}

export type UndeclinePlan =
  | { ok: true; carryToCycle: number | null; consequence: string }
  | { ok: false; error: string };

/**
 * Un-decline (admin). A job from an earlier enquiry is carried into the
 * current one when the lead is open; a closed lead must be reopened first
 * (PM S6). The lead then follows this quote again.
 */
export function planUndecline(job: ConsequenceJob, lead: (ConsequenceLead & { is_archived?: boolean }) | null): UndeclinePlan {
  if (!lead) return { ok: true, carryToCycle: null, consequence: "No lead follows this quote." };
  const earlier = job.lead_cycle !== null && lead.cycle !== null && job.lead_cycle < lead.cycle;
  if (earlier) {
    if (isClosedLeadStage(lead.funnel_stage)) return { ok: false, error: UNDECLINE_CLOSED_LEAD_MESSAGE };
    return { ok: true, carryToCycle: lead.cycle, consequence: "This quote joins the lead's current enquiry, and the lead will follow it again." };
  }
  return { ok: true, carryToCycle: null, consequence: "The lead will follow this quote again." };
}
