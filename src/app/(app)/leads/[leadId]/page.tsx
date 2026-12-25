import { PriorityBreakdown } from "@/components/leads/priority";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { sql } from "kysely";

import { AppointmentCard } from "@/components/leads/appointment-card";
import { FollowUpLabel } from "@/components/leads/follow-up-label";
import { HeaderBookButton } from "@/components/leads/header-book-button";
import { LeadDetailPanels } from "@/components/leads/lead-detail-panels";
import { RecommendationBanner } from "@/components/leads/phase16-forms";
import { requireRole } from "@/lib/auth/require-role";
import { isCalendarConfigured } from "@/lib/calendar/google";
import { db } from "@/lib/db/kysely";
import { survivorLeadId } from "@/lib/leads/live-lead";
import { followedJobFor, jobBand, loadCurrentCycleJobs } from "@/lib/leads/job-band";
import { estimateForAppointment, loadLeadAppointmentCards } from "@/lib/leads/appointment-cards";
import { deriveLead } from "@/lib/leads/funnel-engine";
import { leadFollowUpLabel, loadLastCompletedAppointments } from "@/lib/leads/follow-up";
import { loadPastCustomers } from "@/lib/customers/past-customer";
import { LeadCustomerMarkers } from "@/components/customers/lead-customer-markers";
import { todayInSingapore, type SgDate } from "@/lib/leads/sg-date";
import { engineQuoteInputs, leadCurrentQuotes, leadValueCents, loadQuoteValidDaysDefault, sentQuotesTotalCents } from "@/lib/leads/current-quotes";
import { buildEarlierEnquiries, enquiryDateRange, loadLeadJobs } from "@/lib/leads/enquiries";
import { withLeadValue } from "@/lib/leads/priority";
import { canExtendQuote, canOfferDecline, expiredQuoteHelp, loadInvoiceFlags } from "@/lib/orders/extend";
import { StatusBadge } from "@/components/orders/status-badge";
import { formatSGD } from "@/lib/money";
import type { FulfilmentStatus } from "@/lib/db/schema";
import type { EnquiryJobRow } from "@/components/leads/this-enquiry";
import { EarlierQuoteNotes } from "@/components/leads/earlier-quote-notes";
import { loadEarlierQuoteNotes } from "@/lib/leads/legacy-quotes";
import { bookingBlockedReason, EARLIER_ENQUIRY_VISIT_GUIDANCE } from "@/lib/leads/booking";

export const dynamic = "force-dynamic";

