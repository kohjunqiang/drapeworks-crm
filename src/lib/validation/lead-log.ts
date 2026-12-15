import { z } from "zod";
import { exactLeadVersionSchema } from "@/lib/validation/lead-cell";

export const QUICK_LOG_OUTCOMES = ["No Response", "Customer Replied", "Awaiting Customer"] as const;

const leadLogDateSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("keep") }),
  z.strictObject({ kind: z.literal("set"), next_action_date: z.iso.date() }),
]);

export const leadLogSaveSchema = z.strictObject({
  lead_id: z.uuid(),
  expected_updated_at: exactLeadVersionSchema,
  last_outcome: z.enum(QUICK_LOG_OUTCOMES),
  date: leadLogDateSchema,
  note: z.string().trim().max(2000).optional(),
});

export type LeadLogSaveInput = z.infer<typeof leadLogSaveSchema>;
export type QuickLogOutcome = LeadLogSaveInput["last_outcome"];
export type LeadLogDate = LeadLogSaveInput["date"];

export type LeadLogSaveResult =
  | { ok: true; lead_id: string; updated_at: string; interaction_id: string }
  | {
    ok: false;
    code: "validation" | "forbidden" | "unavailable" | "closed" | "conflict" | "save";
    error: string;
    lead_id?: string;
    updated_at?: string;
  };
