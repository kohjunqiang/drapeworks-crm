"use client";

import { useState, type ReactNode } from "react";

import { AppointmentBookingControl } from "@/components/leads/appointment-booking-control";
import type { LeadCustomer } from "@/components/leads/customer-picker";
import { LogUpdateForm } from "@/components/leads/phase16-forms";
import { ReopenDialog } from "@/components/leads/reopen-dialog";
import { ThisEnquiry, type EnquiryJobRow } from "@/components/leads/this-enquiry";
import { canReopen, closedLeadStripText } from "@/lib/leads/reopen";
import { bookingBlockedReason } from "@/lib/leads/booking";
import type { FunnelStage } from "@/lib/leads/funnel-types";
import type { FollowedJob } from "@/lib/leads/job-band";

// Booking a lead bumps its updated_at, and the refresh that follows would
// remount the keyed LogUpdateForm and drop a half-written update. Keeping the
// form's dirty state here lets the booking trigger warn before that happens —
// the same discard-confirmation convention MarkAsWonDialog already uses.
export function LeadDetailPanels({
  lead,
  leadCustomer = null,
  consultants,
  appointmentCard,
  hasScheduledAppointment,
  hasEarlierScheduledAppointment,
  followedJob = null,
  enquiryJobs = [],
  estimatedValueCents = null,
  sentQuotesCents = null,
}: {
  followedJob?: FollowedJob | null;
  enquiryJobs?: EnquiryJobRow[];
  estimatedValueCents?: number | null;
  sentQuotesCents?: number | null;
  lead: {
    id: string;
    name: string;
    mobile: string | null;
    telegram_chat_id?: string | null;
    development: string | null;
    funnel_stage: FunnelStage;
    lead_status?: string;
    merged_into_lead_id?: string | null;
    cycle?: number;
    is_archived: boolean;
    updated_at: Date | string;
    next_action_date_text?: string | null;
    closure_reason?: string | null;
    interaction_summary: string | null;
    action_detail: string | null;
  };
  leadCustomer?: LeadCustomer | null;
  consultants: { id: string; full_name: string | null }[];
  appointmentCard: ReactNode;
  hasScheduledAppointment: boolean;
  hasEarlierScheduledAppointment: boolean;
}) {
  const [logDirty, setLogDirty] = useState(false);
  const blocked = bookingBlockedReason(lead);
  // Phase 18 §B / UI items 9 and G: a closed enquiry gets a slate strip that
  // steers to Reopen (not for Unresponsive, archived or merged leads).
  const reopenable = canReopen({ funnel_stage: lead.funnel_stage, lead_status: lead.lead_status ?? "", is_archived: lead.is_archived, merged_into_lead_id: lead.merged_into_lead_id ?? null, cycle: lead.cycle ?? 1 });
  return <>
    {reopenable ? <div className="mb-4 flex flex-col gap-3 rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700 sm:flex-row sm:items-center sm:justify-between"><p>{closedLeadStripText({ funnel_stage: lead.funnel_stage, closure_reason: lead.closure_reason ?? null })}</p><ReopenDialog leadId={lead.id} beforeOpen={() => !logDirty || window.confirm("Reopening will discard the unsaved update. Continue?")} onReopened={() => setLogDirty(false)}/></div> : null}
    <ThisEnquiry jobs={enquiryJobs} estimatedValueCents={estimatedValueCents} sentQuotesCents={sentQuotesCents}/>
    <section id="appointment" className="mb-4 scroll-mt-6 rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:p-6"><h2 className="mb-4 font-semibold">Appointment</h2>{appointmentCard}{hasScheduledAppointment ? null : <AppointmentBookingControl blockedReason={blocked} hasEarlierScheduledAppointment={hasEarlierScheduledAppointment} className={appointmentCard ? "mt-3" : undefined} leadId={lead.id} leadName={lead.name} leadMobile={lead.mobile} leadCustomer={leadCustomer} leadHasTelegram={Boolean(lead.telegram_chat_id)} expectedUpdatedAt={new Date(lead.updated_at).toISOString()} development={lead.development} consultants={consultants} onBooked={() => setLogDirty(false)} beforeOpen={() => !logDirty || window.confirm("Booking this appointment will discard the unsaved update. Continue?")}/>}</section>
    <section className="mb-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:p-6"><div className="mb-4"><h2 className="font-semibold">Log update</h2><p className="mt-1 text-sm text-slate-500">Record what happened and set the next clear action.</p></div><LogUpdateForm key={new Date(lead.updated_at).toISOString()} lead={lead} followedJob={followedJob} onDirty={() => setLogDirty(true)} onSuccess={() => setLogDirty(false)} onWon={() => setLogDirty(false)}/></section>
  </>;
}
