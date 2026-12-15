"use server";
import "server-only";

import { sql } from "kysely";
import { requireRole, type SessionData } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import type { InteractionType, LeadDirection } from "@/lib/db/schema";
import { isClosedLeadStage, lockLeadForWorkspaceWrite, postAuditVersion, revalidateCommittedLead } from "@/lib/actions/lead-write";
import { leadLogSaveSchema, type LeadLogSaveResult, type QuickLogOutcome } from "@/lib/validation/lead-log";

const interactions: Record<QuickLogOutcome, { direction: LeadDirection; interaction_type: InteractionType }> = {
  "No Response": { direction: "Outbound", interaction_type: "Follow-Up" },
  "Customer Replied": { direction: "Inbound", interaction_type: "Customer Message" },
  "Awaiting Customer": { direction: "Outbound", interaction_type: "Reply" },
};

export async function saveLeadLog(input: unknown): Promise<LeadLogSaveResult> {
  let session: SessionData;
  try {
    session = await requireRole(["consultant", "admin"]);
  } catch {
    return { ok: false, code: "forbidden", error: "You do not have access to log lead contacts." };
  }
  const parsed = leadLogSaveSchema.safeParse(input);
  if (!parsed.success) return { ok: false, code: "validation", error: parsed.error.issues[0]?.message ?? "Check the contact details and try again." };

  const { lead_id, expected_updated_at, last_outcome, date, note } = parsed.data;
  const conflict = (updated_at: string): LeadLogSaveResult => ({
    ok: false, code: "conflict", lead_id, updated_at, error: "This lead changed. Check its timeline and reload before logging another contact.",
  });
  try {
    const result = await db.transaction().execute(async (trx): Promise<LeadLogSaveResult> => {
      const row = await lockLeadForWorkspaceWrite(trx, lead_id);
      if (!row) return { ok: false, code: "unavailable", lead_id, error: "This lead is no longer available." };
      if (isClosedLeadStage(row.funnel_stage)) return { ok: false, code: "closed", lead_id, updated_at: row.updated_at, error: "Open the lead to review its closed stage and available actions." };
      if (row.updated_at !== expected_updated_at) return conflict(row.updated_at);

      // Even an unchanged outcome and date are a new contact and consume the
      // opened version. Counters and contact fields come from interaction triggers.
      const saved = await trx.updateTable("leads").set({
        ...(last_outcome !== row.last_outcome ? { last_outcome, dismissed_recommendations: [] } : {}),
        ...(date.kind === "set" && date.next_action_date !== row.next_action_date_text ? { next_action_date: date.next_action_date } : {}),
        updated_at: sql`clock_timestamp()`,
      }).where("id", "=", lead_id).where(sql<boolean>`updated_at::text = ${expected_updated_at}`)
        .returning("id").executeTakeFirst();
      if (!saved) return conflict(row.updated_at);

      const interaction = await trx.insertInto("lead_interactions").values({
        lead_id,
        ...interactions[last_outcome],
        occurred_at: sql`clock_timestamp()`,
        note: note || null,
        created_by: session.user.id,
      }).returning("id").executeTakeFirstOrThrow();
      return { ok: true, lead_id, interaction_id: interaction.id, updated_at: await postAuditVersion(trx, lead_id) };
    });
    if (result.ok) revalidateCommittedLead(lead_id);
    return result;
  } catch {
    return { ok: false, code: "save", lead_id, error: "The server did not confirm this contact. Check the lead timeline before trying again." };
  }
}
