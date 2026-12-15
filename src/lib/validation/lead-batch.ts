import { z } from "zod";
import { CLOSURE_REASONS, CONTACT_CHANNELS, FUNNEL_STAGES, LEAD_DIRECTIONS, LEAD_OUTCOMES, LEAD_SOURCES, PRIMARY_PRODUCTS, type FunnelStage } from "@/lib/leads/funnel-types";
import { BUYING_STAGES, ENGAGEMENT_QUALITIES } from "@/lib/leads/priority";
import { canonicalizePhone } from "@/lib/phone";

// PATCH semantics: a field key present in the patch is applied ("" means clear
// to null for nullable fields); absent keys are left untouched.
const nullableText = (max: number) => z.preprocess(
  value => typeof value === "string" && value.trim() === "" ? null : value,
  z.string().trim().max(max).nullable(),
);
const nullableEnum = <T extends readonly [string, ...string[]]>(values: T) => z.preprocess(
  value => value === "" ? null : value,
  z.enum(values).nullable(),
);
const calendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value => {
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}, "Enter a valid date");
const nullableDate = z.preprocess(value => value === "" ? null : value, calendarDate.nullable());
const nullableBool = z.preprocess(
  value => value === "true" ? true : value === "false" ? false : value === "" ? null : value,
  z.boolean().nullable(),
);
const nullableQuote = z.preprocess(
  value => typeof value === "string" && value.trim() === "" ? null : value,
  z.coerce.number().min(0).max(1_000_000).nullable(),
);
// Same relaxed contract as the other lead paths: "" clears to null, a readable
// number canonicalises to E.164, anything else is stored verbatim.
const nullableMobile = z.preprocess(
  value => typeof value === "string" && value.trim() === "" ? null : value,
  z.string().trim().max(2000).transform(v => canonicalizePhone(v) ?? v).nullable(),
);

// Allowlisted manually editable fields only — strict, so calculated columns
// (lead_status, priority scores, timestamps) sent by a forged client are
// rejected instead of silently ignored.
export const leadBatchPatchSchema = z.object({
  name: z.string().trim().min(1, "Customer name is required").max(200).optional(),
  owner_id: z.string().uuid("Select an owner").optional(),
  funnel_stage: z.enum(FUNNEL_STAGES).optional(),
  closure_reason: nullableEnum(CLOSURE_REASONS).optional(),
  last_outcome: nullableEnum(LEAD_OUTCOMES).optional(),
  next_action_date: nullableDate.optional(),
  move_in_date: nullableDate.optional(),
  action_detail: nullableText(2000).optional(),
  mobile: nullableMobile.optional(),
  development: nullableText(2000).optional(),
  inbound_outbound: nullableEnum(LEAD_DIRECTIONS).optional(),
  contact_channel: z.enum(CONTACT_CHANNELS).optional(),
  source: nullableEnum(LEAD_SOURCES).optional(),
  primary_product: nullableEnum(PRIMARY_PRODUCTS).optional(),
  keys_collected: nullableBool.optional(),
  interaction_summary: nullableText(2000).optional(),
  historical_summary: nullableText(20000).optional(),
  renovation_buying_stage: nullableEnum(BUYING_STAGES).optional(),
  engagement_quality: nullableEnum(ENGAGEMENT_QUALITIES).optional(),
  estimated_value_sgd: nullableQuote.optional(),
}).strict();

export const leadBatchSaveSchema = z.object({
  leads: z.array(z.object({
    id: z.string().uuid(),
    expected_updated_at: z.coerce.date(),
    patch: leadBatchPatchSchema,
  }).strict()).min(1).max(50)
    .refine(items => new Set(items.map(item => item.id)).size === items.length, "Duplicate lead in batch"),
}).strict();

export const leadBatchFetchSchema = z.object({
  lead_ids: z.array(z.string().uuid()).min(1).max(50),
}).strict();

export const LEAD_BULK_MAX = 50;
export const LEAD_UNDO_TTL_MS = 24 * 60 * 60 * 1000;
export const leadBulkVersionSchema = z.string().min(1).max(100);
export type LeadBulkStage = Exclude<FunnelStage, "Won">;
export type LeadBulkClosureReason = (typeof CLOSURE_REASONS)[number];

export const leadBulkStageSchema = z.enum(FUNNEL_STAGES).refine(
  (stage): stage is LeadBulkStage => stage !== "Won",
  "Won is handled one at a time because it opens the order flow",
);

