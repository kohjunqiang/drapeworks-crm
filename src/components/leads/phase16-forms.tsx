"use client";

import { useState, useTransition, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import { DialogActionBar, FormActionBar } from "@/components/forms/form-action-bar";
import { PhoneInput } from "@/components/forms/phone-input";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { AppointmentCard } from "@/components/leads/appointment-card";
import { AppointmentBookingControl } from "@/components/leads/appointment-booking-control";
import { FollowUpLabel } from "@/components/leads/follow-up-label";
import { acceptRecommendation, archiveLead, createLead, getLeadModalData, dismissRecommendation, editLeadDetails, logLeadUpdate, quickEditLead } from "@/lib/actions/leads";
import { MarkAsWonDialog } from "@/components/leads/mark-as-won-dialog";
import { DeclineQuoteDialog } from "@/components/orders/decline-quote-dialog";
import type { DeclineCandidate } from "@/lib/actions/leads";
import type { FollowedJob } from "@/lib/leads/job-band";
import { CLOSURE_REASONS, CONTACT_CHANNELS, FUNNEL_STAGES, INTERACTION_TYPES, LEAD_DIRECTIONS, LEAD_OUTCOMES, LEAD_SOURCES, SELECTABLE_PRIMARY_PRODUCTS, type FunnelStage, type Recommendation } from "@/lib/leads/funnel-types";

import { BUYING_STAGES, ENGAGEMENT_QUALITIES, ENGAGEMENT_HELP, type PriorityInput } from "@/lib/leads/priority";
import { PriorityBreakdown } from "@/components/leads/priority";
import { bookingBlockedReason, EARLIER_ENQUIRY_VISIT_GUIDANCE } from "@/lib/leads/booking";
import { addDays } from "@/lib/leads/sg-date";
import { formatSGD } from "@/lib/money";
import { ReopenDialog } from "@/components/leads/reopen-dialog";
import { CustomerMatchPanel, type CustomerMatch } from "@/components/customers/customer-match-panel";
import { useRevealOnShow } from "@/components/customers/use-reveal-on-show";
import { LeadCustomerMarkers } from "@/components/customers/lead-customer-markers";

// Phase 18 §E / UI item 16: the lead holds an estimate only; while the current
// enquiry has live sent quotes, priority uses their sum instead.
export function estimatedValueHint(lead: PriorityInput): string | undefined {
  return lead.priority_value_from_quotes && lead.priority_value_cents != null
    ? `Priority uses the current quotes (${formatSGD(lead.priority_value_cents)})`
    : undefined;
}

function PriorityFields({ lead = {} }: { lead?: PriorityInput }) {
  return <fieldset className="space-y-3 rounded-xl border border-slate-200 p-4"><legend className="px-1 text-sm font-semibold">Lead Priority</legend><div className="grid gap-4 sm:grid-cols-2">
    <Field label="Renovation / Buying Stage" hint="Select the furthest stage reached. This is not cumulative and is not changed automatically by the move-in date."><Select name="renovation_buying_stage" defaultValue={lead.renovation_buying_stage}><option value="">Not assessed</option>{options(BUYING_STAGES)}</Select></Field>
    <Field label="Engagement Quality" hint="Your judgement of the conversation quality."><Select name="engagement_quality" defaultValue={lead.engagement_quality}><option value="">Not assessed</option>{options(ENGAGEMENT_QUALITIES)}</Select></Field>
    <Field label="Estimated value (SGD)" hint={estimatedValueHint(lead)}><Input name="estimated_value_sgd" type="number" min="0" max="1000000" step="0.01" defaultValue={lead.estimated_value_cents == null ? "" : lead.estimated_value_cents / 100}/></Field>
  </div><details className="text-xs text-slate-600"><summary className="cursor-pointer py-2">Engagement definitions</summary>{ENGAGEMENT_QUALITIES.map(value => <p key={value} className="mt-2"><strong>{value}:</strong> {ENGAGEMENT_HELP[value]}</p>)}</details><p className="text-xs text-slate-500">All three inputs are needed. Scores update when you save; blank fields remain Pending.</p></fieldset>;
}

const controlClass = "h-10 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm outline-none transition focus:border-teal-500 focus:ring-2 focus:ring-teal-100";
const phoneControlClass = "h-11 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm outline-none transition focus:border-teal-500 focus:ring-2 focus:ring-teal-100";
const Select = ({ name, defaultValue, children, required = false, onChange }: { name: string; defaultValue?: string | null; children: ReactNode; required?: boolean; onChange?: (value: string) => void }) => <select name={name} defaultValue={defaultValue ?? ""} required={required} onChange={onChange ? event => onChange(event.target.value) : undefined} className={controlClass}>{children}</select>;
const Field = ({ label, hint, children, className = "" }: { label: string; hint?: string; children: ReactNode; className?: string }) => <label className={`block min-w-0 ${className}`}><span className="mb-1.5 block text-sm font-medium text-slate-700">{label}</span>{children}{hint && <span className="mt-1 block text-xs text-slate-500">{hint}</span>}</label>;
const options = (values: readonly string[]) => <>{values.map(value => <option key={value} value={value}>{value === "Curtains / Blinds" ? "Curtains & Blinds" : value}</option>)}</>;
const stageOptions = (_current: FunnelStage) => <>{FUNNEL_STAGES.map(value => <option key={value} value={value}>{value}</option>)}</>;
const WON_HINT = "Won can be selected here for a deal closed outside the CRM. A quote's lead becomes Won when an admin records its deposit.";
// Phase 18 §D (UI item 11): while a live job exists the stage follows it.
const stageHint = (job: FollowedJob | null | undefined) => job ? `Follows ${job.kind} ${job.displayId}` : WON_HINT;
// A native date input only ever yields "" or a complete YYYY-MM-DD, but guard
// anyway — addDays on a partial value would produce an invalid Date and throw.
const nextAfterInitiated = (initiated: string) => /^\d{4}-\d{2}-\d{2}$/.test(initiated) ? addDays(initiated, 1) : "";

type SubmitCollision = CustomerMatch;

type SubmitConflict = { leadId: string; leadRef: string; reopen?: boolean };
type StageRefusal = { error: string; job: FollowedJob };
// Inputs that identify the customer. Editing one makes a shown match stale.
const CONTACT_INPUT_NAMES = new Set(["name", "mobile", "telegram_chat_id"]);
const isContactInput = (target: EventTarget | null) => target instanceof Element
  && (CONTACT_INPUT_NAMES.has(target.getAttribute("name") ?? "") || Boolean(target.closest("[data-contact-input]")));
function useSubmit<Success extends { ok: true }>(action: (value: Record<string, FormDataEntryValue>) => Promise<Success | { ok: false; error: string; collision?: SubmitCollision; conflict?: SubmitConflict; job?: FollowedJob; reopen?: { leadId: string } }>, onSuccess?: (result: Success) => void | Promise<void>, successMessage = "Saved") {
  const [pending, start] = useTransition();
  const [collision, setCollision] = useState<SubmitCollision | null>(null);
  const [conflict, setConflict] = useState<{ error: string; lead: SubmitConflict } | null>(null);
  const [stageRefusal, setStageRefusal] = useState<StageRefusal | null>(null);
  const router = useRouter();
  return {
    pending, collision, conflict, stageRefusal,
    /** Call from the form's onChange: a contact edit clears a stale match. */
    contactChanged: (target: EventTarget | null) => { if (isContactInput(target)) { setCollision(null); setConflict(null); } },
    // The confirmed Link target is passed explicitly (never held in a hidden
    // field), so only the Link button itself can send it.
    submit: (form: HTMLFormElement, linkCustomerId?: string) => start(async () => {
      try {
        const values = Object.fromEntries(new FormData(form));
        if (linkCustomerId) values.link_customer_id = linkCustomerId;
        const result = await action(values);
        if (!result.ok) { setCollision(result.collision ?? null); setConflict(result.conflict ? { error: result.error, lead: { ...result.conflict, reopen: Boolean(result.reopen) } } : null); setStageRefusal(result.job ? { error: result.error, job: result.job } : null); toast.error(result.error); return; }
        setCollision(null); setConflict(null); setStageRefusal(null);
        toast.success("savedAs" in result && result.savedAs ? `${successMessage} — saved as ${result.savedAs}` : successMessage);
        await onSuccess?.(result); router.refresh();
      } catch { toast.error("Save failed. Please try again."); }
    }),
  };
}

// Phase 18 (PM S8): a closed lead is offered Reopen, never duplicated. The
// dialog works on the existing lead; cancelling it creates nothing.
function ConflictNotice({ conflict, onReopened }: { conflict: { error: string; lead: SubmitConflict }; onReopened?: (leadId: string) => void }) {
  const ref = useRevealOnShow<HTMLDivElement>(conflict);
  return <div ref={ref} role="alert" tabIndex={-1} className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 outline-none focus-visible:ring-2 focus-visible:ring-amber-300"><p>{conflict.error}</p><div className="mt-1 flex flex-wrap items-center gap-3">{conflict.lead.reopen ? <ReopenDialog leadId={conflict.lead.leadId} onReopened={() => onReopened?.(conflict.lead.leadId)}/> : null}<Link href={`/leads/${conflict.lead.leadId}`} className="inline-flex min-h-11 items-center font-medium text-teal-700 underline underline-offset-2 hover:text-teal-800 sm:min-h-0">Open lead {conflict.lead.leadRef}</Link></div></div>;
}

// Phase 18 §D (UI item 11): the stage refusal sits beside the Funnel stage
// field (ConflictNotice pattern) with a link to the job the lead follows.
function StageRefusalNotice({ refusal }: { refusal: StageRefusal }) {
  const ref = useRevealOnShow<HTMLDivElement>(refusal);
  return <div ref={ref} role="alert" tabIndex={-1} className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 outline-none focus-visible:ring-2 focus-visible:ring-amber-300 sm:col-span-2"><p>{refusal.error}</p><Link href={`/orders/${refusal.job.id}`} className="mt-1 inline-flex min-h-11 items-center font-medium text-teal-700 underline underline-offset-2 hover:text-teal-800 sm:min-h-0">Open {refusal.job.kind} {refusal.job.displayId}</Link></div>;
}

export function QuickEditLead({ lead: initialLead, consultants, fullWidth = false, trigger = "edit" }: { lead: { inbound_outbound?: string | null; created_date_text?: string; initiated_date_text?: string | null; last_contact_date_text?: string | null; id: string; name: string; funnel_stage: FunnelStage; lead_status?: string; mobile?: string | null; development?: string | null; contact_channel?: string; source?: string | null; primary_product?: string | null; next_action_date_text: string | null; move_in_date_text?: string | null; action_detail: string | null; closure_reason?: string | null; assigned_consultant_id: string | null; owner_id: string | null }; consultants: { id: string; full_name: string | null }[]; fullWidth?: boolean; trigger?: "view" | "edit" | "name" | "advanced" }) {
  const [detailData, setDetailData] = useState<Awaited<ReturnType<typeof getLeadModalData>> | null>(null);
  const [loading, setLoading] = useState(false);
  const [logging, setLogging] = useState(false);
  const [dirty, setDirty] = useState(false);
  const lead = detailData?.lead ?? initialLead;
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(trigger === "edit");
  const [stage, setStage] = useState(lead.funnel_stage);
  const state = useSubmit(quickEditLead, () => setOpen(false));
  const ownerName = detailData?.ownerName ?? consultants.find(person => person.id === (lead.assigned_consultant_id ?? lead.owner_id))?.full_name ?? "Unassigned";
  const openModal = async () => { setLoading(true); try { const data = await getLeadModalData(initialLead.id); setDetailData(data); setLogging(false); setDirty(false); setEditing(trigger === "edit" || trigger === "advanced"); setStage(data.lead.funnel_stage); setOpen(true); } catch { toast.error("Could not load lead details. Please try again."); } finally { setLoading(false); } };
  const refreshDetail = async () => { const data = await getLeadModalData(initialLead.id); setDetailData(data); setStage(data.lead.funnel_stage); setDirty(false); };
  const [formVersion, setFormVersion] = useState(0);
  const remountDetail = async () => { await refreshDetail(); setFormVersion(version => version + 1); };
  const confirmDiscardEdits = () => !dirty || window.confirm("Booking this appointment will discard your unsaved lead edits. Continue?");
  const bookingBlocked = bookingBlockedReason({ funnel_stage: lead.funnel_stage, is_archived: detailData?.lead.is_archived });
  const earlierAppointments = detailData?.earlierAppointments ?? [];
  const bookingControl = (className?: string) => <AppointmentBookingControl blockedReason={bookingBlocked} hasEarlierScheduledAppointment={earlierAppointments.length > 0} className={className} leadId={lead.id} leadName={lead.name} leadMobile={lead.mobile ?? null} leadCustomer={detailData?.customer ?? null} leadHasTelegram={Boolean(detailData?.lead.telegram_chat_id)} expectedUpdatedAt={detailData ? new Date(detailData.lead.updated_at).toISOString() : undefined} development={lead.development ?? null} consultants={detailData?.consultants ?? consultants} onBooked={remountDetail} beforeOpen={confirmDiscardEdits}/>;
  const triggerClass = trigger === "name" ? "block max-w-full truncate text-left font-medium text-teal-700 hover:underline" : `inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white font-medium text-slate-700 hover:bg-slate-50 ${fullWidth ? "h-10 w-full text-sm" : "h-8 px-3 text-xs"}`;
  return <><button type="button" onClick={openModal} disabled={loading} aria-busy={loading} title={initialLead.name} className={triggerClass}>{trigger === "name" ? initialLead.name : trigger === "view" ? "View" : trigger === "advanced" ? "Advanced" : "Edit"}</button>{open && <div role="dialog" aria-modal="true" aria-label={`${editing ? "Edit" : "View"} ${lead.name}`} className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/40 p-3 sm:items-center" onMouseDown={event => { if (event.target === event.currentTarget) setOpen(false); }}><div className="max-h-[90vh] w-full max-w-4xl space-y-4 overflow-y-auto rounded-2xl bg-white p-5 text-left shadow-xl md:scroll-pb-24">{logging && detailData ? <><div className="flex items-center justify-between"><h2 className="font-semibold">Log interaction · {lead.name}</h2><Button type="button" variant="outline" onClick={() => { if (dirty && !window.confirm("Discard this unsaved interaction?")) return; setDirty(false); setLogging(false); }}>Back to lead</Button></div><LogUpdateForm inDialog lead={detailData.lead} followedJob={detailData.followedJob} onDirty={() => setDirty(true)} onSuccess={async () => { const data = await getLeadModalData(initialLead.id); setDetailData(data); setStage(data.lead.funnel_stage); setEditing(false); setDirty(false); setLogging(false); }} onWon={async () => { const data = await getLeadModalData(initialLead.id); setDetailData(data); setStage(data.lead.funnel_stage); setEditing(false); setDirty(false); setLogging(false); }}/></> : <form key={formVersion} onChange={event => { setDirty(true); state.contactChanged(event.target); }} onSubmit={event => { event.preventDefault(); state.submit(event.currentTarget); }} className="space-y-4"><input type="hidden" name="id" value={lead.id}/><input type="hidden" name="expected_updated_at" value={detailData ? new Date(detailData.lead.updated_at).toISOString() : ""}/>{state.collision ? <CustomerMatchPanel match={state.collision} pending={state.pending} onLink={(customerId, form) => { if (form) state.submit(form, customerId); }}/> : null}<div className="flex items-start justify-between gap-3"><div><h2 className="font-semibold text-slate-900">{editing ? "Edit lead" : lead.name}</h2><p className="mt-0.5 text-sm text-slate-500">{editing ? lead.name : `${lead.funnel_stage} · ${lead.lead_status ?? "Lead"}`}</p><FollowUpLabel label={detailData?.lead.follow_up_label}/><LeadCustomerMarkers customerId={detailData?.customer?.id} pastCustomer={detailData?.pastCustomer ?? false}/></div><button type="button" onClick={() => setOpen(false)} className="rounded-lg px-2 py-1 text-slate-500 hover:bg-slate-100" aria-label="Close lead modal">×</button></div>{editing ? <><PriorityFields lead={detailData?.lead}/><div className="grid gap-4 sm:grid-cols-2"><Field label="Customer"><Input name="name" required defaultValue={lead.name}/></Field><Field label="Owner"><Select name="owner_id" required defaultValue={lead.assigned_consultant_id ?? lead.owner_id ?? ""}><option value="">Select owner</option>{consultants.map(person => <option key={person.id} value={person.id}>{person.full_name ?? "Unnamed"}</option>)}</Select></Field><Field label="Stage" hint={stageHint(detailData?.followedJob)}><select name="funnel_stage" value={stage} onChange={event => setStage(event.target.value as FunnelStage)} className={controlClass}>{stageOptions(stage)}</select></Field>{state.stageRefusal ? <StageRefusalNotice refusal={state.stageRefusal}/> : null}{(stage === "Lost" || stage === "Not Qualified") && <Field label="Closure reason"><Select name="closure_reason" required defaultValue={lead.closure_reason ?? ""}><option value="">Select reason</option>{options(CLOSURE_REASONS)}</Select></Field>}<Field label="Last contact outcome"><Select name="last_outcome" defaultValue={detailData?.lead.last_outcome ?? ""}><option value="">No outcome</option>{options(LEAD_OUTCOMES)}</Select></Field><Field label="Next action date"><Input name="next_action_date" type="date" defaultValue={lead.next_action_date_text ?? ""}/></Field><Field label="Move-in date"><Input name="move_in_date" type="date" defaultValue={lead.move_in_date_text ?? ""}/></Field><Field label="Action Detail" className="sm:col-span-2"><Textarea name="action_detail" defaultValue={lead.action_detail ?? ""} placeholder="What happens next?"/></Field><p className="sm:col-span-2 text-xs text-slate-500">Action and status update automatically from the workflow. Last contact comes from the interaction timeline.</p></div><div className="grid gap-4 border-t border-slate-100 pt-4 sm:grid-cols-2"><Field label="Keys Collected"><Select name="keys_collected" defaultValue={detailData?.lead.keys_collected == null ? "" : String(detailData.lead.keys_collected)}><option value="">Unknown</option><option value="true">Yes</option><option value="false">No</option></Select></Field><Field label="Interaction Summary" className="sm:col-span-2"><Textarea name="interaction_summary" defaultValue={detailData?.lead.interaction_summary ?? ""}/></Field><Field label="Historical Summary" className="sm:col-span-2"><Textarea name="historical_summary" defaultValue={detailData?.lead.historical_summary ?? ""}/></Field><Field label="Mobile"><span data-contact-input className="contents"><PhoneInput name="mobile" id="quick-mobile" label="Mobile" defaultValue={lead.mobile ?? ""} persistKey={`drapeworks:phone-country:lead-mobile:${lead.id}`} inputClassName={phoneControlClass} selectClassName={phoneControlClass}/></span></Field><Field label="Development"><Input name="development" defaultValue={lead.development ?? ""}/></Field>{lead.inbound_outbound !== undefined && <Field label="Inbound / Outbound"><div className="flex h-10 items-center rounded-lg border border-slate-200 bg-slate-50 px-3 text-sm text-slate-600">{lead.inbound_outbound ?? "Unknown"}</div></Field>}<Field label="Contact channel"><Select name="contact_channel" defaultValue={lead.contact_channel ?? "Other"}>{options(CONTACT_CHANNELS)}</Select></Field><Field label="Source"><Select name="source" defaultValue={lead.source ?? ""}><option value="">Unknown</option>{options(LEAD_SOURCES)}</Select></Field><Field label="Primary product" className="sm:col-span-2"><Select name="primary_product" defaultValue={lead.primary_product ?? ""}><option value="">Unknown</option>{lead.primary_product && !(SELECTABLE_PRIMARY_PRODUCTS as readonly string[]).includes(lead.primary_product) && <option value={lead.primary_product}>{lead.primary_product === "Curtains / Blinds" ? "Curtains & Blinds" : lead.primary_product} (legacy — choose one to change)</option>}{options(SELECTABLE_PRIMARY_PRODUCTS)}</Select></Field></div></> : null}<>{!editing && detailData && <PriorityBreakdown lead={detailData.lead}/>}<dl className="grid gap-4 rounded-xl bg-slate-50 p-4 sm:grid-cols-2 lg:grid-cols-3">{[
["Lead Reference", detailData?.lead.lead_ref ?? "—"],
["Created Date", detailData?.lead.created_date_text ?? "—"],
["Initiated Date", detailData?.lead.initiated_date_text ?? "—"],
["Last Contact Date", detailData?.lead.last_contact_date_text ?? "—"],
["Inbound / Outbound", lead.inbound_outbound ?? "—"],
["Owner", ownerName], ["Mobile", lead.mobile ?? "—"], ["Development", lead.development ?? "—"],
["Channel", lead.contact_channel ?? "—"], ["Source", lead.source ?? "—"], ["Product", lead.primary_product ?? "—"],
["Funnel Stage", lead.funnel_stage], ["Lead Status", lead.lead_status ?? "—"],
["Last Contact Outcome", detailData?.lead.last_outcome ?? "—"],
["Estimated Value", detailData?.lead.estimated_value_cents != null ? formatSGD(detailData.lead.estimated_value_cents) : "—"],
["Current Quotes", detailData?.currentQuotes.length ? detailData.currentQuotes.map(quote => `${quote.displayId} ${formatSGD(quote.totalCents)}${quote.status === "draft" ? " · Not sent" : ""}`).join(", ") : "—"],
["Funnel Readiness", detailData?.lead.buying_readiness ?? "—"],
["Keys Collected", detailData?.lead.keys_collected == null ? "Unknown" : detailData.lead.keys_collected ? "Yes" : "No"],
["Move-In Date", lead.move_in_date_text ?? "—"],
["Days to Move-In", detailData?.lead.days_to_move_in == null ? "—" : String(detailData.lead.days_to_move_in)],
["Last Customer Response Date", detailData?.lead.last_response_date_text ?? "—"],
["Last Message By", detailData?.lead.last_message_by === "Inbound" ? "Customer (Inbound)" : detailData?.lead.last_message_by === "Outbound" ? "Team (Outbound)" : "—"],
["Closure Reason", lead.closure_reason ?? "—"],
["Follow-Up Attempts", String(detailData?.lead.unanswered_followups ?? 0)],
["Next Action Date", lead.next_action_date_text ?? "—"],
["Action Detail", lead.action_detail ?? "—"],
["Action Required", detailData?.lead.action_required ?? "—"],
["Due Status", detailData?.lead.due_status ?? "—"],
].filter(([label]) => !editing || ["Lead Reference", "Created Date", "Initiated Date", "Last Contact Date", "Lead Status", "Last Contact Outcome", "Funnel Readiness", "Days to Move-In", "Last Customer Response Date", "Last Message By", "Follow-Up Attempts", "Action Required", "Due Status"].includes(label) || (label === "Closure Reason" && stage !== "Lost" && stage !== "Not Qualified")).map(([label,value]) => <div key={label} className="min-w-0"><dt className="text-xs font-medium text-slate-500">{label}</dt><dd className="mt-1 break-words text-sm text-slate-900">{value}</dd></div>)}</dl>
{!editing && [["Interaction Summary", detailData?.lead.interaction_summary], ["Historical Summary", detailData?.lead.historical_summary]].map(([label,value]) => <section key={label}><h3 className="text-sm font-semibold">{label}</h3><p className="mt-1 whitespace-pre-wrap break-words text-sm text-slate-600">{value || "—"}</p></section>)}
<section className="rounded-xl border border-slate-200 p-4"><h3 className="mb-3 text-sm font-semibold">Appointment</h3>{earlierAppointments.map(appointment => <div key={`${appointment.id}-${new Date(appointment.updated_at).toISOString()}`} className="mb-3"><p className="mb-2 text-xs font-medium text-amber-700">{EARLIER_ENQUIRY_VISIT_GUIDANCE}</p><AppointmentCard appointment={appointment} estimate={appointment.estimate} calendarConfigured={detailData?.calendarConfigured ?? false} onChanged={refreshDetail} allowStartConsultation={false}/></div>)}{detailData?.appointment ? <><AppointmentCard key={`${detailData.appointment.id}-${new Date(detailData.appointment.updated_at).toISOString()}`} appointment={detailData.appointment} estimate={detailData.appointment.estimate} calendarConfigured={detailData.calendarConfigured} onChanged={refreshDetail}/>{detailData.appointment.status !== "scheduled" ? bookingControl("mt-3") : null}</> : bookingControl()}</section>
<section><h3 className="mb-3 text-sm font-semibold">Interactions</h3>{detailData?.interactions.length ? <ol className="space-y-3">{detailData.interactions.map(item => <li key={item.id} className="border-l-2 border-teal-200 pl-3"><div className="text-sm font-medium">{item.interaction_type}{item.direction ? ` · ${item.direction}` : ""}</div><div className="text-xs text-slate-500">{new Date(item.occurred_at).toLocaleString("en-SG", { timeZone: "Asia/Singapore" })} · {item.full_name ?? "System"}</div><p className="mt-1 whitespace-pre-wrap break-words text-sm">{item.note ?? "—"}</p></li>)}</ol> : <p className="text-sm text-slate-500">No interactions recorded.</p>}</section></><DialogActionBar className="flex flex-col-reverse gap-2 border-t border-slate-100 pt-4 sm:flex-row sm:items-center sm:justify-between md:-mx-5 md:-mb-5 md:-bottom-5 md:px-5"><div className="flex flex-wrap gap-2"><Button type="button" variant="outline" disabled={state.pending} onClick={() => { if (dirty && !window.confirm("Discard unsaved edits and log an interaction?")) return; setDirty(false); setStage(lead.funnel_stage); setLogging(true); }}>Log interaction</Button>{detailData && lead.funnel_stage !== "Won" && !detailData.lead.is_archived && !detailData.followedJob && <MarkAsWonDialog leadId={lead.id} leadName={lead.name} onWon={refreshDetail} beforeOpen={() => !dirty || window.confirm("Discard unsaved edits and mark this lead Won?")}/>}</div><div className="flex justify-end gap-2"><Button type="button" variant="outline" onClick={() => setOpen(false)}>Close</Button>{editing ? <Button type="submit" disabled={state.pending}>{state.pending ? "Saving…" : "Save"}</Button> : <Button type="button" onClick={() => setEditing(true)}>Edit</Button>}</div></DialogActionBar></form>}</div></div>}</>;
}

