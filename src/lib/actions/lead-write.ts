import "server-only";

import { revalidatePath } from "next/cache";
import { sql, type Kysely, type Transaction } from "kysely";
import { db } from "@/lib/db/kysely";
import type { DB, LeadClosureReason, LeadFunnelStage } from "@/lib/db/schema";
import {
  bandRefusalFor, followedJobFor, guardErrorMessage, jobBand, LEAD_STAGE_GUARD_SQLSTATE,
  loadCurrentCycleJobs, type JobBand,
} from "@/lib/leads/job-band";
import { liveLeadSql } from "@/lib/leads/live-lead";
import { canOfferDecline, loadInvoiceFlags } from "@/lib/orders/extend";
import type { LeadBulkJobRef, LeadBulkOperation, LeadBulkResultRow, LeadBulkSkippedRow } from "@/lib/validation/lead-batch";

export const revalidateLead = (id: string) => {
  revalidatePath("/queue"); revalidatePath("/leads");
  revalidatePath(`/leads/${id}`); revalidatePath(`/leads/${id}/edit`);
};

export function revalidateCommittedLead(id: string) {
  try {
    revalidateLead(id);
  } catch {
    return;
  }
}

type BulkExecutor = Kysely<DB> | Transaction<DB>;

export type BulkLeadRow = {
  id: string;
  name: string;
  lead_ref: string;
  funnel_stage: LeadFunnelStage;
  closure_reason: LeadClosureReason | null;
  next_action_date_text: string | null;
  action_detail: string | null;
  dismissed_recommendations: string[];
  updated_at: string;
};

const bulkLeadSelect = [
  "leads.id",
  "customers.name as name",
  "leads.lead_ref",
  "leads.funnel_stage",
  "leads.closure_reason",
  sql<string | null>`leads.next_action_date::text`.as("next_action_date_text"),
  "leads.action_detail",
  "leads.dismissed_recommendations",
  sql<string>`leads.updated_at::text`.as("updated_at"),
] as const;

export function selectBulkLead(executor: BulkExecutor, id: string) {
  return executor.selectFrom("leads")
    .innerJoin("customers", "customers.id", "leads.customer_id")
    .select(bulkLeadSelect)
    .where("leads.id", "=", id)
    .where(liveLeadSql("leads"));
}

export async function lockBulkLead(trx: Transaction<DB>, id: string): Promise<BulkLeadRow | undefined> {
  return await selectBulkLead(trx, id).forUpdate("leads").executeTakeFirst() as BulkLeadRow | undefined;
}

export function lockLeadForWorkspaceWrite(trx: Transaction<DB>, id: string) {
  return selectBulkLead(trx, id)
    .select(["leads.last_outcome", "leads.assigned_consultant_id", "leads.owner_id"])
    .forUpdate("leads")
    .executeTakeFirst();
}

export function isClosedLeadStage(stage: LeadFunnelStage): boolean {
  return stage === "Won" || stage === "Lost" || stage === "Not Qualified";
}

export function unavailableBulkRow(id: string): LeadBulkSkippedRow {
  return {
    id,
    status: "skipped",
    reason: "unavailable",
    message: "This lead is unavailable. It may have been archived, merged, or deleted.",
  };
}

function jobRefForBand(band: JobBand): LeadBulkJobRef | undefined {
  const followed = followedJobFor(band);
  return followed ? { id: followed.id, display_id: followed.displayId, kind: followed.kind } : undefined;
}

export function lockedBulkRow(row: BulkLeadRow, band: JobBand, message: string): LeadBulkSkippedRow {
  const job = jobRefForBand(band);
  return {
    id: row.id,
    status: "skipped",
    reason: "stage_locked",
    message,
    name: row.name,
    lead_ref: row.lead_ref,
    updated_at: row.updated_at,
    ...(job ? { job } : {}),
  };
}

export function wonLockedBulkRow(row: BulkLeadRow): LeadBulkSkippedRow {
  return {
    id: row.id,
    status: "skipped",
    reason: "won_locked",
    message: "Won leads are handled one at a time through the order flow.",
    name: row.name,
    lead_ref: row.lead_ref,
    updated_at: row.updated_at,
  };
}

export function isStageGuardRace(error: unknown, target: string): boolean {
  const candidate = error as { code?: unknown } | null;
  return candidate?.code === LEAD_STAGE_GUARD_SQLSTATE || guardErrorMessage(error, target) !== null;
}

