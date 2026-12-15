"use client";

import { useEffect, type ReactNode } from "react";

import { PriorityBadge } from "@/components/leads/priority";
import { QuickEditLead } from "@/components/leads/phase16-forms";
import { FunnelStagePill } from "@/components/leads/funnel-stage-pill";
import { FollowUpLabel } from "@/components/leads/follow-up-label";
import { ArchiveLeadButton, LeadFollowedJobNote, LeadPastCustomerBadge } from "@/components/leads/editable-lead-row";
import { useBatchEdit, batchRowDomId } from "@/components/leads/batch-edit-context";
import { BatchExpandedFields, BatchField, LeadSelectCheckbox } from "@/components/leads/batch-edit-fields";
import { QueueQuoteExpiryNotice } from "@/components/leads/queue-quote-expiry";
import { RemarkCell } from "@/components/leads/remark-cell";
import { LeadBulkSelectCheckbox, useLeadBulkSelection } from "@/components/leads/bulk-selection";
import type { QueueQuoteExpiryAction } from "@/lib/leads/queue-quote-expiry";
import type { FunnelStage } from "@/lib/leads/funnel-types";
import type { FollowedJob } from "@/lib/leads/job-band";
import type { PriorityInput, StoredPriority } from "@/lib/leads/priority";

type CardLead = PriorityInput & StoredPriority & {
  id: string; lead_ref: string; name: string; funnel_stage: FunnelStage; lead_status: string;
  inbound_outbound?: string | null; initiated_date_text?: string | null; last_contact_date_text?: string | null;
  last_outcome: string | null; action_detail: string | null; updated_at_text?: string; next_action_date_text: string | null;
  mobile?: string | null; development?: string | null; contact_channel?: string;
  source?: string | null; primary_product?: string | null; move_in_date_text?: string | null;
  closure_reason?: string | null;
  assigned_consultant_id: string | null; owner_id: string | null;
};

const READONLY_ITEMS = (lead: CardLead, actionLabel: string, dueLabel: string) => [
  ["Initiated Date", lead.initiated_date_text ?? "—"],
  ["Last Contact Date", lead.last_contact_date_text ?? "—"],
  ["Lead Status", lead.lead_status],
  ["Action Required", actionLabel],
  ["Due Status", dueLabel],
] as const;

