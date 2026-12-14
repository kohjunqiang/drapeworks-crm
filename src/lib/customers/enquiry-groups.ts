import type { Kysely, Transaction } from "kysely";

import type { DB } from "@/lib/db/schema";
import { loadQuoteValidDaysDefault } from "@/lib/leads/current-quotes";
import { buildEarlierEnquiries, loadLeadJobs, type EnquiryEvent, type EnquiryJob } from "@/lib/leads/enquiries";
import type { SgDate } from "@/lib/leads/sg-date";

type Executor = Kysely<DB> | Transaction<DB>;

// PM 4 (Phase 18 Outcome 3 / §A): the customer page lists the customer's
// quotes and orders grouped by enquiry — each lead's current enquiry first,
// then its earlier ones newest first — with how each enquiry ended.

export type CustomerEnquiryLead = {
  id: string;
  leadRef: string;
  cycle: number;
  funnelStage: string;
};

export type CustomerEnquiryGroup = {
  leadId: string;
  leadRef: string;
  cycle: number;
  current: boolean;
  /** The current enquiry's stage, or the stage an earlier one ended in. */
  outcome: string | null;
  from: SgDate | null;
  to: SgDate | null;
  jobs: EnquiryJob[];
};

export function customerEnquiryGroups(
  leads: readonly CustomerEnquiryLead[],
  jobsByLead: ReadonlyMap<string, readonly EnquiryJob[]>,
  eventsByLead: ReadonlyMap<string, readonly EnquiryEvent[]>,
): CustomerEnquiryGroup[] {
  return leads.flatMap((lead) => {
    const jobs = jobsByLead.get(lead.id) ?? [];
    const events = eventsByLead.get(lead.id) ?? [];
    const current: CustomerEnquiryGroup = {
      leadId: lead.id,
      leadRef: lead.leadRef,
      cycle: lead.cycle,
      current: true,
      outcome: lead.funnelStage,
      from: null,
      to: null,
      jobs: jobs.filter((job) => (job.cycle ?? 1) === lead.cycle),
    };
    const earlier = buildEarlierEnquiries(lead.cycle, events, [], jobs).map((enquiry): CustomerEnquiryGroup => ({
      leadId: lead.id,
      leadRef: lead.leadRef,
      cycle: enquiry.cycle,
      current: false,
      outcome: enquiry.ended,
      from: enquiry.from,
      to: enquiry.to,
      jobs: enquiry.jobs,
    }));
    return [current, ...earlier];
  });
}

/**
 * The customer page's groups, read from the database: each lead's submitted
 * quotes and orders (loadLeadJobs) and its stage events. `groupedJobIds` are
 * the jobs that landed in a group, so the page can list the rest separately.
 */
export async function loadCustomerEnquiryGroups(
  executor: Executor,
  leads: readonly CustomerEnquiryLead[],
): Promise<{ groups: CustomerEnquiryGroup[]; groupedJobIds: Set<string> }> {
  if (!leads.length) return { groups: [], groupedJobIds: new Set() };
  const validDays = await loadQuoteValidDaysDefault(executor);
  const leadJobs = new Map<string, EnquiryJob[]>();
  for (const lead of leads) leadJobs.set(lead.id, await loadLeadJobs(executor, lead.id, validDays));
  const stageEvents = await executor.selectFrom("lead_stage_events")
    .select([
      "lead_stage_events.lead_id as lead_id",
      "lead_stage_events.cycle as cycle",
      "lead_stage_events.kind as kind",
      "lead_stage_events.from_stage as from_stage",
      "lead_stage_events.to_stage as to_stage",
      "lead_stage_events.changed_at as changed_at",
      "lead_stage_events.note as note",
    ])
    .where("lead_stage_events.lead_id", "in", leads.map((lead) => lead.id))
    .orderBy("lead_stage_events.changed_at", "asc")
    .execute();
  const eventsByLead = new Map<string, EnquiryEvent[]>();
  for (const event of stageEvents) eventsByLead.set(event.lead_id, [...(eventsByLead.get(event.lead_id) ?? []), event]);
  return {
    groups: customerEnquiryGroups(leads, leadJobs, eventsByLead),
    groupedJobIds: new Set([...leadJobs.values()].flatMap((rows) => rows.map((row) => row.id))),
  };
}
