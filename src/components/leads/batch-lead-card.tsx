"use client";

import Link from "next/link";
import { ChevronDown } from "lucide-react";
import { PriorityBadge } from "@/components/leads/priority";
import { FollowUpLabel } from "@/components/leads/follow-up-label";
import { LeadFollowedJobNote, LeadNextStep, LeadPastCustomerBadge, LeadRowActions, leadCellRecord } from "@/components/leads/editable-lead-row";
import { LeadCell } from "@/components/leads/lead-cell";
import { LogPopover } from "@/components/leads/log-popover";
import { RemarkCell } from "@/components/leads/remark-cell";
import { LeadBulkSelectCheckbox, useLeadBulkSelection } from "@/components/leads/bulk-selection";
import { workspaceProductLabel } from "@/lib/leads/workspace-filters";
import type { QueueQuoteExpiryAction } from "@/lib/leads/queue-quote-expiry";
import type { FunnelStage } from "@/lib/leads/funnel-types";
import type { FollowedJob } from "@/lib/leads/job-band";
import type { PriorityInput, StoredPriority } from "@/lib/leads/priority";
import type { SgDate } from "@/lib/leads/sg-date";

type CardLead = PriorityInput & StoredPriority & {
  id: string; lead_ref: string; name: string; funnel_stage: FunnelStage; lead_status: string;
  inbound_outbound?: string | null; initiated_date_text?: string | null; last_contact_date_text?: string | null;
  last_outcome: string | null; action_detail: string | null; updated_at_text?: string; next_action_date_text: string | null;
  mobile?: string | null; development?: string | null; contact_channel?: string;
  source?: string | null; primary_product?: string | null; move_in_date_text?: string | null;
  closure_reason?: string | null;
  assigned_consultant_id: string | null; owner_id: string | null;
};

export function BatchLeadCard({ lead, consultants, ownerName = "Unassigned", actionLabel, dueLabel, followUpLabel, quoteExpiry = null, pastCustomerId = null, followedJob, today, canArchive = true }: {
  lead: CardLead; consultants: { id: string; full_name: string | null }[];
  ownerName?: string; actionLabel: string; dueLabel: string; followUpLabel?: string | null;
  quoteExpiry?: QueueQuoteExpiryAction | null;
  pastCustomerId?: string | null;
  followedJob?: FollowedJob | null;
  today?: SgDate;
  canArchive?: boolean;
}) {
  const selection = useLeadBulkSelection();
  const selected = selection?.isSelected(lead.id) ?? false;
  const record = leadCellRecord(lead);

  return <article aria-label={`${lead.name} ${lead.lead_ref}`}
    className={`min-w-0 rounded-xl border p-2.5 shadow-sm min-[761px]:p-3 ${selected ? "border-teal-300 bg-teal-50" : "border-slate-200 bg-white"}`}>
    <div className="flex min-w-0 items-start gap-1">
      <LeadBulkSelectCheckbox leadId={lead.id} leadName={lead.name} layout="card" className="-ml-1"/>
      <div className="min-w-0 flex-1 py-1">
        <Link href={`/leads/${lead.id}`} className="font-semibold leading-tight text-teal-800 hover:underline focus-visible:outline-2 focus-visible:outline-teal-600 [overflow-wrap:anywhere]">{lead.name}</Link>
        <div className="flex flex-wrap items-baseline gap-x-1.5 text-[11px] leading-tight text-slate-500">
          <span className="font-mono">{lead.lead_ref}</span>{lead.primary_product && <span>{workspaceProductLabel(lead.primary_product)}</span>}
        </div>
        <FollowUpLabel label={followUpLabel}/><LeadPastCustomerBadge customerId={pastCustomerId}/>
      </div>
      <LeadRowActions id={lead.id} name={lead.name} stage={lead.funnel_stage} canArchive={canArchive}><LogPopover lead={record} today={today}/></LeadRowActions>
    </div>
    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-sm">
      <LeadCell lead={record} column={{ kind: "stage" }}/>
      <LeadCell lead={record} column={{ kind: "owner", name: ownerName, options: consultants }}/>
    </div>
    <LeadFollowedJobNote job={followedJob} touch/>
    <div className="mt-1 border-y border-slate-100 py-1.5 text-sm">
      <LeadNextStep lead={record} action={actionLabel} due={dueLabel} today={today} quoteExpiry={quoteExpiry} density="card"/>
    </div>
    <details className="group">
      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 px-0.5 text-sm font-medium text-teal-800 focus-visible:outline-2 focus-visible:outline-teal-600 [&::-webkit-details-marker]:hidden">
        Details &amp; corrections <ChevronDown aria-hidden="true" className="size-4 shrink-0 group-open:rotate-180"/>
      </summary>
      <dl className="grid grid-cols-2 gap-2 pb-1 text-sm">
        <div className="min-w-0"><dt className="text-xs text-slate-600">Outcome</dt><dd><LeadCell lead={record} column={{ kind: "outcome" }}/></dd></div>
        <div className="min-w-0"><dt className="text-xs text-slate-600">Priority</dt><dd className="mt-1"><Link href={`/leads/${lead.id}#lead-priority`} aria-label={`View priority breakdown for ${lead.name}`} className="inline-flex rounded focus-visible:outline-2 focus-visible:outline-teal-600"><PriorityBadge lead={lead} compact/></Link></dd></div>
        <div className="min-w-0"><dt className="text-xs text-slate-600">Lead status</dt><dd>{lead.lead_status}</dd></div>
        <div className="min-w-0"><dt className="text-xs text-slate-600">Last contact</dt><dd>{lead.last_contact_date_text ?? "—"}</dd></div>
        <div className="min-w-0"><dt className="text-xs text-slate-600">Initiated</dt><dd>{lead.initiated_date_text ?? "—"}</dd></div>
        <div className="min-w-0"><dt className="text-xs text-slate-600">Direction</dt><dd>{lead.inbound_outbound ?? "—"}</dd></div>
        <div className="col-span-2 min-w-0"><dt className="text-xs text-slate-600">Remark</dt><dd>
          {lead.updated_at_text ? <RemarkCell leadId={lead.id} leadName={lead.name} text={lead.action_detail} version={lead.updated_at_text} surface="card"/> : lead.action_detail ?? "—"}
        </dd></div>
      </dl>
    </details>
  </article>;
}