export function NewLeadForm({ initialInitiatedDate }: { initialInitiatedDate: string }) {
  const router = useRouter();
  const [stage, setStage] = useState<FunnelStage>("Qualify Lead");
  const [contactChannel, setContactChannel] = useState("");
  const [initiatedDate, setInitiatedDate] = useState(initialInitiatedDate);
  const [nextActionDate, setNextActionDate] = useState(() => nextAfterInitiated(initialInitiatedDate));
  const [nextDateOverridden, setNextDateOverridden] = useState(false);
  const state = useSubmit(
    createLead,
    // Land on the full list with the new row pinned first — the work queue can
    // hide a lead created straight into a closed stage (Won/Lost/Not Qualified).
    result => router.push(`/leads?view=all&created=${encodeURIComponent((result as unknown as { id: string }).id)}`),
    "Lead created",
  );
  return <form onChange={event => state.contactChanged(event.target)} onSubmit={event => { event.preventDefault(); state.submit(event.currentTarget); }} className="space-y-6 rounded-xl border border-slate-200 bg-white p-4 shadow-sm sm:p-6">
    <div><h2 className="font-semibold">Customer and source</h2><p className="mt-1 text-sm text-slate-500">Add what you know now. Optional details can be completed later.</p></div>
    {state.conflict ? <ConflictNotice conflict={state.conflict} onReopened={leadId => router.push(`/leads/${leadId}`)}/> : null}
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="Customer name"><Input name="name" placeholder="e.g. Jane Tan" required/></Field>
      <Field label="Mobile" hint="Pick the country for a national number, or type it with a +/00 prefix."><span data-contact-input className="contents"><PhoneInput name="mobile" id="new-lead-mobile" label="Mobile" placeholder="e.g. 9123 4567" persistKey="drapeworks:phone-country:new-lead-mobile" inputClassName={phoneControlClass} selectClassName={phoneControlClass}/></span></Field>
      <Field label="Development"><Input name="development" placeholder="Property or development"/></Field>
      <Field label="Contact channel"><Select name="contact_channel" required onChange={setContactChannel}><option value="">Select channel</option>{options(CONTACT_CHANNELS)}</Select></Field>
      {contactChannel === "Telegram" ? <Field label="Telegram chat ID" hint="5–15 digits, numbers only. This recognises the customer next time."><Input name="telegram_chat_id" inputMode="numeric" pattern={"\\d{5,15}"} title="Telegram chat ID: 5–15 digits, numbers only" placeholder="e.g. 812345678"/></Field> : null}
      <Field label="Lead source"><Select name="source"><option value="">Select source</option>{options(LEAD_SOURCES)}</Select></Field>
      <Field label="Direction"><Select name="inbound_outbound" defaultValue="Inbound"><option value="">Select direction</option>{options(LEAD_DIRECTIONS)}</Select></Field>
      <Field label="Primary product"><Select name="primary_product"><option value="">Select product</option>{options(SELECTABLE_PRIMARY_PRODUCTS)}</Select></Field>
      <Field label="Initiated date"><Input name="first_initiated_date" type="date" required value={initiatedDate} onChange={event => { const value = event.target.value; setInitiatedDate(value); if (!nextDateOverridden && value) setNextActionDate(nextAfterInitiated(value)); }}/></Field>
    </div>
    <fieldset className="space-y-3 rounded-xl border border-slate-200 p-4"><legend className="px-1 text-sm font-semibold">Workflow</legend><div className="grid gap-4 sm:grid-cols-2">
      <Field label="Lead category" hint={WON_HINT}><select name="funnel_stage" value={stage} onChange={event => setStage(event.target.value as FunnelStage)} className={controlClass}>{stageOptions(stage)}</select></Field>
      <Field label="Next action date" hint="Defaults to the day after the initiated date. Clear to reset."><Input name="next_action_date" type="date" value={nextActionDate} onChange={event => { const value = event.target.value; if (value) { setNextDateOverridden(true); setNextActionDate(value); } else { setNextDateOverridden(false); setNextActionDate(nextAfterInitiated(initiatedDate)); } }}/></Field>
      {(stage === "Lost" || stage === "Not Qualified") && <Field label="Closure reason"><Select name="closure_reason" required><option value="">Select reason</option>{options(CLOSURE_REASONS)}</Select></Field>}
    </div></fieldset>
    <Field label="Interaction summary" hint="A short handover note describing the conversation so far."><Textarea name="interaction_summary" placeholder="What does the customer need, and what has already happened?"/></Field>
    <PriorityFields/>
    <FormActionBar className="flex justify-end"><Button className="h-10 w-full px-5 sm:w-auto" type="submit" disabled={state.pending}>{state.pending ? "Creating…" : "Create lead"}</Button></FormActionBar>
  </form>;
}

