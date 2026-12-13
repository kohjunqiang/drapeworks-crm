import { PriorityBreakdown } from "@/components/leads/priority";
import Link from "next/link";
import { notFound } from "next/navigation";
import { sql } from "kysely";

import { AppointmentCard } from "@/components/leads/appointment-card";
import { FollowUpLabel } from "@/components/leads/follow-up-label";
import { LeadDetailPanels } from "@/components/leads/lead-detail-panels";
import { RecommendationBanner } from "@/components/leads/phase16-forms";
import { requireRole } from "@/lib/auth/require-role";
import { isCalendarConfigured } from "@/lib/calendar/google";
import { db } from "@/lib/db/kysely";
import { deriveLead } from "@/lib/leads/funnel-engine";
import { leadFollowUpLabel } from "@/lib/leads/follow-up";
import { loadPastCustomers } from "@/lib/customers/past-customer";
import { LeadCustomerMarkers } from "@/components/customers/lead-customer-markers";
import { todayInSingapore, toSgDate, type SgDate } from "@/lib/leads/sg-date";

export const dynamic = "force-dynamic";

export default async function Page({ params, searchParams }: { params: Promise<{ leadId: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  await requireRole(["consultant", "admin"]);
  const id = (await params).leadId;
  // A freshly created lead lands here via ?created=1 — its back link goes to
  // All Leads with the row pinned, since a lead created straight into a closed
  // stage would be filtered out of the Active Queue.
  const justCreated = (await searchParams).created === "1";
  const lead = await db.selectFrom("leads").selectAll().select([
    sql<string | null>`next_action_date::text`.as("next_action_date_text"),
    sql<string | null>`move_in_date::text`.as("move_in_date_text"),
  ]).where("id", "=", id).executeTakeFirst();
  if (!lead) notFound();
  const profiles = await db.selectFrom("profiles").select(["id", "full_name", "is_presales_owner", "role", "is_active"]).execute();
  const presales = profiles.find(profile => profile.is_presales_owner)?.id ?? null;
  const names = new Map(profiles.map(profile => [profile.id, profile.full_name ?? "Unnamed"]));
  const derived = deriveLead({ ...lead, next_action_date: lead.next_action_date_text as SgDate | null, move_in_date: lead.move_in_date_text as SgDate | null, quotation_sent_at: lead.quotation_sent_at ? toSgDate(new Date(lead.quotation_sent_at)) : null }, todayInSingapore(), presales);
  const interactions = await db.selectFrom("lead_interactions").leftJoin("profiles", "profiles.id", "lead_interactions.created_by").select(["lead_interactions.id", "occurred_at", "direction", "interaction_type", "note", "profiles.full_name"]).where("lead_id", "=", id).orderBy("occurred_at", "desc").execute();
  const appointment = await db.selectFrom("appointments")
    .leftJoin("orders", join => join
      .onRef("orders.lead_id", "=", "appointments.lead_id")
      .on("orders.is_draft", "=", true))
    .leftJoin("appointment_estimates as estimate", join => join
      .onRef("estimate.appointment_id", "=", "appointments.id")
      .on("estimate.archived_at", "is", null))
    .leftJoin("profiles as estimate_updater", "estimate_updater.id", "estimate.updated_by")
    .selectAll("appointments")
    .select([
      "orders.id as draft_order_id",
      "estimate.final_price_cents as estimate_final_price_cents",
      "estimate.updated_at as estimate_updated_at",
      "estimate_updater.full_name as estimate_updated_by_name",
    ])
    .where("appointments.lead_id", "=", id)
    .orderBy("appointments.created_at", "desc")
    .executeTakeFirst();
  const appointmentEstimate = appointment?.estimate_final_price_cents != null ? {
    finalPriceCents: appointment.estimate_final_price_cents,
    updatedAt: appointment.estimate_updated_at!,
    updatedByName: appointment.estimate_updated_by_name ?? "Unknown",
  } : null;
  // Separate from the appointment card query above: the label counts days
  // from the latest ATTENDED consultation, whatever the newest appointment's
  // status is.
  const lastCompleted = await db.selectFrom("appointments")
    .select(sql<Date | null>`max(scheduled_at)`.as("last_at"))
    .where("lead_id", "=", id)
    .where("status", "=", "completed")
    .executeTakeFirst();
  // Phase 18A: Past customer badge (computed) and the link to the customer page.
  const pastCustomer = (await loadPastCustomers(db, [lead.id])).has(lead.id);
  // The booking picker starts on the lead's own customer (not "create new").
  const leadCustomer = lead.customer_id
    ? await db.selectFrom("customers").select(["id", "name", "mobile", "telegram_chat_id"])
        .where("id", "=", lead.customer_id).where("merged_into_id", "is", null).executeTakeFirst() ?? null
    : null;
  const followUpLabel = leadFollowUpLabel({ funnelStage: lead.funnel_stage, isArchived: lead.is_archived, lastCompletedAt: lastCompleted?.last_at ?? null, today: todayInSingapore() });
  const consultants = profiles.filter(profile => profile.is_active && (profile.role === "consultant" || profile.role === "admin")).map(profile => ({ id: profile.id, full_name: profile.full_name }));
  const stats = [["Status", lead.lead_status], ["Action", derived.actionRequired], ["Due", derived.dueStatus], ["Funnel readiness", derived.buyingReadiness ?? "—"], ["Owner", derived.currentOwnerId ? names.get(derived.currentOwnerId) ?? "Unknown" : "Unassigned"], ["Follow-ups", String(lead.unanswered_followups)]];

  return <main className="mx-auto max-w-5xl px-4 py-6 sm:px-6 sm:py-8">
    <Link
      href={justCreated ? `/leads?view=all&created=${id}` : "/leads?view=work"}
      className="mb-4 inline-flex text-sm font-medium text-slate-500 hover:text-slate-900"
    >{justCreated ? "← Back to All Leads" : "← Back to Active Queue"}</Link>
    <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between"><div className="min-w-0"><h1 className="break-words text-2xl font-bold">{lead.name}</h1><p className="text-slate-500">{lead.lead_ref} · {lead.mobile ?? "No mobile"}</p><FollowUpLabel label={followUpLabel}/><LeadCustomerMarkers customerId={lead.customer_id} pastCustomer={pastCustomer}/></div><Link href={`/leads/${id}/edit`} className="inline-flex h-10 w-fit shrink-0 items-center justify-center rounded-lg border border-slate-200 bg-white px-4 text-sm font-medium text-slate-700 shadow-sm hover:bg-slate-50">Edit details</Link></div>
    <div className="mb-5 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">{stats.map(([label, value]) => <div className="rounded-xl border border-slate-200 bg-white p-3 shadow-sm" key={label}><div className="text-xs font-medium text-slate-500">{label}</div><div className="mt-1 break-words text-sm font-semibold text-slate-900">{value}</div></div>)}</div>
    <PriorityBreakdown lead={lead}/>
    {derived.recommendations.length > 0 && <div className="mb-4 space-y-2">{derived.recommendations.map(recommendation => <RecommendationBanner key={recommendation.code} leadId={id} recommendation={recommendation}/>)}</div>}
    <LeadDetailPanels lead={lead} leadCustomer={leadCustomer} consultants={consultants} hasScheduledAppointment={appointment?.status === "scheduled"} appointmentCard={appointment ? <AppointmentCard key={`${appointment.id}-${new Date(appointment.updated_at).toISOString()}`} appointment={appointment} estimate={appointmentEstimate} calendarConfigured={isCalendarConfigured()}/> : null}/>
    <section className="mb-4 rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:p-6"><h2 className="mb-4 font-semibold">Timeline</h2>{interactions.length === 0 ? <p className="text-sm text-slate-500">No activity recorded yet.</p> : <div className="space-y-4">{interactions.map(interaction => <div key={interaction.id} className="border-l-2 border-slate-200 pl-3"><div className="text-sm font-medium">{interaction.interaction_type} {interaction.direction && `· ${interaction.direction}`}</div><div className="text-xs text-slate-500">{new Date(interaction.occurred_at).toLocaleString("en-SG")} · {interaction.full_name ?? "System"}</div>{interaction.note && <p className="mt-1 whitespace-pre-wrap text-sm">{interaction.note}</p>}</div>)}</div>}</section>
    <section className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm"><h2 className="font-semibold">Interaction summary</h2><p className="mt-2 whitespace-pre-wrap text-sm text-slate-700">{lead.interaction_summary ?? "No summary yet."}</p></section>
  </main>;
}
