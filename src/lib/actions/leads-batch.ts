"use server";
import "server-only";
import { revalidatePath } from "next/cache";
import { sql, type Kysely, type Transaction } from "kysely";
import { z } from "zod";
import {
  LEAD_UNDO_TTL_MS,
  leadBatchFetchSchema,
  leadBatchPatchSchema,
  leadBatchSaveSchema,
  leadBulkActionSchema,
  type LeadBulkActionResult,
  type LeadBulkJobRef,
  type LeadBulkOperation,
  type LeadBulkResultRow,
  type LeadBulkSkippedRow,
  type LeadBulkStage,
  type LeadBulkTouchedField,
  type LeadBulkUpdatedRow,
} from "@/lib/validation/lead-batch";
import { requireRole } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import { identityWriteError, mobileEditCollision, setCustomerContact } from "@/lib/customers/identity";
import { mobileChanged } from "@/lib/customers/identity-key";
import { abortWith, runAtomic } from "@/lib/customers/atomic";
import type { LeadBatchError, LeadBatchSnapshot } from "@/lib/leads/batch-draft";
import { queueZohoSalutationSync, syncZohoSalutation } from "@/lib/zoho/salutation-sync";
import { collisionMessage } from "@/lib/customers/collision";
import { UserFacingError } from "@/lib/user-facing-error";
import {
  bandRefusal,
  bandRefusalFor,
  followedJobFor,
  guardErrorMessage,
  jobBand,
  LEAD_STAGE_GUARD_SQLSTATE,
  liveLeadWriteError,
  loadCurrentCycleJobs,
  loadCurrentCycleJobsByLead,
  type JobBand,
} from "@/lib/leads/job-band";
import { liveLeadSql } from "@/lib/leads/live-lead";
import { openLeadUndoToken, sealLeadUndoToken, type LeadUndoFields } from "@/lib/leads/lead-undo";
import { canOfferDecline, loadInvoiceFlags } from "@/lib/orders/extend";
import type { DB, LeadClosureReason, LeadFunnelStage } from "@/lib/db/schema";

const TERMINAL_STAGES = new Set(["Lost", "Not Qualified"]);
const MAX_BATCH = 50;

const revalidateLead = (id: string) => {
  revalidatePath("/queue"); revalidatePath("/leads");
  revalidatePath(`/leads/${id}`); revalidatePath(`/leads/${id}/edit`);
};

type SnapshotRow = Omit<LeadBatchSnapshot, "updated_at"> & { updated_at: Date; customer_id: string };
const toSnapshot = (row: SnapshotRow): LeadBatchSnapshot => ({ ...row, updated_at: row.updated_at.toISOString() });

// Phase 18D: the customer is the identity. The snapshot's name and mobile come
// from the joined customer, never the retired lead mirrors. Lead columns are
// qualified because customers shares names (id, updated_at, …).
const editableSelect = [
  "leads.id", "customers.name as name", "leads.funnel_stage", "leads.closure_reason", "leads.last_outcome",
  sql<string | null>`leads.next_action_date::text`.as("next_action_date_text"),
  sql<string | null>`leads.move_in_date::text`.as("move_in_date_text"),
  "leads.action_detail", "customers.mobile as mobile", "leads.development", "leads.inbound_outbound",
  "leads.contact_channel", "leads.source", "leads.primary_product", "leads.keys_collected",
  "leads.interaction_summary", "leads.historical_summary",
  "leads.renovation_buying_stage", "leads.engagement_quality", "leads.estimated_value_cents",
  "leads.assigned_consultant_id", "leads.owner_id", "leads.is_archived", "leads.updated_at", "leads.customer_id",
] as const;

export async function getLeadBatchEditData(input: unknown): Promise<{ leads: LeadBatchSnapshot[] }> {
  await requireRole(["consultant", "admin"]);
  const p = leadBatchFetchSchema.parse(input);
  const ids = [...new Set(p.lead_ids)].slice(0, MAX_BATCH);
  if (!ids.length) return { leads: [] };
  const rows = await db.selectFrom("leads").innerJoin("customers", "customers.id", "leads.customer_id")
    .select(editableSelect).where("leads.id", "in", ids).orderBy("leads.id").execute();
  return { leads: rows.map(row => toSnapshot(row as SnapshotRow)) };
}

