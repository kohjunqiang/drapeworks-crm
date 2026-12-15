"use server";
import "server-only";

import { revalidatePath } from "next/cache";
import { sql } from "kysely";

import { requireRole, type SessionData } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import { isLiveLead } from "@/lib/leads/live-lead";
import { leadRemarkSaveSchema } from "@/lib/validation/lead-remark";

export type SaveLeadRemarkResult =
  | { ok: true; lead_id: string; action_detail: string | null; updated_at: string }
  | {
    ok: false;
    code: "validation" | "forbidden" | "missing" | "unavailable" | "conflict" | "save";
    error: string;
    lead_id?: string;
    latest_action_detail?: string | null;
    latest_updated_at?: string;
  };

const revalidateLead = (id: string) => {
  revalidatePath("/queue"); revalidatePath("/leads");
  revalidatePath(`/leads/${id}`); revalidatePath(`/leads/${id}/edit`);
};

const saveFailure = (error = "Could not save the remark. Try again."): SaveLeadRemarkResult => ({
  ok: false, code: "save", error,
});

export async function saveLeadRemark(input: unknown): Promise<SaveLeadRemarkResult> {
  let session: SessionData;
  try {
    session = await requireRole(["consultant", "admin"]);
  } catch {
    return { ok: false, code: "forbidden", error: "You do not have access to edit leads." };
  }

  const parsed = leadRemarkSaveSchema.safeParse(input);
  if (!parsed.success) {
    const leadId = typeof (input as { lead_id?: unknown })?.lead_id === "string"
      ? (input as { lead_id: string }).lead_id
      : undefined;
    return { ok: false, code: "validation", lead_id: leadId, error: "Check the remark and try again." };
  }
  const p = parsed.data;

  let outcome: SaveLeadRemarkResult;
  try {
    outcome = await db.transaction().execute(async (trx): Promise<SaveLeadRemarkResult> => {
      const row = await trx.selectFrom("leads")
        .select([
          "id",
          "action_detail",
          "is_archived",
          "merged_into_lead_id",
          sql<string>`leads.updated_at::text`.as("updated_at_text"),
        ])
        .where("id", "=", p.lead_id)
        .forUpdate()
        .executeTakeFirst();

      if (!row) return { ok: false, code: "missing", lead_id: p.lead_id, error: "This lead no longer exists." };
      if (!isLiveLead(row)) {
        return { ok: false, code: "unavailable", lead_id: p.lead_id, error: "This lead was archived or merged and can no longer be edited." };
      }
      if (row.updated_at_text !== p.expected_updated_at) {
        return {
          ok: false,
          code: "conflict",
          lead_id: p.lead_id,
          error: "Someone else saved this lead after you opened it.",
          latest_action_detail: row.action_detail,
          latest_updated_at: row.updated_at_text,
        };
      }

      const updated = await trx.updateTable("leads")
        .set({
          action_detail: p.action_detail,
          updated_at: sql<Date>`now()`,
        })
        .where("id", "=", p.lead_id)
        .where(sql<boolean>`leads.updated_at = ${p.expected_updated_at}::timestamptz`)
        .returning("id")
        .executeTakeFirst();
      if (!updated) {
        return {
          ok: false,
          code: "conflict",
          lead_id: p.lead_id,
          error: "Someone else saved this lead after you opened it.",
          latest_action_detail: row.action_detail,
          latest_updated_at: row.updated_at_text,
        };
      }

      await trx.insertInto("lead_interactions").values({
        lead_id: p.lead_id,
        occurred_at: new Date(),
        direction: null,
        interaction_type: "Note",
        note: "Remark saved",
        created_by: session.user.id,
      }).execute();

      const saved = await trx.selectFrom("leads")
        .select(["action_detail", sql<string>`leads.updated_at::text`.as("updated_at_text")])
        .where("id", "=", p.lead_id)
        .executeTakeFirstOrThrow();
      return { ok: true, lead_id: p.lead_id, action_detail: saved.action_detail, updated_at: saved.updated_at_text };
    });
  } catch {
    return saveFailure();
  }

  if (outcome.ok) {
    try {
      revalidateLead(p.lead_id);
    } catch {
      return outcome;
    }
  }
  return outcome;
}