export async function postAuditVersion(trx: Transaction<DB>, leadId: string): Promise<string> {
  const row = await trx.selectFrom("leads")
    .select(sql<string>`leads.updated_at::text`.as("updated_at"))
    .where("id", "=", leadId)
    .executeTakeFirst();
  if (!row) throw new Error("Lead missing after update");
  return row.updated_at;
}

export async function stageGuardRaceSkip(id: string, target: string, error: unknown): Promise<LeadBulkSkippedRow> {
  let row: BulkLeadRow | undefined;
  let jobs: Awaited<ReturnType<typeof loadCurrentCycleJobs>> = [];
  try {
    [row, jobs] = await Promise.all([
      selectBulkLead(db, id).executeTakeFirst() as Promise<BulkLeadRow | undefined>,
      loadCurrentCycleJobs(db, id),
    ]);
  } catch {
    row = undefined;
    jobs = [];
  }
  const band = jobBand(jobs);
  const message = bandRefusalFor(band, target)
    ?? guardErrorMessage(error, target)
    ?? "This lead's stage is now owned by a quote or order.";
  if (!row) return { ...unavailableBulkRow(id), reason: "stage_locked", message };
  return lockedBulkRow(row, band, message);
}

export async function addQuoteDeclineAvailability(results: LeadBulkResultRow[], role: string, actorId: string) {
  const quoteSkips = results.flatMap(row => row.status === "skipped" && row.job?.kind === "quote" ? [row.job] : []);
  if (!quoteSkips.length) return;

  const ids = [...new Set(quoteSkips.map(job => job.id))];
  try {
    const [quotes, invoiceFlags] = await Promise.all([
      db.selectFrom("orders").select(["id", "consultant_id", "stage", "is_draft", "declined_at"]).where("id", "in", ids).execute(),
      loadInvoiceFlags(db, ids),
    ]);
    const byId = new Map(quotes.map(quote => [quote.id, quote]));
    for (const job of quoteSkips) {
      const quote = byId.get(job.id);
      job.can_decline = Boolean(quote && canOfferDecline(role, actorId, quote, invoiceFlags.get(job.id)));
    }
  } catch {
    // Quote navigation is still available. Eligibility lookup never changes the result of a lead write.
  }
}

export async function writeLeadStageEvent(
  trx: Transaction<DB>,
  leadId: string,
  actorId: string,
  fromStage: LeadFunnelStage,
  toStage: LeadFunnelStage,
) {
  await trx.insertInto("lead_stage_events").values({
    lead_id: leadId,
    from_stage: fromStage,
    to_stage: toStage,
    changed_at: new Date(),
    changed_by: actorId,
    source: "user",
  }).execute();
}

type StageOperation = Extract<LeadBulkOperation, { kind: "stage" }>;
type StageChanges = Partial<{
  funnel_stage: LeadFunnelStage;
  closure_reason: LeadClosureReason | null;
  next_action_date: string | null;
  action_detail: string | null;
}>;

export const stageWriteFields = ["funnel_stage", "closure_reason", "next_action_date", "action_detail"] as const;

export async function planLeadStageWrite(trx: Transaction<DB>, row: BulkLeadRow, operation: StageOperation): Promise<
  { ok: true; set: StageChanges } | { ok: false; refusal: LeadBulkSkippedRow }
> {
  const target = operation.funnel_stage;
  if (row.funnel_stage === "Won") return { ok: false, refusal: wonLockedBulkRow(row) };
  const set: StageChanges = {};
  if (target !== row.funnel_stage) {
    const band = jobBand(await loadCurrentCycleJobs(trx, row.id));
    const refusal = bandRefusalFor(band, target);
    if (refusal) return { ok: false, refusal: lockedBulkRow(row, band, refusal) };
    set.funnel_stage = target;
  }
  if (target === "Lost" || target === "Not Qualified") {
    const reason = operation.closure_reason ?? null;
    if (reason !== row.closure_reason) set.closure_reason = reason;
    if (row.next_action_date_text !== null) set.next_action_date = null;
    if (operation.action_detail && (row.action_detail === null || row.action_detail === "")) set.action_detail = operation.action_detail;
  } else if ((row.funnel_stage === "Lost" || row.funnel_stage === "Not Qualified") && row.closure_reason !== null) {
    set.closure_reason = null;
  }
  return { ok: true, set };
}
