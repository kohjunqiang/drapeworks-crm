import { sql, type Kysely, type Transaction } from "kysely";

import type { DB } from "@/lib/db/schema";
import { FUNNEL_STAGES, type FunnelStage } from "@/lib/leads/funnel-types";

// Phase 18 §D: while a live job exists in the lead's current enquiry cycle,
// the lead's stage follows its jobs. The database derive trigger moves the
// lead and the guard trigger (`lead_stage_owned_by_job`, SQLSTATE P18BG)
// refuses a contradictory manual stage. Actions check the same band before
// writing, so the readable message works before the guard ships, and map the
// guard's error to the same message after.

export type BandJob = {
  id: string;
  display_id: string;
  stage: string;
  current_status: string;
  created_at: Date | string;
};

export type JobBand =
  | { kind: "none" }
  | { kind: "order"; job: BandJob; allowed: readonly FunnelStage[] }
  | { kind: "sent"; job: BandJob; allowed: readonly FunnelStage[] }
  | { kind: "draft"; job: BandJob; allowed: readonly FunnelStage[] };

export const LEAD_STAGE_GUARD_SQLSTATE = "P18BG";

/** Accept on customer-confirmed while a quote is live (Phase 18 §D). */
export const ASK_ADMIN_FOR_DEPOSIT = "Ask an admin to record the deposit. The lead becomes Won when the deposit is recorded.";
/** deleteLead refusals (Phase 18 E9). */
export const DELETE_LEAD_HAS_JOBS = "This lead has quotes or orders, so it cannot be deleted. Archive it instead.";
export const DELETE_LEAD_HAS_MERGED = "Other leads were merged into this lead as earlier enquiries, so it cannot be deleted. Archive it instead.";
/** E-N2: a merged-away lead is the survivor's earlier-enquiry history. */
export const DELETE_LEAD_MERGED_AWAY = "This lead was merged into another lead as an earlier enquiry, so it cannot be deleted.";

const createdAtMs = (job: BandJob) => new Date(job.created_at).getTime();

/** The newest job, matching the guard's `order by created_at desc, id desc`. */
function newest(jobs: BandJob[]): BandJob {
  return [...jobs].sort((a, b) => createdAtMs(b) - createdAtMs(a) || b.id.localeCompare(a.id))[0];
}

/** Live = quote or order (not declined). Drafts are excluded by the loader. */
export function liveJobs(jobs: readonly BandJob[]): BandJob[] {
  return jobs.filter((job) => job.stage === "quote" || job.stage === "order");
}

/**
 * The allowed band for the lead's current-cycle non-draft jobs. All-declined
 * and job-less leads have no lock ("none"): a consultant may move them freely.
 */
export function jobBand(jobs: readonly BandJob[]): JobBand {
  const orders = jobs.filter((job) => job.stage === "order");
  if (orders.length) return { kind: "order", job: newest(orders), allowed: ["Won"] };
  const sent = jobs.filter((job) => job.stage === "quote" && job.current_status === "quotation_sent");
  if (sent.length) return { kind: "sent", job: newest(sent), allowed: ["Decision Pending", "Collect Deposit"] };
  const drafts = jobs.filter((job) => job.stage === "quote" && job.current_status === "order_recorded");
  if (drafts.length) return { kind: "draft", job: newest(drafts), allowed: ["Send Quotation"] };
  return { kind: "none" };
}

const stageRank = (stage: string) => FUNNEL_STAGES.indexOf(stage as FunnelStage);

/**
 * The readable refusal for moving a lead to `target`, or null when the band
 * allows it. Copy per Phase 18 PM S9 / UI B.
 */
export function bandRefusalFor(band: JobBand, target: string): string | null {
  if (band.kind === "none") return null;
  if ((band.allowed as readonly string[]).includes(target)) return null;
  const id = band.job.display_id;
  if (band.kind === "order") return `This lead follows order ${id} and stays Won.`;
  if (target === "Lost" || target === "Not Qualified") {
    return `This lead follows quote ${id}. Decline the quote to mark it lost.`;
  }
  if (target === "Won") {
    return `This lead follows quote ${id}. It becomes Won when an admin records the deposit.`;
  }
  const first = band.allowed[0];
  if (stageRank(target) < stageRank(first) || band.kind === "sent") {
    return `This lead follows quote ${id} and can't move before ${first}.`;
  }
  // A draft quote with a later target (Decision Pending / Collect Deposit).
  return `This lead follows quote ${id}. It moves to Decision Pending when the quote is confirmed sent.`;
}

