// Phase 18 §B Reopen: pure rules shared by the dialog (consequence line,
// inline validation) and the server action (the authority). No database or
// server-only imports, so it is unit-tested directly and bundled client-side.

import type { LeadClosureReason } from "@/lib/db/schema";
import { jobBand, type BandJob } from "./job-band";

export const REOPENABLE_STAGES = ["Won", "Lost", "Not Qualified"] as const;

export const REOPEN_NOT_CLOSED_MESSAGE =
  "Only a Won, Lost or Not Qualified enquiry can be reopened. An open lead continues its current enquiry.";
export const REOPEN_UNAVAILABLE_MESSAGE = "This lead is no longer available.";
export const REOPEN_STALE_MESSAGE = "This lead changed since you opened it. Reload the page before saving.";
export const REOPEN_CHOICE_MISSING_MESSAGE = "Choose Carry or Decline for every open quote from the last enquiry.";
export const REOPEN_CHOICE_STALE_MESSAGE = "The quotes on this lead changed. Close and reopen the dialog.";

export type ReopenLead = {
  funnel_stage: string;
  lead_status: string;
  is_archived: boolean;
  merged_into_lead_id: string | null;
  cycle: number;
};

export type ReopenJob = BandJob & {
  lead_cycle: number | null;
  is_draft: boolean;
};

export type ReopenChoice =
  | { order_id: string; choice: "carry" }
  | { order_id: string; choice: "decline"; reason: LeadClosureReason };

/** Why this lead cannot be reopened, or null. Unresponsive is open (Phase 16). */
export function reopenRefusal(lead: ReopenLead | null | undefined): string | null {
  if (!lead || lead.is_archived || lead.merged_into_lead_id) return REOPEN_UNAVAILABLE_MESSAGE;
  if (!(REOPENABLE_STAGES as readonly string[]).includes(lead.funnel_stage)) return REOPEN_NOT_CLOSED_MESSAGE;
  return null;
}

export function canReopen(lead: ReopenLead | null | undefined): boolean {
  return reopenRefusal(lead) === null;
}

/** Live (not declined) non-draft quote-stage jobs of the enquiry being closed. */
export function liveOldQuotes(lead: Pick<ReopenLead, "cycle">, jobs: readonly ReopenJob[]): ReopenJob[] {
  return jobs.filter((job) => !job.is_draft && job.stage === "quote" && job.lead_cycle === lead.cycle);
}

/** Declined jobs of the enquiry being closed; each may be brought back. */
export function declinedOldQuotes(lead: Pick<ReopenLead, "cycle">, jobs: readonly ReopenJob[]): ReopenJob[] {
  return jobs.filter((job) => !job.is_draft && job.stage === "declined" && job.lead_cycle === lead.cycle);
}

export type ReopenPlan =
  | {
      ok: true;
      newCycle: number;
      carry: string[];
      decline: { orderId: string; reason: LeadClosureReason }[];
      bringBack: string[];
      consequence: string;
    }
  | { ok: false; error: string; missing?: string[] };

/**
 * The consequence line (UI item 9): with nothing carried the new enquiry
 * starts at Qualify Lead, due today; otherwise the lead follows the carried
 * or brought-back quote at once.
 */
export function reopenConsequence(followed: readonly BandJob[]): string {
  const band = jobBand(followed.map((job) => ({ ...job, stage: job.stage === "declined" ? "quote" : job.stage })));
  if (band.kind === "none") return "Starts at Qualify Lead, due today.";
  const target = band.kind === "order" ? "Won" : band.kind === "sent" ? "Decision Pending" : "Send Quotation";
  return `Moves to ${target} — follows ${band.job.display_id}.`;
}

/**
 * Validates the dialog's choices against the lead's jobs: every live quote of
 * the closing enquiry is either carried or declined (nothing is orphaned,
 * scenario 16); only declined jobs of that enquiry can be brought back.
 */
export function planReopen(
  lead: ReopenLead,
  jobs: readonly ReopenJob[],
  choices: readonly ReopenChoice[],
  bringBack: readonly string[],
): ReopenPlan {
  const refusal = reopenRefusal(lead);
  if (refusal) return { ok: false, error: refusal };
  const live = liveOldQuotes(lead, jobs);
  const declined = declinedOldQuotes(lead, jobs);
  const liveIds = new Set(live.map((job) => job.id));
  const declinedIds = new Set(declined.map((job) => job.id));
  const seen = new Set<string>();
  for (const choice of choices) {
    if (!liveIds.has(choice.order_id) || seen.has(choice.order_id)) return { ok: false, error: REOPEN_CHOICE_STALE_MESSAGE };
    seen.add(choice.order_id);
  }
  const missing = live.filter((job) => !seen.has(job.id)).map((job) => job.id);
  if (missing.length) return { ok: false, error: REOPEN_CHOICE_MISSING_MESSAGE, missing };
  const uniqueBack = [...new Set(bringBack)];
  if (uniqueBack.some((id) => !declinedIds.has(id))) return { ok: false, error: REOPEN_CHOICE_STALE_MESSAGE };

  const carry = choices.filter((choice) => choice.choice === "carry").map((choice) => choice.order_id);
  const decline = choices.flatMap((choice) => choice.choice === "decline" ? [{ orderId: choice.order_id, reason: choice.reason }] : []);
  const followedIds = new Set([...carry, ...uniqueBack]);
  const followed = jobs.filter((job) => followedIds.has(job.id));
  return {
    ok: true,
    newCycle: lead.cycle + 1,
    carry,
    decline,
    bringBack: uniqueBack,
    consequence: reopenConsequence(followed),
  };
}

/** The closed-lead strip copy (UI 9 / G): steers to Reopen. */
export function closedLeadStripText(lead: { funnel_stage: string; closure_reason: string | null }): string {
  const reason = lead.funnel_stage !== "Won" && lead.closure_reason ? ` · ${lead.closure_reason}` : "";
  return `This enquiry is closed — ${lead.funnel_stage}${reason}. Reopen it to start a new enquiry for this customer.`;
}
