import "server-only";
import { sql } from "kysely";
import { db } from "@/lib/db/kysely";
import { liveLeadSql } from "@/lib/leads/live-lead";
import { resolveEnquiryCohort, type EnquiryCohortActivityCycle, type EnquiryCohortJobCycle, type EnquiryCohortLatestStage } from "./enquiry-cohort";

export async function loadEnquiryCohort() {
  const [liveLeads, mergedLeads, markers, activityCycles, jobCycles, latestStageEvents] = await Promise.all([
    db.selectFrom("leads")
      .innerJoin("customers", "customers.id", "leads.customer_id")
      .select(["leads.id", "leads.cycle", "leads.first_initiated_at", "leads.funnel_stage", "leads.lead_status", "customers.name as name", "leads.lead_ref", "leads.primary_product"])
      .where(liveLeadSql())
      .execute(),
    db.selectFrom("leads")
      .select(["leads.id", "leads.merged_into_lead_id", "leads.merged_at", "leads.created_at", "leads.cycle", "leads.first_initiated_at"])
      .where("leads.merged_into_lead_id", "is not", null)
      .execute(),
    db.selectFrom("lead_stage_events as event")
      .innerJoin("leads", "leads.id", "event.lead_id")
      .select(["event.lead_id", "event.cycle", "event.kind", "event.from_stage", "event.changed_at"])
      .where(liveLeadSql())
      .where("event.kind", "in", ["reopened", "merged"])
      .execute(),
    sql<EnquiryCohortActivityCycle>`
      select distinct activity.lead_id, activity.cycle
        from (
          select lead_id, cycle from public.lead_stage_events where kind = 'stage'
          union all
          select lead_id, cycle from public.lead_interactions
          union all
          select lead_id, cycle from public.appointments
        ) activity
        inner join public.leads on leads.id = activity.lead_id
       where ${liveLeadSql()}
    `.execute(db).then(result => result.rows),
    sql<EnquiryCohortJobCycle>`
      select o.lead_id, coalesce(o.lead_cycle, 1) as cycle, min(o.created_at) as earliest_created_at,
        coalesce(bool_or(o.stage = 'order'), false) as has_order_stage
        from public.orders o
        inner join public.leads on leads.id = o.lead_id
       where ${liveLeadSql()} and not o.is_draft
       group by o.lead_id, coalesce(o.lead_cycle, 1)
    `.execute(db).then(result => result.rows),
    sql<EnquiryCohortLatestStage>`
      select distinct on (event.lead_id, coalesce(event.cycle, 1))
        event.lead_id, event.cycle, event.to_stage::text as to_stage
        from public.lead_stage_events event
        inner join public.leads on leads.id = event.lead_id
       where ${liveLeadSql()} and event.kind = 'stage'
       order by event.lead_id, coalesce(event.cycle, 1), event.changed_at desc, event.created_at desc, event.id desc
    `.execute(db).then(result => result.rows),
  ]);
  const displayByLeadId = new Map(liveLeads.map(lead => [lead.id, lead]));
  return resolveEnquiryCohort({
    liveLeads,
    mergedLeads,
    markers,
    activityCycles,
    jobCycles,
    latestStageEvents,
  }).map(enquiry => {
    const lead = displayByLeadId.get(enquiry.leadId)!;
    return {
      id: enquiry.leadId,
      leadId: enquiry.leadId,
      name: lead.name,
      lead_ref: lead.lead_ref,
      funnel_stage: lead.funnel_stage,
      lead_status: lead.lead_status,
      primary_product: lead.primary_product,
      cycle: enquiry.cycle,
      startedAt: enquiry.startedAt,
      basis: enquiry.basis,
      won: enquiry.won,
    };
  });
}

export type LoadedEnquiry = Awaited<ReturnType<typeof loadEnquiryCohort>>[number];
