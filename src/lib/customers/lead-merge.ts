import { sql, type Transaction } from "kysely";

import type { DB, LeadClosureReason, LeadFunnelStage, LeadStatus } from "../db/schema";
import { UserFacingError } from "../user-facing-error";

type Trx = Transaction<DB>;

export type LeadCycleMergeInput = {
  survivorId: string;
  loserIds: string[];
  actorId: string;
  source: "user" | "system" | "repair";
  now?: Date;
  /**
   * Runtime customer merge only: the two customers being merged in the same
   * transaction. Their leads may still sit on different customers here (the
   * one-live-lead-per-customer index forbids moving first); every lead must
   * belong to one of these customers.
   */
  mergingCustomerIds?: readonly string[];
};

export type LeadCycleMergeResult = {
  survivorId: string;
  loserIds: string[];
  survivorCycle: number;
  loserCycles: Record<string, { baseCycle: number; cycleCount: number }>;
};

type LeadForCycleMerge = {
  id: string;
  customer_id: string;
  cycle: number;
  created_at: Date;
  closure_reason: LeadClosureReason | null;
  funnel_stage: LeadFunnelStage;
  is_archived: boolean;
  lead_ref: string;
  lead_status: LeadStatus;
  merged_into_lead_id: string | null;
  source: string | null;
  owner_id: string | null;
};

const mergeColumns = [
  "id", "customer_id", "cycle", "created_at", "closure_reason", "funnel_stage", "is_archived",
  "lead_ref", "lead_status", "merged_into_lead_id", "source", "owner_id",
] as const;

/**
 * E-B1: renumbering a lead's enquiries moves jobs (lead_cycle) before
 * leads.cycle holds its final value, so the orders derive trigger would read
 * a stale cycle. The trigger honours this transaction-local flag; the caller
 * restores the previous value and derives once after leads.cycle is final.
 * Returns the previous value for restoreLeadDerive.
 */
export async function suspendLeadDerive(trx: Trx): Promise<string> {
  const result = await sql<{ previous: string | null }>`
    select coalesce(current_setting('app.lead_derive_suspended', true), '') as previous,
           set_config('app.lead_derive_suspended', 'on', true) as now_set
  `.execute(trx);
  return result.rows[0]?.previous ?? "";
}

export async function restoreLeadDerive(trx: Trx, previous: string): Promise<void> {
  await sql`select set_config('app.lead_derive_suspended', ${previous}, true)`.execute(trx);
}

/** Derive one lead's stage from its current-enquiry jobs (ignores the suspend flag). */
export async function deriveLeadFromJobs(trx: Trx, leadId: string): Promise<void> {
  await sql`select public.derive_lead_from_jobs(${leadId}::uuid)`.execute(trx);
}

/** "final stage Lost (Price / Budget), source Telegram, owner Sam" for merged/reopened notes (PM 3). */
export function priorEnquiryFacts(lead: {
  funnel_stage: string;
  closure_reason: string | null;
  source: string | null;
}, ownerName: string | null): string {
  const stage = lead.closure_reason && (lead.funnel_stage === "Lost" || lead.funnel_stage === "Not Qualified")
    ? `${lead.funnel_stage} (${lead.closure_reason})`
    : lead.funnel_stage;
  return [
    `final stage ${stage}`,
    `source ${lead.source ?? "not recorded"}`,
    `owner ${ownerName ?? "unassigned"}`,
  ].join(", ");
}

async function lockLeads(trx: Trx, ids: string[]): Promise<LeadForCycleMerge[]> {
  const leads: LeadForCycleMerge[] = [];
  for (const id of [...ids].sort()) {
    const lead = await trx.selectFrom("leads")
      .select(mergeColumns)
      .where("id", "=", id)
      .forUpdate()
      .executeTakeFirst();
    if (!lead) throw new UserFacingError("One of these leads is no longer available.");
    leads.push(lead as LeadForCycleMerge);
  }
  return leads;
}

/**
 * Fold loser enquiries into the survivor as earlier cycles. The routine only
 * knows about database rows; caller-specific preview/reporting stays outside,
 * which keeps this module usable from both the repair script and runtime merge.
 * Rows are renumbered before leads.cycle, and leads.cycle is written last so
 * the cycle-aware interaction refresh sees the final layout. The orders
 * derive trigger is suspended for the whole renumbering (it would read a
 * stale leads.cycle); the survivor is derived once against the final layout,
 * so a job-less current enquiry keeps its manual stage and a merged-away
 * lead gains no events.
 */
