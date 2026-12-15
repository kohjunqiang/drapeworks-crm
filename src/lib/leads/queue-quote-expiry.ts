import { earliestExpiringQuote, engineQuoteInputs, type CurrentQuote } from "@/lib/leads/current-quotes";
import { deriveRecommendations } from "@/lib/leads/funnel-engine";
import type { FunnelEngineInput } from "@/lib/leads/funnel-types";
import type { SgDate } from "@/lib/leads/sg-date";
import { canExtendQuote, canOfferDecline, expiredQuoteHelp, type InvoiceFlags } from "@/lib/orders/extend";

export type QueueQuoteExpiryCandidate = {
  jobId: string;
  displayId: string;
  validUntil: SgDate | null;
  consultantId: string | null;
  message: string;
};

export type QueueQuoteExpiryAction = QueueQuoteExpiryCandidate & {
  canExtend: boolean;
  canDecline: boolean;
  help: string | null;
};

export function queueQuoteExpiryCandidate(
  lead: FunnelEngineInput,
  quotes: readonly CurrentQuote[],
  validDaysDefault: number,
  today: SgDate,
): QueueQuoteExpiryCandidate | null {
  const recommendation = deriveRecommendations({ ...lead, ...engineQuoteInputs(quotes, validDaysDefault) }, today)
    .find(item => item.code === "quote-expired");
  if (!recommendation?.job) return null;
  const quote = earliestExpiringQuote(quotes);
  if (!quote || quote.id !== recommendation.job.id) return null;
  return {
    jobId: quote.id,
    displayId: quote.displayId,
    validUntil: quote.validUntil,
    consultantId: quote.consultantId,
    message: recommendation.message,
  };
}

export function queueQuoteExpiryAction(
  candidate: QueueQuoteExpiryCandidate,
  viewer: { role: string; userId: string },
  flags: InvoiceFlags | null | undefined,
  ownerName: string | null,
): QueueQuoteExpiryAction {
  const job = {
    consultant_id: candidate.consultantId,
    stage: "quote",
    is_draft: false,
    current_status: "quotation_sent",
    declined_at: null,
  };
  return {
    ...candidate,
    canExtend: canExtendQuote(viewer.role, viewer.userId, job, flags),
    canDecline: canOfferDecline(viewer.role, viewer.userId, job, flags),
    help: expiredQuoteHelp(viewer.role, viewer.userId, job, flags, ownerName),
  };
}