export function LogUpdateForm({ lead, onSuccess, onDirty, onWon, inDialog, followedJob = null }: { followedJob?: FollowedJob | null; inDialog?: boolean; onDirty?: () => void; onSuccess?: () => void | Promise<void>; onWon?: () => void | Promise<void>; lead: { updated_at: Date | string; next_action_date_text?: string | null; closure_reason?: string | null; is_archived?: boolean; id: string; funnel_stage: FunnelStage; interaction_summary: string | null; action_detail: string | null } }) {
  const [stage, setStage] = useState(lead.funnel_stage);
  const [seenStage, setSeenStage] = useState(lead.funnel_stage);
  const [outcome, setOutcome] = useState("");
  const [interactionType, setInteractionType] = useState("Reply");
  const [direction, setDirection] = useState("Outbound");
  if (lead.funnel_stage !== seenStage) { setSeenStage(lead.funnel_stage); setStage(lead.funnel_stage); }
  const state = useSubmit(logLeadUpdate, onSuccess);
  const [selfDirty, setSelfDirty] = useState(false);
  const ActionBar = inDialog ? DialogActionBar : FormActionBar;
  const selectOutcome = (value: string) => {
    setOutcome(value);
    const defaults: Record<string, [string, string]> = { "Customer Replied": ["Customer Message", "Inbound"], "Awaiting Customer": ["Reply", "Outbound"], "No Response": ["Follow-Up", "Outbound"], "Pre-Appointment Barrier": ["Customer Message", "Inbound"], "Appointment Booked": ["Appointment", "Outbound"], "Quotation Sent": ["Quote", "Outbound"], "Post-Appointment Barrier": ["Customer Message", "Inbound"], "Customer Declined": ["Customer Message", "Inbound"], "Customer Confirmed": ["Customer Message", "Inbound"] };
    const next = defaults[value]; if (next) { setInteractionType(next[0]); setDirection(next[1]); }
  };
  return <form onChange={() => { setSelfDirty(true); onDirty?.(); }} onSubmit={event => { event.preventDefault(); state.submit(event.currentTarget); }} className="space-y-5">
    <input type="hidden" name="lead_id" value={lead.id}/><input type="hidden" name="expected_updated_at" value={new Date(lead.updated_at).toISOString()}/>
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="Customer outcome"><select name="last_outcome" required value={outcome} onChange={event => selectOutcome(event.target.value)} className={controlClass}><option value="">Select what happened</option>{options(LEAD_OUTCOMES)}</select></Field>
      <Field label="Interaction type"><select name="interaction_type" value={interactionType} onChange={event => setInteractionType(event.target.value)} className={controlClass}>{options(INTERACTION_TYPES)}</select></Field>
      <Field label="Direction"><select name="direction" value={direction} onChange={event => setDirection(event.target.value)} className={controlClass}><option value="">No direction</option>{options(LEAD_DIRECTIONS)}</select></Field>
      <Field label="Next action date"><Input name="next_action_date" type="date" defaultValue={lead.next_action_date_text ?? ""}/></Field>
      <Field label="Funnel stage" hint={stageHint(followedJob)}><select name="funnel_stage" value={stage} onChange={event => setStage(event.target.value as FunnelStage)} className={controlClass}>{stageOptions(stage)}</select></Field>
      {state.stageRefusal ? <StageRefusalNotice refusal={state.stageRefusal}/> : null}
      {(stage === "Lost" || stage === "Not Qualified") && <Field label="Closure reason"><Select name="closure_reason" required defaultValue={lead.closure_reason}><option value="">Select reason</option>{options(CLOSURE_REASONS)}</Select></Field>}
    </div>
    <Field label="Specific next action" hint="Make the next step concrete enough for anyone to continue."><Textarea key={lead.action_detail ?? ""} name="action_detail" defaultValue={lead.action_detail ?? ""} placeholder="e.g. Send fabric options on Friday"/></Field>
    <Field label="Timeline note"><Textarea name="note" placeholder="What happened in this interaction?"/></Field>
    <Field label="Interaction summary" hint="Update the durable handover summary only when the overall context changes."><Textarea key={lead.interaction_summary ?? ""} name="interaction_summary" defaultValue={lead.interaction_summary ?? ""} placeholder="Current customer context"/></Field>
    <ActionBar className={`flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between${inDialog ? " md:-mx-5 md:-mb-5 md:-bottom-5 md:px-5" : ""}`}>{lead.funnel_stage !== "Won" && !lead.is_archived && !followedJob ? <MarkAsWonDialog leadId={lead.id} onWon={onWon} beforeOpen={() => !selfDirty || window.confirm("Discard this unsaved update and mark the lead Won?")}/> : <span/>}<Button className="h-10 w-full px-5 sm:w-auto" type="submit" disabled={state.pending}>{state.pending ? "Logging…" : "Save update"}</Button></ActionBar>
  </form>;
}