export async function mergeLeadsIntoCycles(
  trx: Trx,
  input: LeadCycleMergeInput,
): Promise<LeadCycleMergeResult> {
  const loserIds = [...new Set(input.loserIds)].filter((id) => id !== input.survivorId);
  if (loserIds.length === 0) throw new UserFacingError("Choose at least one other lead to merge.");

  const locked = await lockLeads(trx, [input.survivorId, ...loserIds]);
  const survivor = locked.find((lead) => lead.id === input.survivorId)!;
  const losersInput = locked.filter((lead) => lead.id !== input.survivorId);
  if (survivor.merged_into_lead_id || survivor.is_archived) {
    throw new UserFacingError("The surviving lead is no longer active.");
  }
  if (losersInput.some((lead) => lead.merged_into_lead_id)) {
    throw new UserFacingError("One of these leads has already been merged.");
  }
  const customerIds = new Set(locked.map((lead) => lead.customer_id));
  const merging = input.mergingCustomerIds ? new Set(input.mergingCustomerIds) : null;
  if (merging ? [...customerIds].some((id) => !merging.has(id)) : customerIds.size !== 1) {
    throw new UserFacingError("Leads can only be cycle-merged when they belong to the same customer.");
  }

  const allIds = locked.map((lead) => lead.id);
  const scheduled = await sql<{ count: string | number }>`
    select count(*)::int as count
      from public.appointments
     where lead_id = any(${allIds}::uuid[])
       and status = 'scheduled'
  `.execute(trx);
  if (Number(scheduled.rows[0]?.count ?? 0) > 1) {
    throw new UserFacingError("These leads have more than one scheduled appointment. Resolve the appointments before merging them.");
  }

  const ownerIds = [...new Set(locked.map((lead) => lead.owner_id).filter((id): id is string => Boolean(id)))];
  const owners = ownerIds.length
    ? await trx.selectFrom("profiles").select(["id", "full_name"]).where("id", "in", ownerIds).execute()
    : [];
  const ownerName = new Map(owners.map((owner) => [owner.id, owner.full_name]));

  const previousSuspend = await suspendLeadDerive(trx);

  const losers = [...losersInput].sort((a, b) => {
    const byCreated = a.created_at.getTime() - b.created_at.getTime();
    return byCreated !== 0 ? byCreated : a.id.localeCompare(b.id);
  });
  const loserCycles: LeadCycleMergeResult["loserCycles"] = {};
  let priorCycles = 0;
  for (const loser of losers) {
    loserCycles[loser.id] = { baseCycle: priorCycles, cycleCount: loser.cycle };
    priorCycles += loser.cycle;
  }
  const survivorOffset = priorCycles;
  const survivorCycle = survivor.cycle + survivorOffset;
  const now = input.now ?? new Date();

  if (survivorOffset > 0) {
    // The survivor's own timeline moves after every loser timeline. Null is
    // treated as cycle 1 only for rows written in the short expand window.
    await sql`
      update public.lead_stage_events
         set cycle = coalesce(cycle, 1) + ${survivorOffset}
       where lead_id = ${survivor.id}::uuid
    `.execute(trx);
    await sql`
      update public.lead_interactions
         set cycle = coalesce(cycle, 1) + ${survivorOffset}
       where lead_id = ${survivor.id}::uuid
    `.execute(trx);
    await sql`
      update public.appointments
         set cycle = coalesce(cycle, 1) + ${survivorOffset}
       where lead_id = ${survivor.id}::uuid
    `.execute(trx);
    await sql`
      update public.appointment_events
         set cycle = coalesce(cycle, 1) + ${survivorOffset}
       where lead_id = ${survivor.id}::uuid
    `.execute(trx);
    await sql`
      update public.orders
         set lead_cycle = coalesce(lead_cycle, 1) + ${survivorOffset}
       where lead_id = ${survivor.id}::uuid
    `.execute(trx);
    await sql`
      update public.lead_import_baselines
         set cycle = coalesce(cycle, 1) + ${survivorOffset}
       where lead_id = ${survivor.id}::uuid
    `.execute(trx);
  }

  for (const loser of losers) {
    const { baseCycle, cycleCount } = loserCycles[loser.id];
    const loserWasOpen = !loser.is_archived
      && (loser.lead_status === "Active" || loser.lead_status === "Unresponsive");

    await sql`
      update public.lead_stage_events
         set lead_id = ${survivor.id}::uuid,
             cycle = ${baseCycle} + coalesce(cycle, 1)
       where lead_id = ${loser.id}::uuid
    `.execute(trx);
    await sql`
      update public.lead_interactions
         set lead_id = ${survivor.id}::uuid,
             cycle = ${baseCycle} + coalesce(cycle, 1)
       where lead_id = ${loser.id}::uuid
    `.execute(trx);

    // A future scheduled appointment belongs to the enquiry the consultant
    // will actually work. Its historical events keep the cycle in which they
    // happened.
    await sql`
      update public.appointments
         set lead_id = ${survivor.id}::uuid,
             cycle = case
               when status = 'scheduled' then ${survivorCycle}
               else ${baseCycle} + coalesce(cycle, 1)
             end
       where lead_id = ${loser.id}::uuid
    `.execute(trx);
    await sql`
      update public.appointment_events
         set lead_id = ${survivor.id}::uuid,
             cycle = ${baseCycle} + coalesce(cycle, 1)
       where lead_id = ${loser.id}::uuid
    `.execute(trx);

    if (!loserWasOpen) {
      // A quote belonging to an already-closed enquiry is not revived by the
      // merge and cannot remain live outside the survivor's current cycle
      // (P1). Close it in its own historical cycle before moving the row.
      const reason = loser.closure_reason ?? "Other";
      const liveQuotes = await trx.selectFrom("orders")
        .select(["id", "current_status"])
        .where("lead_id", "=", loser.id)
        .where("stage", "=", "quote")
        .where("is_draft", "=", false)
        .forUpdate()
        .execute();
      for (const quote of liveQuotes) {
        await trx.insertInto("order_status_events").values({
          order_id: quote.id,
          status: quote.current_status,
          note: `[QUOTE DECLINED] ${reason} — Closed because lead ${loser.lead_ref} was merged into ${survivor.lead_ref}.`,
          created_by: input.actorId,
        }).execute();
        await trx.updateTable("orders").set({
          declined_at: now,
          declined_by: input.actorId,
          declined_reason: reason,
          declined_note: `Closed because lead ${loser.lead_ref} was merged into ${survivor.lead_ref}.`,
        }).where("id", "=", quote.id).execute();
      }
    }

    if (loserWasOpen) {
      await sql`
        update public.orders
           set lead_id = ${survivor.id}::uuid,
               lead_cycle = ${survivorCycle}
         where lead_id = ${loser.id}::uuid
           and stage = 'quote'
      `.execute(trx);
    }
    await sql`
      update public.orders
         set lead_id = ${survivor.id}::uuid,
             lead_cycle = ${baseCycle} + coalesce(lead_cycle, 1)
       where lead_id = ${loser.id}::uuid
    `.execute(trx);

    // lead_import_baselines is keyed only by lead_id, so multiple loser
    // baselines cannot coexist on the survivor. They remain on the merged
    // loser rows as historical import evidence; the survivor baseline above
    // is the one that renumbers with the live timeline.

    await trx.insertInto("lead_stage_events").values({
      lead_id: survivor.id,
      cycle: baseCycle + cycleCount,
      from_stage: loser.funnel_stage,
      to_stage: loser.funnel_stage,
      changed_at: now,
      changed_by: input.actorId,
      source: input.source,
      kind: "merged",
      counts_as_appointment_conversion: false,
      note: `Merged lead ${loser.lead_ref} into this lead as enquiry ${baseCycle + cycleCount} — ${priorEnquiryFacts(loser, loser.owner_id ? ownerName.get(loser.owner_id) ?? null : null)}.`,
    }).execute();
  }

  await trx.updateTable("leads").set({
    merged_into_lead_id: survivor.id,
    merged_at: now,
    is_archived: true,
    updated_at: now,
  }).where("id", "in", losers.map((lead) => lead.id)).execute();

  // At most one scheduled appointment exists across the group (checked above);
  // whichever lead owned it, it is the survivor's live current-cycle booking.
  await sql`
    update public.appointments
       set cycle = ${survivorCycle}
     where lead_id = ${survivor.id}::uuid
       and status = 'scheduled'
  `.execute(trx);

  // Cycle is intentionally last: the AFTER UPDATE trigger and this explicit
  // refresh both evaluate the fully renumbered current cycle.
  await trx.updateTable("leads").set({
    cycle: survivorCycle,
    updated_at: now,
  }).where("id", "=", survivor.id).execute();
  await restoreLeadDerive(trx, previousSuspend);
  // One derivation against the final layout: carried quotes now drive the
  // survivor; earlier enquiries' jobs never do (E-B1).
  await deriveLeadFromJobs(trx, survivor.id);
  await sql`select public.refresh_lead_interaction_state(${survivor.id}::uuid)`.execute(trx);

  return {
    survivorId: survivor.id,
    loserIds: losers.map((lead) => lead.id),
    survivorCycle,
    loserCycles,
  };
}
