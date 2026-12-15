import { z } from "zod";
import { LEAD_OUTCOMES } from "@/lib/leads/funnel-types";
import { leadBulkStageOperationSchema, type LeadBulkJobRef } from "@/lib/validation/lead-batch";

export const exactLeadVersionSchema = z.string().max(64).regex(
  /^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?[+-](?:0\d|1[0-5])(?::?[0-5]\d)?$/,
  "Invalid lead version",
).refine(value => z.iso.date().safeParse(value.slice(0, 10)).success, "Invalid lead version");

const leadCellOperationSchema = z.discriminatedUnion("kind", [
  leadBulkStageOperationSchema,
  z.strictObject({ kind: z.literal("outcome"), last_outcome: z.enum(LEAD_OUTCOMES).nullable() }),
  z.strictObject({ kind: z.literal("next_action_date"), next_action_date: z.iso.date().nullable() }),
  z.strictObject({ kind: z.literal("owner"), owner_id: z.uuid() }),
]);

export const leadCellSaveSchema = z.strictObject({
  lead_id: z.uuid(),
  expected_updated_at: exactLeadVersionSchema,
  operation: leadCellOperationSchema,
});

export type LeadCellOperation = z.infer<typeof leadCellOperationSchema>;
export type LeadCellSaveInput = z.infer<typeof leadCellSaveSchema>;

export type LeadCellSaveResult =
  | { ok: true; status: "updated" | "unchanged"; lead_id: string; updated_at: string }
  | {
    ok: false;
    code: "validation" | "forbidden" | "unavailable" | "conflict" | "closed" | "owner" | "stage_locked" | "save";
    error: string;
    lead_id?: string;
    updated_at?: string;
    job?: LeadBulkJobRef;
  };
