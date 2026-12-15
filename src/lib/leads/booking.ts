import type { FunnelStage } from "./funnel-types";
import { isClosedLeadStage } from "./priority";

export const EARLIER_ENQUIRY_VISIT_GUIDANCE = "Earlier enquiry visit — cancel it or mark it no-show before booking this enquiry. Resolving it will not change this enquiry.";
export const EARLIER_SCHEDULED_BOOKING_REFUSAL = "An earlier enquiry visit is still scheduled. Use its appointment card to cancel it or mark it no-show before booking this enquiry.";

export function bookingBlockedReason(lead: {
  funnel_stage: FunnelStage;
  is_archived?: boolean | null;
}): string | null {
  if (lead.is_archived) return "This lead is archived and cannot be booked.";
  if (isClosedLeadStage(lead.funnel_stage)) {
    return `This lead is closed (${lead.funnel_stage}). Reopen it before booking an appointment.`;
  }
  return null;
}