export function DetailsForm({ lead, consultants, followedJob = null }: { lead: any; consultants: { id: string; full_name: string | null }[]; followedJob?: FollowedJob | null }) {
  const state = useSubmit(editLeadDetails);
  const [pending, start] = useTransition();
  const [selfDirty, setSelfDirty] = useState(false);
  return <form onChange={event => { setSelfDirty(true); state.contactChanged(event.target); }} onSubmit={event => { event.preventDefault(); state.submit(event.currentTarget); }} className="space-y-6">
    <input type="hidden" name="id" value={lead.id}/><input type="hidden" name="expected_updated_at" value={new Date(lead.updated_at).toISOString()}/>
    {state.collision ? <CustomerMatchPanel match={state.collision} pending={state.pending} onLink={(customerId, form) => { if (form) state.submit(form, customerId); }}/> : null}
    <PriorityFields lead={lead}/>
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="Customer name"><Input name="name" defaultValue={lead.name}/></Field>
      <Field label="Mobile"><span data-contact-input className="contents"><PhoneInput name="mobile" id="details-mobile" label="Mobile" defaultValue={lead.mobile ?? ""} persistKey={`drapeworks:phone-country:lead-mobile:${lead.id}`} inputClassName={phoneControlClass} selectClassName={phoneControlClass}/></span></Field>
      <Field label="Development"><Input name="development" defaultValue={lead.development ?? ""}/></Field>
      <Field label="Contact channel"><Select name="contact_channel" defaultValue={lead.contact_channel}>{options(CONTACT_CHANNELS)}</Select></Field>
      <Field label="Lead source"><Select name="source" defaultValue={lead.source}><option value="">Unknown source</option>{options(LEAD_SOURCES)}</Select></Field>
      <Field label="Direction"><Select name="inbound_outbound" defaultValue={lead.inbound_outbound}><option value="">Unknown direction</option>{options(LEAD_DIRECTIONS)}</Select></Field>
      <Field label="Primary product"><Select name="primary_product" defaultValue={lead.primary_product}><option value="">Unknown product</option>{lead.primary_product && !(SELECTABLE_PRIMARY_PRODUCTS as readonly string[]).includes(lead.primary_product) && <option value={lead.primary_product}>{lead.primary_product === "Curtains / Blinds" ? "Curtains & Blinds" : lead.primary_product} (legacy — choose one to change)</option>}{options(SELECTABLE_PRIMARY_PRODUCTS)}</Select></Field>
      <Field label="Owner" hint="Required so this lead always appears in someone's work queue."><Select name="owner_id" required defaultValue={lead.assigned_consultant_id ?? lead.owner_id ?? ""}><option value="">Select owner</option>{consultants.map(consultant => <option key={consultant.id} value={consultant.id}>{consultant.full_name ?? "Unnamed"}</option>)}</Select></Field>
      <Field label="Move-in date"><Input name="move_in_date" type="date" defaultValue={lead.move_in_date_text ?? ""}/></Field>
      <Field label="Keys"><Select name="keys_collected" defaultValue={lead.keys_collected === null ? "" : String(lead.keys_collected)}><option value="">Unknown</option><option value="true">Collected</option><option value="false">Not collected</option></Select></Field>
      <Field label="Closure reason" className="sm:col-span-2"><Select name="closure_reason" defaultValue={lead.closure_reason}><option value="">No closure reason</option>{options(CLOSURE_REASONS)}</Select></Field>
    </div>
    <FormActionBar className="flex flex-col-reverse gap-2 border-t border-slate-100 pt-5 sm:flex-row sm:justify-between"><div className="flex flex-wrap gap-2"><Button className="h-10" type="button" variant="outline" disabled={pending || lead.is_archived} onClick={() => start(async () => { await archiveLead({ lead_id: lead.id }); toast.success("Lead archived"); })}>Archive lead</Button>{lead.funnel_stage !== "Won" && !lead.is_archived && !followedJob && <MarkAsWonDialog leadId={lead.id} leadName={lead.name} beforeOpen={() => !selfDirty || window.confirm("Discard unsaved edits and mark this lead Won?")}/>}</div><Button className="h-10 px-5" type="submit" disabled={state.pending}>{state.pending ? "Saving…" : "Save details"}</Button></FormActionBar>
  </form>;
}

