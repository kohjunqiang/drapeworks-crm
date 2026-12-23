"use client";

import Link from "next/link";
import { useTransition, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Ellipsis, Lock } from "lucide-react";
import { Popover } from "@base-ui/react/popover";

import { PriorityBadge } from "@/components/leads/priority";
import { QuickEditLead } from "@/components/leads/phase16-forms";
import { FunnelStagePill } from "@/components/leads/funnel-stage-pill";
import { FollowUpLabel } from "@/components/leads/follow-up-label";
import { PastCustomerBadge } from "@/components/customers/past-customer-badge";
import { archiveLead } from "@/lib/actions/leads";
import { LEAD_OUTCOMES, type FunnelStage } from "@/lib/leads/funnel-types";
import { isClosedLeadStage } from "@/lib/leads/priority";
import type { FollowedJob } from "@/lib/leads/job-band";
import type { SgDate } from "@/lib/leads/sg-date";
import { QueueQuoteExpiryNotice } from "@/components/leads/queue-quote-expiry";
import { RemarkCell } from "@/components/leads/remark-cell";
import { LeadBulkSelectCheckbox, useLeadBulkSelection } from "@/components/leads/bulk-selection";
import type { QueueQuoteExpiryAction } from "@/lib/leads/queue-quote-expiry";
import { LeadCell, type LeadCellRecord } from "@/components/leads/lead-cell";
import { LogPopover } from "@/components/leads/log-popover";

type LeadRow = import("@/lib/leads/priority").PriorityInput & import("@/lib/leads/priority").StoredPriority & {
  inbound_outbound?: string | null; created_date_text?: string; initiated_date_text?: string | null; last_contact_date_text?: string | null;
  id: string; lead_ref: string; name: string; funnel_stage: FunnelStage; lead_status: string;
  last_outcome: string | null; mobile?: string | null; development?: string | null;
  contact_channel: string; source?: string | null; primary_product?: string | null;
  next_action_date_text: string | null; move_in_date_text?: string | null;
  action_detail: string | null; updated_at_text?: string;
  /** Phase 18 §E: live sent quotes' sum, else the estimated value. */
  priority_value_cents?: number | null;
  closure_reason?: string | null; assigned_consultant_id: string | null; owner_id: string | null;
};

export function LeadFollowedJobNote({ job, touch = false }: { job?: FollowedJob | null; touch?: boolean }) {
  if (!job) return null;
  return <div className="mt-1 text-[10px] text-slate-500">
    <Link href={`/orders/${job.id}`} className={`inline-flex items-center gap-1 rounded hover:text-teal-700 hover:underline focus-visible:outline-2 focus-visible:outline-teal-600 ${touch ? "min-h-11" : ""}`}>
      <Lock size={12} aria-hidden="true" className="shrink-0"/>
      <span>follows {job.kind} <strong>{job.displayId}</strong></span>
    </Link>
  </div>;
}

export function LeadPastCustomerBadge({ customerId }: { customerId?: string | null }) {
  if (!customerId) return null;
  return <div className="mt-1">
    <PastCustomerBadge customerId={customerId} className="bg-violet-50! text-violet-700! ring-1 ring-violet-200 hover:bg-violet-100!"/>
  </div>;
}

export function leadCellRecord(lead: Pick<LeadRow, "id" | "name" | "updated_at_text" | "funnel_stage" | "last_outcome" | "next_action_date_text" | "assigned_consultant_id" | "owner_id" | "action_detail">): LeadCellRecord {
  return {
    id: lead.id, name: lead.name, version: lead.updated_at_text, funnel_stage: lead.funnel_stage,
    last_outcome: LEAD_OUTCOMES.find(outcome => outcome === lead.last_outcome) ?? null,
    next_action_date: lead.next_action_date_text, owner_id: lead.assigned_consultant_id ?? lead.owner_id, remark: lead.action_detail,
  };
}

export function LeadNextStep({ lead, action, due, today, quoteExpiry, density }: {
  lead: LeadCellRecord; action?: string; due?: string; today?: SgDate;
  quoteExpiry: QueueQuoteExpiryAction | null; density: "row" | "card";
}) {
  const selection = useLeadBulkSelection();
  const dueClass = due === "Overdue" ? "bg-red-50 text-red-800" : due === "Due Today" ? "bg-teal-50 text-teal-800" : due === "Upcoming" ? "bg-blue-50 text-blue-800" : "bg-slate-100 text-slate-600";
  return <div className="min-w-0">
    <p className="font-semibold leading-snug text-slate-800 [overflow-wrap:anywhere]">{action ?? "—"}</p>
    <div className="flex flex-wrap items-center gap-x-1.5">
      <LeadCell lead={lead} column={{ kind: "next_action_date", today }}/>
      {due && <span className={`inline-flex rounded-full px-1.5 py-0.5 text-[11px] font-medium ${dueClass}`}>
        {due}
      </span>}
    </div>
    {quoteExpiry && <div inert={selection?.busy || selection?.gridActive || undefined}><QueueQuoteExpiryNotice expiry={quoteExpiry} density={density}/></div>}
  </div>;
}

