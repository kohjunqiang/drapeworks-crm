"use server";
import "server-only";

import { sql, type Updateable } from "kysely";
import { requireRole, type SessionData } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import type { Leads } from "@/lib/db/schema";
import {
  addQuoteDeclineAvailability, isClosedLeadStage, isStageGuardRace, lockLeadForWorkspaceWrite,
  planLeadStageWrite, postAuditVersion, revalidateCommittedLead, stageGuardRaceSkip, writeLeadStageEvent,
} from "@/lib/actions/lead-write";
import type { LeadBulkSkippedRow } from "@/lib/validation/lead-batch";
import { leadCellSaveSchema, type LeadCellSaveResult } from "@/lib/validation/lead-cell";

function stageRefusal(row: LeadBulkSkippedRow): LeadCellSaveResult {
  return { ok: false, code: "stage_locked", lead_id: row.id, error: row.message, job: row.job, updated_at: row.updated_at };
}

export async function saveLeadCell(input: unknown): Promise<LeadCellSaveResult> {
  let session: SessionData;
  try {
    session = await requireRole(["consultant", "admin"]);
  } catch {
    return { ok: false, code: "forbidden", error: "You do not have access to edit leads." };
  }
  const parsed = leadCellSaveSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, code: "validation", error: parsed.error.issues[0]?.message ?? "Check the lead change and try again." };
  }

  const { lead_id, expected_updated_at, operation } = parsed.data;
  const conflict = (updated_at: string): LeadCellSaveResult => ({
    ok: false, code: "conflict", lead_id, updated_at, error: "Someone else saved this lead after you opened it. Reload before trying again.",
  });
  try {
    const result = await db.transaction().execute(async (trx): Promise<LeadCellSaveResult> => {
      const row = await lockLeadForWorkspaceWrite(trx, lead_id);
      if (!row) return { ok: false, code: "unavailable", lead_id, error: "This lead is no longer available." };
      if (isClosedLeadStage(row.funnel_stage)) {
        return { ok: false, code: "closed", lead_id, updated_at: row.updated_at, error: "Open the lead to review its closed stage and available actions." };
      }
      if (row.updated_at !== expected_updated_at) return conflict(row.updated_at);

      let set: Updateable<Leads> = {};
      switch (operation.kind) {
        case "stage": {
          const plan = await planLeadStageWrite(trx, row, operation);
          if (!plan.ok) return stageRefusal(plan.refusal);
          set = { ...plan.set, ...(plan.set.funnel_stage ? { dismissed_recommendations: [] } : {}) };
          break;
        }
        case "outcome":
          if (operation.last_outcome !== row.last_outcome) set = { last_outcome: operation.last_outcome, dismissed_recommendations: [] };
          break;
        case "next_action_date":
          if (operation.next_action_date !== row.next_action_date_text) set = { next_action_date: operation.next_action_date };
          break;
        case "owner": {
          const owner = await trx.selectFrom("profiles").select("id")
            .where("id", "=", operation.owner_id).where("is_active", "=", true).where("role", "in", ["consultant", "admin"])
            .forShare().executeTakeFirst();
          if (!owner) return { ok: false, code: "owner", lead_id, error: "Select an active consultant or admin." };
          if (owner.id !== (row.assigned_consultant_id ?? row.owner_id)) set = { assigned_consultant_id: owner.id, owner_id: owner.id };
          break;
        }
      }

      if (!Object.keys(set).length) return { ok: true, status: "unchanged", lead_id, updated_at: row.updated_at };
      const saved = await trx.updateTable("leads").set({ ...set, updated_at: sql`clock_timestamp()` })
        .where("id", "=", lead_id).where(sql<boolean>`updated_at::text = ${expected_updated_at}`)
        .returning("id").executeTakeFirst();
      if (!saved) return conflict(row.updated_at);
      if (operation.kind === "stage" && operation.funnel_stage !== row.funnel_stage) {
        await writeLeadStageEvent(trx, lead_id, session.user.id, row.funnel_stage, operation.funnel_stage);
      }
      return { ok: true, status: "updated", lead_id, updated_at: await postAuditVersion(trx, lead_id) };
    });
    if (result.ok && result.status === "updated") revalidateCommittedLead(lead_id);
    if (!result.ok && result.job) {
      await addQuoteDeclineAvailability([{
        id: lead_id, status: "skipped", reason: "stage_locked", message: result.error, job: result.job,
      }], session.profile.role, session.user.id);
    }
    return result;
  } catch (error) {
    if (operation.kind === "stage" && isStageGuardRace(error, operation.funnel_stage)) {
      const refused = await stageGuardRaceSkip(lead_id, operation.funnel_stage, error);
      await addQuoteDeclineAvailability([refused], session.profile.role, session.user.id);
      return stageRefusal(refused);
    }
    return { ok: false, code: "save", lead_id, error: "Could not confirm the lead change. Reload the lead before trying again." };
  }
}