export function BatchLeadCard({ lead, consultants, actionLabel, dueLabel, followUpLabel, quoteExpiry = null, pastCustomerId = null, followedJob }: {
  lead: CardLead; consultants: { id: string; full_name: string | null }[];
  actionLabel: string; dueLabel: string; followUpLabel?: string | null;
  quoteExpiry?: QueueQuoteExpiryAction | null;
  /** Set when the lead gets the Past customer badge (links to the customer page). */
  pastCustomerId?: string | null;
  followedJob?: FollowedJob | null;
}) {
  const batch = useBatchEdit();
  const bulkSelection = useLeadBulkSelection();
  const bulkSelected = bulkSelection?.isSelected(lead.id) ?? false;
  const entry = batch?.entries[lead.id];
  const selected = !!entry && !entry.loading;
  useEffect(() => { if (selected) batch?.noteSeen(lead.id); });

  if (selected && batch) {
    const changed = batch.changedFor(lead.id).length;
    const showPanel = entry.expanded || !!entry.errors.__lead || !!entry.conflict;
    return <article id={batchRowDomId(lead.id, "card")} tabIndex={-1} className={`min-w-0 rounded-xl border border-teal-300 p-4 shadow-sm ring-1 ring-teal-200 ${bulkSelected ? "bg-teal-50" : "bg-white"}`}>
      <div className="flex items-center gap-1">
        <LeadBulkSelectCheckbox leadId={lead.id} leadName={lead.name} className="-ml-2"/>
        <span className="flex items-center"><LeadSelectCheckbox lead={{ id: lead.id, name: lead.name }} className="-ml-1"/><span className="-ml-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Grid</span></span>
        <span className="ml-1 text-xs font-medium text-teal-800">Editing{changed ? ` · ${changed} field${changed === 1 ? "" : "s"} changed` : ""}</span>
      </div>
      <div className="mt-2"><BatchField leadId={lead.id} field="name" variant="card"/></div>
      <div className="mt-1 text-xs text-slate-500">{lead.lead_ref}</div>
      <FollowUpLabel label={followUpLabel}/><LeadPastCustomerBadge customerId={pastCustomerId}/>
      <PriorityBadge lead={lead} compact/>
      <dl className="mt-3 grid grid-cols-2 gap-3 text-sm">
        {READONLY_ITEMS(lead, actionLabel, dueLabel).map(([label, value]) => <div key={label} className="min-w-0 break-words">
          <dt className="text-xs text-slate-500">{label}</dt><dd className="mt-1">{value}</dd>
        </div>)}
      </dl>
      {quoteExpiry ? <QueueQuoteExpiryNotice expiry={quoteExpiry} density="card"/> : null}
      <div className="mt-3 grid gap-3">
        <BatchField leadId={lead.id} field="inbound_outbound" variant="card"/>
        <div><BatchField leadId={lead.id} field="funnel_stage" variant="card"/><LeadFollowedJobNote job={followedJob} touch/></div>
        <BatchField leadId={lead.id} field="last_outcome" variant="card"/>
        <BatchField leadId={lead.id} field="next_action_date" variant="card"/>
        <BatchField leadId={lead.id} field="action_detail" variant="card"/>
      </div>
      <button type="button" aria-expanded={showPanel} aria-controls={`batch-more-card-${lead.id}`} disabled={batch.saving} onClick={() => batch.setExpanded(lead.id, !entry.expanded)}
        className="mt-3 inline-flex h-11 w-full items-center justify-center rounded-lg border border-teal-200 bg-white text-sm font-medium text-teal-700 hover:bg-teal-50 disabled:opacity-50">
        {entry.expanded ? "Fewer fields" : "More fields"}
      </button>
      {showPanel && <div id={`batch-more-card-${lead.id}`} className="mt-3"><BatchExpandedFields leadId={lead.id} variant="card" consultants={consultants}/></div>}
      <div inert={batch.saving || undefined} className={`mt-4 grid grid-cols-3 gap-2 [&_button]:min-h-11 ${batch.saving ? "opacity-50" : ""}`}><QuickEditLead lead={lead} consultants={consultants} trigger="view" fullWidth/><QuickEditLead lead={lead} consultants={consultants} fullWidth/><ArchiveLeadButton leadId={lead.id} leadName={lead.name} fullWidth/></div>
    </article>;
  }

  return <article id={batch ? batchRowDomId(lead.id, "card") : undefined} tabIndex={batch ? -1 : undefined} className={`min-w-0 rounded-xl border p-4 shadow-sm ${bulkSelected ? "border-teal-300 bg-teal-50" : "border-slate-200 bg-white"}`}>
    <div className="flex items-center gap-1">
      <LeadBulkSelectCheckbox leadId={lead.id} leadName={lead.name} className="-ml-2"/>
      {batch && <span className="flex items-center"><LeadSelectCheckbox lead={{ id: lead.id, name: lead.name }} className="-ml-1"/><span className="-ml-1 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Grid</span></span>}
      <span inert={batch?.saving || undefined} className={`min-w-0 flex-1 ${batch?.saving ? "opacity-50" : ""}`}><QuickEditLead lead={lead} consultants={consultants} trigger="name"/></span>
    </div>
    <div className="mt-1 text-xs text-slate-500">{lead.lead_ref}</div><FollowUpLabel label={followUpLabel}/><LeadPastCustomerBadge customerId={pastCustomerId}/><PriorityBadge lead={lead} compact/>
    <dl className="mt-3 grid grid-cols-2 gap-3 text-sm">{([
      ["Inbound / Outbound", lead.inbound_outbound ?? "—"],
      ["Initiated Date", lead.initiated_date_text ?? "—"],
      ["Last Contact Date", lead.last_contact_date_text ?? "—"],
      ["Funnel Stage", <div key="stage"><FunnelStagePill stage={lead.funnel_stage}/><LeadFollowedJobNote job={followedJob} touch/></div>],
      ["Lead Status", lead.lead_status],
      ["Last Contact Outcome", lead.last_outcome ?? "—"],
      ["Action Required", actionLabel],
      ["Remark (Action Detail)", lead.updated_at_text ? <RemarkCell key="remark" leadId={lead.id} leadName={lead.name} text={lead.action_detail} version={lead.updated_at_text} surface="card"/> : lead.action_detail ?? "—"],
      ["Next Action Date", lead.next_action_date_text ?? "—"],
      ["Due Status", dueLabel],
    ] as [string, ReactNode][]).map(([label, value]) => <div key={label} className={`min-w-0 break-words ${label === "Remark (Action Detail)" ? "col-span-2" : ""}`}><dt className="text-xs text-slate-500">{label}</dt><dd className="mt-1">{value}</dd></div>)}</dl>
    {quoteExpiry ? <QueueQuoteExpiryNotice expiry={quoteExpiry} density="card"/> : null}
    <div inert={batch?.saving || undefined} className={`mt-4 grid grid-cols-3 gap-2 [&_button]:min-h-11 ${batch?.saving ? "opacity-50" : ""}`}><QuickEditLead lead={lead} consultants={consultants} trigger="view" fullWidth/><QuickEditLead lead={lead} consultants={consultants} fullWidth/><ArchiveLeadButton leadId={lead.id} leadName={lead.name} fullWidth/></div>
  </article>;
}