const actionItem = "flex min-h-10 max-[760px]:min-h-11 w-full items-center rounded-md px-2 text-sm font-medium text-slate-700 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-teal-600";

/** The row menu's shortcut to the lead's Appointment section; none once the lead is closed. */
export function appointmentMenuLabel(stage: FunnelStage): string | null {
  if (isClosedLeadStage(stage)) return null;
  return stage === "Attend Appointment" ? "View appointment" : "Book appointment";
}

export function LeadRowActions({ id, name, stage, canArchive, children }: { id: string; name: string; stage: FunnelStage; canArchive: boolean; children?: ReactNode }) {
  const selection = useLeadBulkSelection();
  const appointmentLabel = appointmentMenuLabel(stage);
  const locked = selection?.busy || selection?.gridActive;
  return <div className="flex shrink-0 items-center justify-end gap-1">
    {children}
    <Popover.Root>
      <Popover.Trigger type="button" aria-label={`More actions for ${name}`} disabled={locked}
        className="inline-grid size-9 shrink-0 place-items-center rounded-lg text-slate-700 hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-teal-600 disabled:opacity-50 max-[760px]:size-11">
        <Ellipsis aria-hidden="true" className="size-4"/>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner sideOffset={4} align="end" className="z-50">
          <Popover.Popup className="min-w-36 rounded-lg border border-slate-200 bg-white p-1.5 shadow-md outline-none">
            <Popover.Title className="sr-only">Actions for {name}</Popover.Title>
            {appointmentLabel && <Link className={actionItem} href={`/leads/${id}#appointment`}>{appointmentLabel}</Link>}
            <Link className={actionItem} href={`/leads/${id}`}>Details</Link>
            <Link className={actionItem} href={`/leads/${id}/edit`}>Edit</Link>
            {canArchive && <ArchiveLeadButton leadId={id} leadName={name} menuItem/>}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  </div>;
}