export default async function Page({ params, searchParams }: { params: Promise<{ leadId: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const session = await requireRole(["consultant", "admin"]);
  const id = (await params).leadId;
  // A freshly created lead lands here via ?created=1 — its back link goes to
  // All Leads with the row pinned, since a lead created straight into a closed
  // stage would be filtered out of the Active Queue.
  const justCreated = (await searchParams).created === "1";
  // Phase 18D: the customer is the lead's identity, so its name, mobile and
  // Telegram chat replace the retiring leads copies (header, panels, booking).
  const leadRow = await db.selectFrom("leads")
    .innerJoin("customers", "customers.id", "leads.customer_id")
    .selectAll("leads")
    .select([
      "customers.name as customer_name",
      "customers.mobile as customer_mobile",
      "customers.telegram_chat_id as customer_telegram_chat_id",
      sql<string | null>`leads.next_action_date::text`.as("next_action_date_text"),
      sql<string | null>`leads.move_in_date::text`.as("move_in_date_text"),
    ])
    .where("leads.id", "=", id)
    .executeTakeFirst();
  if (!leadRow) notFound();
  const { customer_name, customer_mobile, customer_telegram_chat_id, ...leadFields } = leadRow;
  const lead = { ...leadFields, name: customer_name, mobile: customer_mobile, telegram_chat_id: customer_telegram_chat_id };
  // Phase 18: a merged-away lead is an earlier cycle of its survivor.
  if (lead.merged_into_lead_id) {
    const survivor = await survivorLeadId(db, lead.merged_into_lead_id);
    if (!survivor) notFound();
    redirect(`/leads/${survivor}`);
  }
  const profiles = await db.selectFrom("profiles").select(["id", "full_name", "is_presales_owner", "role", "is_active"]).execute();
  const presales = profiles.find(profile => profile.is_presales_owner)?.id ?? null;
  const names = new Map(profiles.map(profile => [profile.id, profile.full_name ?? "Unnamed"]));
  // Phase 18 §E: quote inputs come from the current enquiry's quotes.
  const validDays = await loadQuoteValidDaysDefault(db);
  const currentQuotes = await leadCurrentQuotes(db, id, validDays);
  const derived = deriveLead({ ...lead, next_action_date: lead.next_action_date_text as SgDate | null, move_in_date: lead.move_in_date_text as SgDate | null, ...engineQuoteInputs(currentQuotes, validDays) }, todayInSingapore(), presales);
  const priorityLead = withLeadValue(lead, leadValueCents(currentQuotes, lead.estimated_value_cents), currentQuotes.some(quote => quote.status === "sent"));
  const allInteractions = await db.selectFrom("lead_interactions").leftJoin("profiles", "profiles.id", "lead_interactions.created_by").select(["lead_interactions.id", "lead_interactions.cycle", "occurred_at", "direction", "interaction_type", "note", "profiles.full_name"]).where("lead_id", "=", id).orderBy("occurred_at", "desc").execute();
  // Phase 18 §B: the main timeline is the current enquiry; earlier ones are collapsed below.
  const interactions = allInteractions.filter(item => (item.cycle ?? 1) === lead.cycle);
  const stageEvents = await db.selectFrom("lead_stage_events").select(["cycle", "kind", "from_stage", "to_stage", "changed_at", "note"]).where("lead_id", "=", id).orderBy("changed_at", "asc").execute();
  const leadJobs = await loadLeadJobs(db, id, validDays);
  const earlierEnquiries = buildEarlierEnquiries(lead.cycle, stageEvents, allInteractions, leadJobs);
  const reopenedMarker = stageEvents.filter(event => event.kind === "reopened" && event.cycle === lead.cycle).at(-1) ?? null;
  const enquiryJobRows = leadJobs.filter(job => job.cycle === lead.cycle);
  const invoiceFlags = await loadInvoiceFlags(db, enquiryJobRows.map(job => job.id));
  const role = session.profile.role;
  const enquiryJobs: EnquiryJobRow[] = enquiryJobRows.map(job => {
    const row = { consultant_id: job.consultantId, stage: job.stage, is_draft: false, current_status: job.currentStatus, declined_at: job.stage === "declined" ? job.createdAt : null };
    const flags = invoiceFlags.get(job.id);
    const expired = Boolean(job.validUntil && job.validUntil < todayInSingapore());
    return {
      id: job.id, displayId: job.displayId, stage: job.stage, currentStatus: job.currentStatus as FulfilmentStatus,
      totalCents: job.totalCents, sentAt: job.sentAt, validUntil: job.validUntil,
      expired,
      canDecline: canOfferDecline(role, session.user.id, row, flags),
      canExtend: canExtendQuote(role, session.user.id, row, flags),
      invoiced: Boolean(flags?.invoiced || flags?.inFlight),
      // PM 2: who can act on an expired quote this viewer cannot Extend.
      expiredHelp: expired && job.stage === "quote"
        ? expiredQuoteHelp(role, session.user.id, row, flags, job.consultantId ? names.get(job.consultantId) ?? null : null)
        : null,
    };
  });
  const expiredJob = derived.recommendations.find(item => item.code === "quote-expired")?.job;
  const expiredRow = expiredJob ? enquiryJobs.find(job => job.id === expiredJob.id) : undefined;
  const { current: appointment, earlierScheduled } = await loadLeadAppointmentCards(db, id, lead.cycle);
  // Separate from the appointment card query above: the label counts days
  // from the latest ATTENDED consultation in this enquiry, whatever the newest
  // appointment's status is.
  const lastCompletedAt = (await loadLastCompletedAppointments(db, [id])).get(id) ?? null;
  // Phase 18A: Past customer badge (computed) and the link to the customer page.
  const pastCustomer = (await loadPastCustomers(db, [lead.id])).has(lead.id);
  // Phase 18 §D: the job the lead's stage follows, if any.
  const followedJob = followedJobFor(jobBand(await loadCurrentCycleJobs(db, lead.id)));
  // The booking picker starts on the lead's own customer (not "create new").
  const leadCustomer = lead.customer_id
    ? await db.selectFrom("customers").select(["id", "name", "mobile", "telegram_chat_id"])
        .where("id", "=", lead.customer_id).where("merged_into_id", "is", null).executeTakeFirst() ?? null
    : null;
  // PM 1: the imported quote text (this lead's and any lead merged into it).
  const earlierQuoteNotes = await loadEarlierQuoteNotes(db, id);
  const followUpLabel = leadFollowUpLabel({ funnelStage: lead.funnel_stage, isArchived: lead.is_archived, lastCompletedAt, today: todayInSingapore() });
  const consultants = profiles.filter(profile => profile.is_active && (profile.role === "consultant" || profile.role === "admin")).map(profile => ({ id: profile.id, full_name: profile.full_name }));
  const stats = [["Status", lead.lead_status], ["Action", derived.actionRequired], ["Due", derived.dueStatus], ["Funnel readiness", derived.buyingReadiness ?? "—"], ["Owner", derived.currentOwnerId ? names.get(derived.currentOwnerId) ?? "Unknown" : "Unassigned"], ["Follow-ups", String(lead.unanswered_followups)]];
  const visibleAppointments = [
    ...(appointment ? [{ row: appointment, earlier: false as const }] : []),
    ...earlierScheduled.map(row => ({ row, earlier: true as const })),
  ];
  // The header shortcut appears only when the Appointment section offers booking.
  const canBook = bookingBlockedReason(lead) === null && appointment?.status !== "scheduled" && earlierScheduled.length === 0;
  const calendarConfigured = isCalendarConfigured();
  const appointmentCards = visibleAppointments.length ? <>
    {visibleAppointments.map(({ row, earlier }, index) => (
      <div key={`${row.id}-${new Date(row.updated_at).toISOString()}`} className={index > 0 ? "mt-3" : undefined}>
        {earlier ? <p className="mb-2 text-xs font-medium text-amber-700">{EARLIER_ENQUIRY_VISIT_GUIDANCE}</p> : null}
        <AppointmentCard appointment={row} estimate={estimateForAppointment(row)} calendarConfigured={calendarConfigured} allowStartConsultation={!earlier}/>
      </div>
    ))}
  </> : null;

  return <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6 sm:py-8">
    <Link
      href={justCreated ? `/leads?view=all&created=${id}` : "/leads?view=work"}
      className="mb-4 inline-flex text-sm font-medium text-slate-500 hover:text-slate-900"
    >{justCreated ? "← Back to All Leads" : "← Back to Active Queue"}</Link>
    <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between"><div className="min-w-0"><h1 className="break-words text-2xl font-bold">{lead.name}</h1><p className="text-slate-500">{lead.lead_ref} · {lead.mobile ?? "No mobile"}</p><FollowUpLabel label={followUpLabel}/><LeadCustomerMarkers customerId={lead.customer_id} pastCustomer={pastCustomer}/></div><div className="flex flex-wrap gap-2 sm:shrink-0"><Link href={`/leads/${id}/edit`} className="inline-flex h-11 shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white px-4 text-sm font-medium text-slate-700 shadow-sm hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-600 sm:h-10">Edit details</Link>{canBook ? <HeaderBookButton/> : null}</div></div>
    <div className="mb-5 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">{stats.map(([label, value]) => <div className="rounded-xl border border-slate-200 bg-white p-3 shadow-sm" key={label}><div className="text-xs font-medium text-slate-500">{label}</div><div className="mt-1 break-words text-sm font-semibold text-slate-900">{value}</div></div>)}</div>
    {derived.recommendations.length > 0 && <div className="mb-4 space-y-2">{derived.recommendations.map(recommendation => <RecommendationBanner key={recommendation.code} leadId={id} recommendation={recommendation} canExtend={expiredRow?.canExtend ?? false} canDecline={expiredRow?.canDecline ?? false} help={expiredRow?.expiredHelp ?? null}/>)}</div>}
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-3 lg:gap-6">
      <div className="min-w-0 lg:col-span-2"><LeadDetailPanels lead={lead} followedJob={followedJob} enquiryJobs={enquiryJobs} estimatedValueCents={lead.estimated_value_cents} sentQuotesCents={sentQuotesTotalCents(currentQuotes)} leadCustomer={leadCustomer} consultants={consultants} hasScheduledAppointment={appointment?.status === "scheduled"} hasEarlierScheduledAppointment={earlierScheduled.length > 0} appointmentCard={appointmentCards}/></div>
      <div className="flex min-w-0 flex-col">
        <section id="lead-timeline" className="mb-4 scroll-mt-6 rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:p-6"><h2 className="mb-4 font-semibold">Timeline</h2>{interactions.length === 0 && !reopenedMarker ? <p className="text-sm text-slate-500">No activity recorded yet.</p> : <div className="space-y-4">{interactions.map(interaction => <div key={interaction.id} className="border-l-2 border-slate-200 pl-3"><div className="text-sm font-medium">{interaction.interaction_type} {interaction.direction && `· ${interaction.direction}`}</div><div className="text-xs text-slate-500">{new Date(interaction.occurred_at).toLocaleString("en-SG")} · {interaction.full_name ?? "System"}</div>{interaction.note && <p className="mt-1 whitespace-pre-wrap text-sm">{interaction.note}</p>}</div>)}{reopenedMarker ? <div className="border-l-2 border-teal-300 pl-3"><div className="text-sm font-medium">Reopened — new enquiry</div><div className="text-xs text-slate-500">{new Date(reopenedMarker.changed_at).toLocaleString("en-SG")} · last enquiry ended {reopenedMarker.to_stage}</div>{reopenedMarker.note ? <p className="mt-1 whitespace-pre-wrap text-sm">{reopenedMarker.note}</p> : null}</div> : null}</div>}</section>
        <div className="lg:order-first"><PriorityBreakdown lead={priorityLead} sideColumn/></div>
        <section className="mb-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm"><h2 className="font-semibold">Interaction summary</h2><p className="mt-2 whitespace-pre-wrap text-sm text-slate-700">{lead.interaction_summary ?? "No summary yet."}</p></section>
        {earlierEnquiries.length > 0 && <section aria-label="Earlier enquiries" className="mb-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:p-6"><h2 className="mb-3 font-semibold">Earlier enquiries</h2><div className="space-y-2">{earlierEnquiries.map(enquiry => <details key={enquiry.cycle} className="rounded-lg border border-slate-200 bg-slate-50/60"><summary className="flex min-h-11 cursor-pointer items-center px-4 py-2 text-sm font-medium text-slate-700">Enquiry {enquiry.cycle} · {enquiryDateRange(enquiry.from, enquiry.to)}{enquiry.ended ? ` · ${enquiry.ended}` : ""}</summary><div className="space-y-3 border-t border-slate-200 p-4 text-sm">{enquiry.jobs.length ? <ul className="space-y-1">{enquiry.jobs.map(job => <li key={job.id} className="flex flex-wrap items-center gap-2"><Link href={`/orders/${job.id}`} className="inline-flex min-h-11 items-center font-mono text-teal-700 underline underline-offset-2 sm:min-h-0">{job.displayId}</Link><StatusBadge status={job.currentStatus as FulfilmentStatus} declined={job.stage === "declined"}/><span className="tabular-nums text-slate-600">{formatSGD(job.totalCents)}</span>{job.declinedReason ? <span className="text-xs text-slate-500">{job.declinedReason}</span> : null}</li>)}</ul> : <p className="text-slate-500">No quotes in this enquiry.</p>}{enquiry.note ? <p className="text-slate-600">{enquiry.note}</p> : null}{enquiry.interactions.length ? <div className="space-y-3">{enquiry.interactions.map(interaction => <div key={interaction.id} className="border-l-2 border-slate-200 pl-3"><div className="font-medium">{interaction.interaction_type} {interaction.direction && `· ${interaction.direction}`}</div><div className="text-xs text-slate-500">{new Date(interaction.occurred_at).toLocaleString("en-SG")} · {interaction.full_name ?? "System"}</div>{interaction.note && <p className="mt-1 whitespace-pre-wrap">{interaction.note}</p>}</div>)}</div> : <p className="text-slate-500">No interactions in this enquiry.</p>}</div></details>)}</div></section>}
        <EarlierQuoteNotes notes={earlierQuoteNotes}/>
      </div>
    </div>
  </main>;
}