export function RecommendationBanner({ leadId, recommendation, canExtend = false, canDecline = false, help = null }: { leadId: string; recommendation: Recommendation; canExtend?: boolean; canDecline?: boolean; /** PM 2: who can act when this viewer cannot Extend. */ help?: string | null }) {
  const [pending, start] = useTransition(); const [reason, setReason] = useState("");
  // Phase 18 §D: Accept on customer-declined while quotes are live opens
  // Decline quote (choosing the quote when several are live); on
  // customer-confirmed the action answers "Ask an admin to record the deposit".
  const [declineQuotes, setDeclineQuotes] = useState<DeclineCandidate[] | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const run = (accept: boolean) => start(async () => { try { const result = await (accept ? acceptRecommendation : dismissRecommendation)({ lead_id: leadId, code: recommendation.code, ...(reason ? { closure_reason: reason } : {}) }); if (!result.ok) { const candidates = "declineQuotes" in result ? result.declineQuotes : undefined; if (candidates?.length) { setNotice(null); setDeclineQuotes(candidates); return; } setNotice(result.error); toast.error(result.error); return; } setNotice(null); toast.success(accept ? "Recommendation applied" : "Dismissed"); } catch { toast.error("Failed. Please try again."); } });
  return <div className="flex flex-col gap-3 rounded-xl border border-amber-300 bg-amber-50 p-4"><div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"><span className="text-sm font-medium text-amber-950">{recommendation.message}</span><div className="flex flex-wrap gap-2">{recommendation.code === "quote-expired" ? <>{recommendation.job && canExtend ? <Link href={`/orders/${recommendation.job.id}?focus=expiry`} className="inline-flex h-11 items-center rounded-lg bg-teal-600 px-3 text-sm font-medium text-white hover:bg-teal-700 sm:h-9">Extend</Link> : null}{recommendation.job && canDecline ? <DeclineQuoteDialog quotes={[{ id: recommendation.job.id, displayId: recommendation.job.displayId }]} variant="banner"/> : null}{recommendation.job && !canExtend && !canDecline ? <Link href={`/orders/${recommendation.job.id}`} className="inline-flex h-11 items-center text-sm font-medium text-teal-700 underline underline-offset-2 sm:h-9">Open {recommendation.job.displayId}</Link> : null}</> : <>{recommendation.suggestedStage === "Lost" && <select aria-label="Closure reason" value={reason} onChange={event => setReason(event.target.value)} className="h-9 rounded-lg border border-amber-300 bg-white px-2 text-sm"><option value="">Closure reason</option>{options(CLOSURE_REASONS)}</select>}{recommendation.suggestedStage && <Button className="h-9" disabled={pending || (recommendation.suggestedStage === "Lost" && !reason)} onClick={() => run(true)}>Accept</Button>}<Button className="h-9" variant="outline" disabled={pending} onClick={() => run(false)}>Dismiss</Button></>}</div></div>{recommendation.code === "quote-expired" && help ? <p className="text-sm text-amber-900">{help}.</p> : null}{notice ? <p role="status" className="text-sm text-amber-900">{notice}</p> : null}{declineQuotes ? <DeclineQuoteDialog quotes={declineQuotes} variant="none" open initialReason={reason} onOpenChange={open => { if (!open) setDeclineQuotes(null); }}/> : null}</div>;
}