export function EditableLeadRow({ lead, consultants, variant, ownerName, actionLabel, moveInDisplay, lastContactText, dueLabel, followUpLabel, quoteExpiry = null, pastCustomerId = null, followedJob, today, canArchive = true }: {
  lead: LeadRow; consultants: { id: string; full_name: string | null }[]; variant: "work" | "all";
  ownerName: string; actionLabel?: string; moveInDisplay?: string; lastContactText?: string; dueLabel?: string; followUpLabel?: string | null;
  quoteExpiry?: QueueQuoteExpiryAction | null;
  /** Set when the lead gets the Past customer badge (links to the customer page). */
  pastCustomerId?: string | null;
  followedJob?: FollowedJob | null;
  today?: SgDate;
  canArchive?: boolean;
}) {
  const bulkSelection = useLeadBulkSelection();
  const bulkSelected = bulkSelection?.isSelected(lead.id) ?? false;
  const locked = Boolean(bulkSelection?.busy || bulkSelection?.gridActive);
  const priority = <td className="px-2 py-2"><Link href={`/leads/${lead.id}#lead-priority`} aria-label={`View priority breakdown for ${lead.name}`} className="inline-flex rounded hover:opacity-80 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600"><PriorityBadge lead={lead} compact/></Link></td>;
  // Single-row edit/archive compete with an in-flight batch save — disable them.
  const actions = <div inert={locked || undefined} className={`flex items-center justify-end gap-1.5 ${locked ? "opacity-50" : ""}`}><QuickEditLead lead={lead} consultants={consultants} trigger="edit"/><ArchiveLeadButton leadId={lead.id} leadName={lead.name}/></div>;
  if (variant === "work") return <tr className="border-b last:border-b-0 hover:bg-slate-50/70"><td className="px-2 py-3"><span inert={locked || undefined} className={locked ? "opacity-50" : ""}><QuickEditLead lead={lead} consultants={consultants} trigger="name"/></span><div className="text-xs text-slate-500">{lead.lead_ref}</div><FollowUpLabel label={followUpLabel}/>{pastCustomerId ? <div className="mt-1"><PastCustomerBadge customerId={pastCustomerId}/></div> : null}</td><td className="px-2 py-3 font-medium"><span className="font-medium">{actionLabel}</span>{quoteExpiry ? <QueueQuoteExpiryNotice expiry={quoteExpiry} density="row"/> : null}</td><td className="px-2 py-3"><FunnelStagePill stage={lead.funnel_stage}/></td><td className="max-w-64 p-3 text-slate-600">{lead.action_detail ?? "—"}</td><td className="px-2 py-3">{lead.next_action_date_text ?? "—"}</td>{priority}<td className="px-2 py-3">{moveInDisplay ?? "—"}</td><td className="px-2 py-3">{lead.priority_value_cents ? `$${(lead.priority_value_cents / 100).toLocaleString("en-SG", { minimumFractionDigits: 2 })}` : "—"}</td><td className="px-2 py-3">{lastContactText ?? "—"}</td><td className="px-2 py-3">{ownerName}</td><td className="px-2 py-3">{actions}</td></tr>;
  const record = leadCellRecord(lead);
  return <tr className={`border-b border-slate-200 align-top last:border-b-0 ${bulkSelected ? "bg-teal-50" : "hover:bg-slate-50/70"}`}>
    <td className="px-1 py-1"><LeadBulkSelectCheckbox leadId={lead.id} leadName={lead.name}/></td>
    <td className="px-2 py-2">
      <Link href={`/leads/${lead.id}`} className="font-semibold text-teal-800 hover:underline focus-visible:outline-2 focus-visible:outline-teal-600 [overflow-wrap:anywhere]">{lead.name}</Link>
      <div className="font-mono text-[11px] text-slate-500">{lead.lead_ref}</div><FollowUpLabel label={followUpLabel}/><LeadPastCustomerBadge customerId={pastCustomerId}/>
    </td>
    <td className="px-2 py-2"><LeadCell lead={record} column={{ kind: "stage" }}/><LeadFollowedJobNote job={followedJob}/></td>
    <td className="px-2 py-2"><LeadNextStep lead={record} action={actionLabel} due={dueLabel} today={today} quoteExpiry={quoteExpiry} density="row"/></td>
    <td className="px-2 py-2"><LeadCell lead={record} column={{ kind: "outcome" }}/></td>
    <td className="px-2 py-2"><LeadCell lead={record} column={{ kind: "owner", name: ownerName, options: consultants }}/></td>
    <td className="px-2 py-2"><Link href={`/leads/${lead.id}#lead-priority`} className="inline-flex rounded-full hover:opacity-80 focus-visible:outline-2 focus-visible:outline-teal-600">
      <PriorityBadge lead={lead} gradeOnly/>
      <span className="sr-only">View priority breakdown for {lead.name}</span>
    </Link></td>
    <td className="px-2 py-2">{lead.updated_at_text ? <RemarkCell leadId={lead.id} leadName={lead.name} text={lead.action_detail} version={lead.updated_at_text} surface="table"/> : <span className="[overflow-wrap:anywhere]">{lead.action_detail ?? "—"}</span>}</td>
    <td className="px-2 py-1"><LeadRowActions id={lead.id} name={lead.name} stage={lead.funnel_stage} canArchive={canArchive}><LogPopover lead={record} today={today}/></LeadRowActions></td>
  </tr>;
}

export function ArchiveLeadButton({ leadId, leadName, fullWidth = false, menuItem = false }: { leadId: string; leadName: string; fullWidth?: boolean; menuItem?: boolean }) {
  const [pending, startTransition] = useTransition();
  const router = useRouter();
  const selection = useLeadBulkSelection();
  const remove = () => {
    if (!window.confirm(`Archive ${leadName}? The lead will be removed from the workspace and analytics.`)) return;
    if (selection && !selection.beginWrite()) return;
    startTransition(async () => {
      try {
        await archiveLead({ lead_id: leadId });
        toast.success(`${leadName} archived`);
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Could not archive lead");
      } finally {
        if (selection) selection.finishWrite();
        else router.refresh();
      }
    });
  };
  return <button type="button" disabled={pending || selection?.busy || selection?.gridActive} onClick={remove}
    className={menuItem ? `${actionItem} text-red-700 disabled:opacity-50` : `inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 ${fullWidth ? "h-11 w-full text-sm" : "h-8 px-2.5 text-xs"}`}>
    {pending ? "Archiving…" : "Archive"}
  </button>;
}