/** The job a lead's stage follows (for "Follows quote DW-…" and its link). */
export type FollowedJob = { id: string; displayId: string; kind: "quote" | "order" };

export function followedJobFor(band: JobBand): FollowedJob | null {
  if (band.kind === "none") return null;
  return { id: band.job.id, displayId: band.job.display_id, kind: band.kind === "order" ? "order" : "quote" };
}

export function bandRefusal(jobs: readonly BandJob[], target: string): string | null {
  return bandRefusalFor(jobBand(jobs), target);
}

type Executor = Kysely<DB> | Transaction<DB>;

/** Current-cycle, non-draft jobs of a lead (declined included). */
export async function loadCurrentCycleJobs(executor: Executor, leadId: string): Promise<BandJob[]> {
  return executor.selectFrom("orders")
    .innerJoin("leads", "leads.id", "orders.lead_id")
    .select(["orders.id", "orders.display_id", "orders.stage", "orders.current_status", "orders.created_at"])
    .where("orders.lead_id", "=", leadId)
    .where(sql<boolean>`orders.lead_cycle = leads.cycle`)
    .where("orders.is_draft", "=", false)
    .execute();
}

/** Batch form of loadCurrentCycleJobs for several leads at once. */
export async function loadCurrentCycleJobsByLead(
  executor: Executor,
  leadIds: readonly string[],
): Promise<Map<string, BandJob[]>> {
  const byLead = new Map<string, BandJob[]>();
  if (!leadIds.length) return byLead;
  const rows = await executor.selectFrom("orders")
    .innerJoin("leads", "leads.id", "orders.lead_id")
    .select(["orders.lead_id", "orders.id", "orders.display_id", "orders.stage", "orders.current_status", "orders.created_at"])
    .where("orders.lead_id", "in", [...leadIds])
    .where(sql<boolean>`orders.lead_cycle = leads.cycle`)
    .where("orders.is_draft", "=", false)
    .execute();
  for (const { lead_id: leadId, ...job } of rows) {
    if (!leadId) continue;
    const list = byLead.get(leadId) ?? [];
    list.push(job);
    byLead.set(leadId, list);
  }
  return byLead;
}

export async function hasLiveCurrentCycleJob(executor: Executor, leadId: string): Promise<boolean> {
  return liveJobs(await loadCurrentCycleJobs(executor, leadId)).length > 0;
}

/**
 * Maps the guard trigger's error (SQLSTATE P18BG, message naming the job) to
 * the same readable copy as the pre-check. Null for any other error.
 */
export function guardErrorMessage(error: unknown, target: string): string | null {
  const candidate = error as { code?: unknown; message?: unknown } | null;
  const message = typeof candidate?.message === "string" ? candidate.message : "";
  const isGuard = candidate?.code === LEAD_STAGE_GUARD_SQLSTATE || message.includes("lead_stage_owned_by_job");
  if (!isGuard) return null;
  const id = /while job (\S+) owns its stage/.exec(message)?.[1] ?? "on this lead";
  // The message alone cannot tell a quote from an order; Won is only refused
  // for a quote, and any other target with an order is the "stays Won" case.
  if (target === "Lost" || target === "Not Qualified") return `This lead follows quote ${id}. Decline the quote to mark it lost.`;
  if (target === "Won") return `This lead follows quote ${id}. It becomes Won when an admin records the deposit.`;
  return `This lead follows quote or order ${id}, so its stage can't move there by hand.`;
}

const LIVE_LEAD_WRITE_ERROR = "This customer already has an open lead. Reload the page and open it instead.";

function isLiveLeadUniqueViolation(error: unknown): boolean {
  const candidate = error as { code?: unknown; constraint?: unknown; message?: unknown } | null;
  const message = typeof candidate?.message === "string" ? candidate.message : "";
  return candidate?.code === "23505" && (
    candidate.constraint === "leads_one_live_per_customer_idx"
    || message.includes("leads_one_live_per_customer_idx")
  );
}

export function liveLeadWriteError(error: unknown, target = ""): string | null {
  const guardMessage = guardErrorMessage(error, target);
  if (guardMessage) return guardMessage;
  return isLiveLeadUniqueViolation(error) ? LIVE_LEAD_WRITE_ERROR : null;
}