export const leadBulkTargetSchema = z.object({
  id: z.string().uuid(),
  expected_updated_at: leadBulkVersionSchema,
}).strict();

const leadBulkTargetsSchema = z.array(leadBulkTargetSchema).min(1).max(LEAD_BULK_MAX)
  .refine(items => new Set(items.map(item => item.id)).size === items.length, "Duplicate lead in batch");

export const leadBulkStageOperationSchema = z.object({
  kind: z.literal("stage"),
  funnel_stage: leadBulkStageSchema,
  closure_reason: nullableEnum(CLOSURE_REASONS).optional(),
  action_detail: nullableText(2000).optional(),
}).strict().superRefine((operation, ctx) => {
  const closing = operation.funnel_stage === "Lost" || operation.funnel_stage === "Not Qualified";
  if (closing && !operation.closure_reason) {
    ctx.addIssue({ code: "custom", path: ["closure_reason"], message: "Closure reason is required when closing a lead" });
  }
  if (!closing && operation.closure_reason) {
    ctx.addIssue({ code: "custom", path: ["closure_reason"], message: "Closure reason applies only when closing a lead" });
  }
  if (!closing && operation.action_detail) {
    ctx.addIssue({ code: "custom", path: ["action_detail"], message: "A bulk remark applies only when closing a lead" });
  }
});

export const leadBulkNextDateOperationSchema = z.object({
  kind: z.literal("next_action_date"),
  next_action_date: calendarDate,
}).strict();

export const leadBulkOperationSchema = z.discriminatedUnion("kind", [
  leadBulkStageOperationSchema,
  leadBulkNextDateOperationSchema,
]);

export const leadBulkApplySchema = z.object({
  kind: z.literal("apply"),
  operation: leadBulkOperationSchema,
  leads: leadBulkTargetsSchema,
}).strict();

export const leadBulkUndoTargetSchema = z.object({
  id: z.string().uuid(),
  undo_token: z.string().min(1).max(16384),
}).strict();

export const leadBulkUndoSchema = z.object({
  kind: z.literal("undo"),
  leads: z.array(leadBulkUndoTargetSchema).min(1).max(LEAD_BULK_MAX)
    .refine(items => new Set(items.map(item => item.id)).size === items.length, "Duplicate lead in batch"),
}).strict();

export const leadBulkActionSchema = z.discriminatedUnion("kind", [
  leadBulkApplySchema,
  leadBulkUndoSchema,
]);

export type LeadBulkApplyInput = z.infer<typeof leadBulkApplySchema>;
export type LeadBulkUndoInput = z.infer<typeof leadBulkUndoSchema>;
export type LeadBulkActionInput = z.infer<typeof leadBulkActionSchema>;
export type LeadBulkOperation = z.infer<typeof leadBulkOperationSchema>;

export const LEAD_BULK_TOUCHED_FIELDS = [
  "funnel_stage",
  "closure_reason",
  "next_action_date",
  "action_detail",
  "dismissed_recommendations",
] as const;
export type LeadBulkTouchedField = (typeof LEAD_BULK_TOUCHED_FIELDS)[number];

export type LeadBulkJobRef = {
  id: string;
  display_id: string;
  kind: "quote" | "order";
  can_decline?: boolean;
};

export type LeadBulkUpdatedRow = {
  id: string;
  status: "updated";
  name: string;
  lead_ref: string;
  updated_at: string;
  undo_token: string | null;
  undo_expires_at?: number;
  changed_fields: LeadBulkTouchedField[];
};

export type LeadBulkSkipReason =
  | "validation"
  | "unavailable"
  | "conflict"
  | "stage_locked"
  | "won_locked"
  | "no_op"
  | "undo_invalid"
  | "undo_expired"
  | "error";

export type LeadBulkSkippedRow = {
  id: string;
  status: "skipped";
  reason: LeadBulkSkipReason;
  message: string;
  name?: string;
  lead_ref?: string;
  job?: LeadBulkJobRef;
  updated_at?: string;
};

export type LeadBulkResultRow = LeadBulkUpdatedRow | LeadBulkSkippedRow;

export type LeadBulkOperationKind = "stage" | "next_action_date" | "undo";
export type LeadBulkResultStatus = "applied" | "partial" | "no_changes" | "invalid" | "denied" | "failed";

export type LeadBulkActionResult = {
  ok: boolean;
  status: LeadBulkResultStatus;
  operation: LeadBulkOperationKind | "unknown";
  results: LeadBulkResultRow[];
  updated_count: number;
  skipped_count: number;
  error?: string;
};