type Patch = z.infer<typeof leadBatchPatchSchema>;

export async function saveLeadBatch(input: unknown): Promise<
  { ok: true; saved: string[]; skipped: string[] } | { ok: false; errors: LeadBatchError[] }
> {
  const session = await requireRole(["consultant", "admin"]);
  // Validation failures are a definitive no-write — return structured
  // lead/field errors so the UI can point at the offending control, rather
  // than throwing and surfacing as an unknown-commit-status error.
  const parsed = leadBatchSaveSchema.safeParse(input);
  if (!parsed.success) {
    const rawLeads = (input as { leads?: { id?: unknown }[] })?.leads;
    const errors = parsed.error.issues.map(issue => {
      const index = typeof issue.path[1] === "number" ? issue.path[1] : undefined;
      const leadId = typeof rawLeads?.[index ?? -1]?.id === "string" ? rawLeads[index as number].id as string : "";
      const field = issue.path[2] === "patch" && typeof issue.path[3] === "string" ? issue.path[3] : undefined;
      return { leadId, kind: "validation" as const, field, message: issue.message };
    });
    return { ok: false as const, errors };
  }
  const p = parsed.data;
  const items = [...p.leads].sort((a, b) => a.id.localeCompare(b.id));
  const zohoSyncCustomerIds: string[] = [];
  // A deadlock, unique-key race or merged/unavailable customer is a definitive
  // no-write: report it as a batch error, never a thrown (redacted) failure.
  const outcome = await runAtomic(() => db.transaction().execute(async (trx) => {
    // Lock every lead row in id order so concurrent batches cannot deadlock.
    // Only leads are locked: the customer is read plainly here, and
    // setCustomerContact takes the customer locks in its own order.
    const beforeRows = await trx.selectFrom("leads").innerJoin("customers", "customers.id", "leads.customer_id")
      .select([...editableSelect, "leads.merged_into_lead_id"])
      .where("leads.id", "in", items.map(item => item.id)).orderBy("leads.id").forUpdate("leads").execute();
    const before = new Map(beforeRows.map(row => [row.id, row as SnapshotRow & { merged_into_lead_id: string | null }]));
    // Phase 18 §D: a stage change on a lead whose current enquiry has a live
    // job must stay inside the job's band — refused per row, before any write.
    const stageChanging = items.filter(item => {
      const stage = (item.patch as Patch).funnel_stage;
      const row = before.get(item.id);
      return row && stage !== undefined && stage !== row.funnel_stage;
    }).map(item => item.id);
    const jobsByLead = await loadCurrentCycleJobsByLead(trx, stageChanging);
    const errors: LeadBatchError[] = [];
    const applicable: { item: (typeof items)[number]; row: SnapshotRow; set: Record<string, unknown>; contact?: { name?: string; mobile?: string | null } }[] = [];
    const skipped: string[] = [];
    for (const item of items) {
      const row = before.get(item.id);
      if (!row) { errors.push({ leadId: item.id, kind: "missing", message: "This lead no longer exists." }); continue; }
      if (row.is_archived || row.merged_into_lead_id) { errors.push({ leadId: item.id, kind: "archived", message: "This lead was archived and can no longer be edited.", latest: toSnapshot(row) }); continue; }
      if (Math.floor(row.updated_at.getTime()) !== Math.floor(item.expected_updated_at.getTime())) {
        errors.push({ leadId: item.id, kind: "conflict", message: "Someone else saved this lead after you opened it.", latest: toSnapshot(row) }); continue;
      }
      const patch = item.patch as Patch;
      const set: Record<string, unknown> = {};
      if (patch.owner_id !== undefined) {
        const effectiveOwner = row.assigned_consultant_id ?? row.owner_id;
        if (patch.owner_id !== effectiveOwner) { set.owner_id = patch.owner_id; set.assigned_consultant_id = patch.owner_id; }
      }
      if (patch.funnel_stage !== undefined && patch.funnel_stage !== row.funnel_stage) {
        const refusal = bandRefusal(jobsByLead.get(item.id) ?? [], patch.funnel_stage);
        if (refusal) { errors.push({ leadId: item.id, kind: "validation", field: "funnel_stage", message: refusal }); continue; }
        set.funnel_stage = patch.funnel_stage;
      }
      if (patch.closure_reason !== undefined && patch.closure_reason !== row.closure_reason) set.closure_reason = patch.closure_reason;
      if (patch.last_outcome !== undefined && patch.last_outcome !== row.last_outcome) set.last_outcome = patch.last_outcome;
      if (patch.next_action_date !== undefined && patch.next_action_date !== row.next_action_date_text) set.next_action_date = patch.next_action_date;
      if (patch.move_in_date !== undefined && patch.move_in_date !== row.move_in_date_text) set.move_in_date = patch.move_in_date;
      if (patch.action_detail !== undefined && patch.action_detail !== row.action_detail) set.action_detail = patch.action_detail;
      if (patch.development !== undefined && patch.development !== row.development) set.development = patch.development;
      if (patch.inbound_outbound !== undefined && patch.inbound_outbound !== row.inbound_outbound) set.inbound_outbound = patch.inbound_outbound;
      if (patch.contact_channel !== undefined && patch.contact_channel !== row.contact_channel) set.contact_channel = patch.contact_channel;
      if (patch.source !== undefined && patch.source !== row.source) set.source = patch.source;
      if (patch.primary_product !== undefined && patch.primary_product !== row.primary_product) set.primary_product = patch.primary_product;
      if (patch.keys_collected !== undefined && patch.keys_collected !== row.keys_collected) set.keys_collected = patch.keys_collected;
      if (patch.interaction_summary !== undefined && patch.interaction_summary !== row.interaction_summary) set.interaction_summary = patch.interaction_summary;
      if (patch.historical_summary !== undefined && patch.historical_summary !== row.historical_summary) set.historical_summary = patch.historical_summary;
      if (patch.renovation_buying_stage !== undefined && patch.renovation_buying_stage !== row.renovation_buying_stage) set.renovation_buying_stage = patch.renovation_buying_stage;
      if (patch.engagement_quality !== undefined && patch.engagement_quality !== row.engagement_quality) set.engagement_quality = patch.engagement_quality;
      if (patch.estimated_value_sgd !== undefined) {
        const cents = patch.estimated_value_sgd === null ? null : Math.round(patch.estimated_value_sgd * 100);
        if (cents !== row.estimated_value_cents) set.estimated_value_cents = cents;
      }
      // Name and mobile live on the customer (Phase 18D), so they are never
      // written to the lead. Formatting-only mobile edits (same identity key)
      // are not a change.
      const nameChanging = patch.name !== undefined && patch.name !== row.name;
      const nextMobile = patch.mobile !== undefined ? patch.mobile : row.mobile;
      const mobileChanging = patch.mobile !== undefined && mobileChanged(patch.mobile, row.mobile);
      // An unchanged record is skipped outright: no timestamp or audit writes,
      // and a legacy closed record missing its reason cannot block the batch.
      // A contact-only edit is a change: the customer is updated and the
      // lead's updated_at is still bumped so a stale form is refused.
      if (!Object.keys(set).length && !nameChanging && !mobileChanging) { skipped.push(item.id); continue; }
      const effectiveStage = (set.funnel_stage as string | undefined) ?? row.funnel_stage;
      const effectiveReason = patch.closure_reason !== undefined ? patch.closure_reason : row.closure_reason;
      if (TERMINAL_STAGES.has(effectiveStage) && !effectiveReason) {
        errors.push({ leadId: item.id, kind: "validation", field: "closure_reason", message: "Closure reason is required when closing a lead" }); continue;
      }
      // A mobile edit that lands on another customer's key is a collision:
      // batch save is all-or-nothing, so the row is reported and nothing saves.
      const collision = mobileChanging
        ? await mobileEditCollision(trx, row.customer_id, nextMobile, row.mobile)
        : null;
      if (collision) {
        errors.push({
          leadId: item.id,
          kind: "validation",
          field: "mobile",
          message: `${collisionMessage(collision)}. Open the lead to link them.`,
        });
        continue;
      }
      const contact = nameChanging || mobileChanging
        ? { ...(nameChanging ? { name: patch.name } : {}), ...(mobileChanging ? { mobile: nextMobile } : {}) }
        : undefined;
      applicable.push({ item, row, set, contact });
    }
    if (errors.length) return { ok: false as const, errors };

    const saved: string[] = [];
    for (const { item, row, set, contact } of applicable) {
      const patch = item.patch as Patch;
      if (contact) {
        // Every lead has a customer since Phase 18A. The base is the
        // customer's name and mobile as the batch read them, so a field the
        // user left alone never overwrites the customer.
        const customerId = row.customer_id;
        const result = await setCustomerContact(trx, customerId, contact, {
          base: { name: row.name, mobile: row.mobile },
        });
        if (result.collision) {
          abortWith({
            ok: false as const,
            errors: [{
              leadId: item.id,
              kind: "validation" as const,
              field: "mobile",
              message: `${collisionMessage(result.collision)}. Open the lead to link them.`,
            }],
          });
        }
        if (result.nameOrSalutationChanged) {
          const customer = await trx.selectFrom("customers").select("salutation").where("id", "=", customerId).executeTakeFirst();
          await queueZohoSalutationSync(trx, customerId, customer?.salutation ?? null);
          zohoSyncCustomerIds.push(customerId);
        }
      }
      if (set.funnel_stage !== undefined || set.move_in_date !== undefined || set.last_outcome !== undefined) {
        set.dismissed_recommendations = sql`'{}'::text[]`;
      }
      set.updated_at = new Date();
      const updated = await trx.updateTable("leads").set(set).where("id", "=", item.id)
        .where(sql<boolean>`date_trunc('milliseconds', updated_at) = ${item.expected_updated_at}`)
        .returning("id").executeTakeFirst();
      if (!updated) throw new Error("This lead changed while the batch was saving. Nothing was written — retry the batch.");
      await trx.insertInto("lead_interactions").values({
        lead_id: item.id, occurred_at: new Date(), direction: null,
        interaction_type: "Note", note: "Lead details saved", created_by: session.user.id,
      }).execute();
      if (set.funnel_stage !== undefined) {
        await trx.insertInto("lead_stage_events").values({
          lead_id: item.id, from_stage: row.funnel_stage, to_stage: patch.funnel_stage!,
          changed_at: new Date(), changed_by: session.user.id, source: "user",
        }).execute();
      }
      saved.push(item.id);
    }
    return { ok: true as const, saved, skipped };
  })).catch((error: unknown) => {
    // The database guard (raced past the pre-check) names the job; report it
    // as a batch error rather than a redacted throw.
    const guarded = guardErrorMessage(error, "");
    if (guarded) return { ok: false as const, errors: [{ leadId: "", kind: "validation" as const, field: "funnel_stage", message: guarded }] };
    const liveLead = liveLeadWriteError(error, "");
    if (liveLead) return { ok: false as const, errors: [{ leadId: "", kind: "validation" as const, message: liveLead }] };
    const readable = identityWriteError(error);
    if (readable instanceof UserFacingError) {
      return { ok: false as const, errors: [{ leadId: "", kind: "validation" as const, message: readable.message }] };
    }
    throw error;
  });
  if (!outcome.ok) return outcome;
  for (const id of outcome.saved) revalidateLead(id);
  for (const customerId of [...new Set(zohoSyncCustomerIds)]) await syncZohoSalutation(customerId);
  return outcome;
}

type BulkExecutor = Kysely<DB> | Transaction<DB>;

type BulkLeadRow = {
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

function selectBulkLead(executor: BulkExecutor, id: string) {
  return executor.selectFrom("leads")
    .innerJoin("customers", "customers.id", "leads.customer_id")
    .select(bulkLeadSelect)
    .where("leads.id", "=", id)
    .where(liveLeadSql("leads"));
}

async function lockBulkLead(trx: Transaction<DB>, id: string): Promise<BulkLeadRow | undefined> {
  return await selectBulkLead(trx, id).forUpdate("leads").executeTakeFirst() as BulkLeadRow | undefined;
}

function unavailableBulkRow(id: string): LeadBulkSkippedRow {
  return {
    id,
    status: "skipped",
    reason: "unavailable",
    message: "This lead is unavailable. It may have been archived, merged, or deleted.",
  };
}

function conflictBulkRow(row: BulkLeadRow, undo = false): LeadBulkSkippedRow {
  return {
    id: row.id,
    status: "skipped",
    reason: "conflict",
    message: undo
      ? "This lead changed after the bulk update, so Undo was not applied."
      : "Someone else saved this lead after you opened it.",
    name: row.name,
    lead_ref: row.lead_ref,
    updated_at: row.updated_at,
  };
}

function noOpBulkRow(row: BulkLeadRow): LeadBulkSkippedRow {
  return {
    id: row.id,
    status: "skipped",
    reason: "no_op",
    message: "No change was needed on this lead.",
    name: row.name,
    lead_ref: row.lead_ref,
    updated_at: row.updated_at,
  };
}

function jobRefForBand(band: JobBand): LeadBulkJobRef | undefined {
  const followed = followedJobFor(band);
  return followed ? { id: followed.id, display_id: followed.displayId, kind: followed.kind } : undefined;
}

function lockedBulkRow(row: BulkLeadRow, band: JobBand, message: string): LeadBulkSkippedRow {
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

function wonLockedBulkRow(row: BulkLeadRow): LeadBulkSkippedRow {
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

function unexpectedBulkRow(id: string, row?: BulkLeadRow): LeadBulkSkippedRow {
  return {
    id,
    status: "skipped",
    reason: "error",
    message: "This lead could not be updated. The rest of the batch was not affected.",
    ...(row ? { name: row.name, lead_ref: row.lead_ref, updated_at: row.updated_at } : {}),
  };
}

type BulkPlan = {
  set: Record<string, unknown>;
  undoFields: LeadUndoFields;
  changedFields: LeadBulkTouchedField[];
  stageChanged: boolean;
  eventToStage?: LeadFunnelStage;
};

function emptyBulkPlan(): BulkPlan {
  return { set: {}, undoFields: {}, changedFields: [], stageChanged: false };
}

function touchBulkField(
  plan: BulkPlan,
  field: Exclude<LeadBulkTouchedField, "dismissed_recommendations">,
  oldValue: string | null,
  newValue: string | null,
) {
  if (Object.is(oldValue, newValue)) return;
  plan.set[field] = newValue;
  (plan.undoFields as unknown as Record<string, unknown>)[field] = oldValue;
  plan.changedFields.push(field);
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function isStageGuardRace(error: unknown, target: string): boolean {
  const candidate = error as { code?: unknown } | null;
  return candidate?.code === LEAD_STAGE_GUARD_SQLSTATE || guardErrorMessage(error, target) !== null;
}

async function writeBulkAudit(
  trx: Transaction<DB>,
  leadId: string,
  actorId: string,
  fromStage: LeadFunnelStage,
  toStage: LeadFunnelStage | undefined,
) {
  await trx.insertInto("lead_interactions").values({
    lead_id: leadId,
    occurred_at: new Date(),
    direction: null,
    interaction_type: "Note",
    note: "Lead details saved",
    created_by: actorId,
  }).execute();
  if (toStage !== undefined) {
    await trx.insertInto("lead_stage_events").values({
      lead_id: leadId,
      from_stage: fromStage,
      to_stage: toStage,
      changed_at: new Date(),
      changed_by: actorId,
      source: "user",
    }).execute();
  }
}

async function postAuditVersion(trx: Transaction<DB>, leadId: string): Promise<string> {
  const row = await trx.selectFrom("leads")
    .select(sql<string>`leads.updated_at::text`.as("updated_at"))
    .where("id", "=", leadId)
    .executeTakeFirst();
  if (!row) throw new Error("Lead missing after update");
  return row.updated_at;
}

async function stageGuardRaceSkip(id: string, target: string, error: unknown): Promise<LeadBulkSkippedRow> {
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

async function applyBulkTarget(
  target: { id: string; expected_updated_at: string },
  operation: LeadBulkOperation,
  actorId: string,
): Promise<LeadBulkResultRow> {
  let lockedRow: BulkLeadRow | undefined;
  try {
    return await db.transaction().execute(async (trx) => {
      const row = await lockBulkLead(trx, target.id);
      lockedRow = row;
      if (!row) return unavailableBulkRow(target.id);
      if (row.updated_at !== target.expected_updated_at) return conflictBulkRow(row);

      const plan = emptyBulkPlan();
      if (operation.kind === "next_action_date") {
        touchBulkField(plan, "next_action_date", row.next_action_date_text, operation.next_action_date);
      } else {
        const targetStage = operation.funnel_stage as LeadBulkStage;
        if (row.funnel_stage === "Won") return wonLockedBulkRow(row);
        if (targetStage !== row.funnel_stage) {
          const jobs = await loadCurrentCycleJobs(trx, target.id);
          const band = jobBand(jobs);
          const refusal = bandRefusalFor(band, targetStage);
          if (refusal) return lockedBulkRow(row, band, refusal);
          touchBulkField(plan, "funnel_stage", row.funnel_stage, targetStage);
          plan.stageChanged = true;
          plan.eventToStage = targetStage;
        }

        if (targetStage === "Lost" || targetStage === "Not Qualified") {
          touchBulkField(plan, "closure_reason", row.closure_reason, operation.closure_reason ?? null);
          if (row.next_action_date_text !== null) touchBulkField(plan, "next_action_date", row.next_action_date_text, null);
          if (operation.action_detail && (row.action_detail === null || row.action_detail === "")) {
            touchBulkField(plan, "action_detail", row.action_detail, operation.action_detail);
          }
        } else if (row.funnel_stage === "Lost" || row.funnel_stage === "Not Qualified") {
          touchBulkField(plan, "closure_reason", row.closure_reason, null);
        }
      }

      if (!Object.keys(plan.set).length) return noOpBulkRow(row);
      if (plan.stageChanged) {
        plan.set.dismissed_recommendations = sql`'{}'::text[]`;
        const dismissed = row.dismissed_recommendations ?? [];
        if (dismissed.length) {
          plan.undoFields.dismissed_recommendations = [...dismissed];
          plan.changedFields.push("dismissed_recommendations");
        }
      }

      const updated = await trx.updateTable("leads")
        .set({ ...plan.set, updated_at: sql`clock_timestamp()` })
        .where("id", "=", target.id)
        .where(sql<boolean>`updated_at::text = ${target.expected_updated_at}`)
        .returning("id")
        .executeTakeFirst();
      if (!updated) return conflictBulkRow(row);

      await writeBulkAudit(trx, target.id, actorId, row.funnel_stage, plan.eventToStage);
      const finalVersion = await postAuditVersion(trx, target.id);
      const issuedAt = Date.now();
      const undoToken = sealLeadUndoToken({
        actor_id: actorId,
        lead_id: target.id,
        operation: operation.kind === "stage" ? `bulk:stage:${operation.funnel_stage}` : "bulk:next_action_date",
        fields: plan.undoFields,
        post_version: finalVersion,
        now: issuedAt,
      });
      return {
        id: target.id,
        status: "updated",
        name: row.name,
        lead_ref: row.lead_ref,
        updated_at: finalVersion,
        undo_token: undoToken,
        undo_expires_at: issuedAt + LEAD_UNDO_TTL_MS,
        changed_fields: plan.changedFields,
      } satisfies LeadBulkUpdatedRow;
    });
  } catch (error) {
    if (operation.kind === "stage" && isStageGuardRace(error, operation.funnel_stage)) {
      return stageGuardRaceSkip(target.id, operation.funnel_stage, error);
    }
    return unexpectedBulkRow(target.id, lockedRow);
  }
}

async function undoBulkTarget(
  target: { id: string; undo_token: string },
  actorId: string,
): Promise<LeadBulkResultRow> {
  const opened = openLeadUndoToken(target.undo_token, { actor_id: actorId, lead_id: target.id });
  if (!opened.ok) {
    return {
      id: target.id,
      status: "skipped",
      reason: opened.reason === "expired" ? "undo_expired" : "undo_invalid",
      message: opened.reason === "expired"
        ? "This Undo link has expired."
        : "This Undo link is invalid or was not created for you.",
    };
  }
  const payload = opened.payload;
  if (payload.operation !== "bulk:next_action_date" && !payload.operation.startsWith("bulk:stage:")) {
    return {
      id: target.id,
      status: "skipped",
      reason: "undo_invalid",
      message: "This Undo link is invalid or was not created for you.",
    };
  }
  let lockedRow: BulkLeadRow | undefined;
  try {
    return await db.transaction().execute(async (trx) => {
      const row = await lockBulkLead(trx, target.id);
      lockedRow = row;
      if (!row) return unavailableBulkRow(target.id);
      if (row.updated_at !== payload.post_version) return conflictBulkRow(row, true);

      const fields = payload.fields;
      const restoreStage = fields.funnel_stage;
      if (restoreStage !== undefined) {
        if (restoreStage === "Won" || row.funnel_stage === "Won") return wonLockedBulkRow(row);
        if (restoreStage !== row.funnel_stage) {
          const jobs = await loadCurrentCycleJobs(trx, target.id);
          const band = jobBand(jobs);
          const refusal = bandRefusalFor(band, restoreStage);
          if (refusal) return lockedBulkRow(row, band, refusal);
        }
      }
      const effectiveStage = restoreStage ?? row.funnel_stage;
      const effectiveReason = fields.closure_reason !== undefined ? fields.closure_reason : row.closure_reason;
      // Older closed leads may already have no reason. A date-only Undo can
      // restore their date, but the database won't let Undo clear a valid reason
      // or re-enter a closed stage without one.
      if (TERMINAL_STAGES.has(effectiveStage) && !effectiveReason && (effectiveStage !== row.funnel_stage || row.closure_reason !== null)) {
        return {
          id: row.id,
          status: "skipped",
          reason: "validation",
          message: "Closure reason is required when closing a lead.",
          name: row.name,
          lead_ref: row.lead_ref,
          updated_at: row.updated_at,
        };
      }

      const set: Record<string, unknown> = {};
      const changedFields: LeadBulkTouchedField[] = [];
      if (restoreStage !== undefined && restoreStage !== row.funnel_stage) {
        set.funnel_stage = restoreStage;
        changedFields.push("funnel_stage");
      }
      if (fields.closure_reason !== undefined && fields.closure_reason !== row.closure_reason) {
        set.closure_reason = fields.closure_reason;
        changedFields.push("closure_reason");
      }
      if (fields.next_action_date !== undefined && fields.next_action_date !== row.next_action_date_text) {
        set.next_action_date = fields.next_action_date;
        changedFields.push("next_action_date");
      }
      if (fields.action_detail !== undefined && fields.action_detail !== row.action_detail) {
        set.action_detail = fields.action_detail;
        changedFields.push("action_detail");
      }
      const rowDismissed = row.dismissed_recommendations ?? [];
      if (fields.dismissed_recommendations !== undefined && !sameStringArray(rowDismissed, fields.dismissed_recommendations)) {
        set.dismissed_recommendations = fields.dismissed_recommendations;
        changedFields.push("dismissed_recommendations");
      }
      if (!Object.keys(set).length) return noOpBulkRow(row);

      const updated = await trx.updateTable("leads")
        .set({ ...set, updated_at: sql`clock_timestamp()` })
        .where("id", "=", target.id)
        .where(sql<boolean>`updated_at::text = ${payload.post_version}`)
        .returning("id")
        .executeTakeFirst();
      if (!updated) return conflictBulkRow(row, true);

      const eventToStage = restoreStage !== undefined && restoreStage !== row.funnel_stage ? restoreStage : undefined;
      await writeBulkAudit(trx, target.id, actorId, row.funnel_stage, eventToStage);
      const finalVersion = await postAuditVersion(trx, target.id);
      return {
        id: target.id,
        status: "updated",
        name: row.name,
        lead_ref: row.lead_ref,
        updated_at: finalVersion,
        undo_token: null,
        changed_fields: changedFields,
      } satisfies LeadBulkUpdatedRow;
    });
  } catch (error) {
    const restoreStage = payload.fields.funnel_stage;
    if (restoreStage !== undefined && isStageGuardRace(error, restoreStage)) {
      return stageGuardRaceSkip(target.id, restoreStage, error);
    }
    return unexpectedBulkRow(target.id, lockedRow);
  }
}

function summarizeBulkResults(
  operation: LeadBulkActionResult["operation"],
  results: LeadBulkResultRow[],
): LeadBulkActionResult {
  const updatedCount = results.filter(row => row.status === "updated").length;
  const skippedCount = results.length - updatedCount;
  const status = updatedCount > 0 && skippedCount > 0
    ? "partial"
    : updatedCount > 0
      ? "applied"
      : "no_changes";
  return { ok: true, status, operation, results, updated_count: updatedCount, skipped_count: skippedCount };
}

function operationFromUnknownInput(input: unknown): LeadBulkActionResult["operation"] {
  if (!input || typeof input !== "object") return "unknown";
  const kind = (input as { kind?: unknown }).kind;
  if (kind === "undo") return "undo";
  if (kind !== "apply") return "unknown";
  const operation = (input as { operation?: unknown }).operation;
  if (!operation || typeof operation !== "object") return "unknown";
  const operationKind = (operation as { kind?: unknown }).kind;
  return operationKind === "stage" || operationKind === "next_action_date" ? operationKind : "unknown";
}

function looseLeadIds(input: unknown): string[] {
  if (!input || typeof input !== "object") return [];
  const leads = (input as { leads?: unknown }).leads;
  if (!Array.isArray(leads)) return [];
  return leads.slice(0, MAX_BATCH).flatMap(item => {
    if (!item || typeof item !== "object") return [];
    const id = (item as { id?: unknown }).id;
    return typeof id === "string" ? [id] : [];
  });
}

function revalidateCommittedLead(id: string) {
  try {
    revalidateLead(id);
  } catch {
    return;
  }
}

function invalidBulkResult(input: unknown, error: z.ZodError): LeadBulkActionResult {
  const message = error.issues[0]?.message ?? "Invalid bulk update.";
  const results: LeadBulkResultRow[] = looseLeadIds(input).map(id => ({
    id,
    status: "skipped",
    reason: "validation",
    message,
  }));
  return {
    ok: false,
    status: "invalid",
    operation: operationFromUnknownInput(input),
    results,
    updated_count: 0,
    skipped_count: results.length,
    error: message,
  };
}

async function addQuoteDeclineAvailability(results: LeadBulkResultRow[], role: string, actorId: string) {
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

export async function bulkUpdateLeads(input: unknown): Promise<LeadBulkActionResult> {
  let session: Awaited<ReturnType<typeof requireRole>>;
  try {
    session = await requireRole(["consultant", "admin"]);
  } catch {
    return {
      ok: false,
      status: "denied",
      operation: "unknown",
      results: [],
      updated_count: 0,
      skipped_count: 0,
      error: "You do not have access to bulk edit leads.",
    };
  }

  const parsed = leadBulkActionSchema.safeParse(input);
  if (!parsed.success) return invalidBulkResult(input, parsed.error);

  const data = parsed.data;
  const operation = data.kind === "undo" ? "undo" : data.operation.kind;
  const results: LeadBulkResultRow[] = [];
  try {
    if (data.kind === "apply") {
      for (const target of data.leads) {
        const result = await applyBulkTarget(target, data.operation, session.user.id);
        results.push(result);
        if (result.status === "updated") revalidateCommittedLead(result.id);
      }
    } else {
      for (const target of data.leads) {
        const result = await undoBulkTarget(target, session.user.id);
        results.push(result);
        if (result.status === "updated") revalidateCommittedLead(result.id);
      }
    }
    await addQuoteDeclineAvailability(results, session.profile.role, session.user.id);
    return summarizeBulkResults(operation, results);
  } catch {
    const updatedCount = results.filter(row => row.status === "updated").length;
    return {
      ok: false,
      status: "failed",
      operation,
      results,
      updated_count: updatedCount,
      skipped_count: results.length - updatedCount,
      error: "The bulk update could not be completed. Rows already reported as updated were written.",
    };
  }
}
