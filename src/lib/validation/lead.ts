import { z } from "zod";
import { CLOSURE_REASONS, CONTACT_CHANNELS, FUNNEL_STAGES, INTERACTION_TYPES, LEAD_DIRECTIONS, LEAD_OUTCOMES, LEAD_SOURCES, PRIMARY_PRODUCTS, SELECTABLE_PRIMARY_PRODUCTS } from "@/lib/leads/funnel-types";
import { BUYING_STAGES, ENGAGEMENT_QUALITIES } from "@/lib/leads/priority";
import { canonicalizePhone } from "@/lib/phone";
const priorityFields = {
  renovation_buying_stage: z.preprocess(v => v === "" ? null : v, z.enum(BUYING_STAGES).nullable().optional()),
  engagement_quality: z.preprocess(v => v === "" ? null : v, z.enum(ENGAGEMENT_QUALITIES).nullable().optional()),
};
const optionalEstimate = z.preprocess(v => typeof v === "string" && v.trim() === "" ? null : v, z.coerce.number().min(0).max(1_000_000).nullable().optional());
const text = z.string().trim().max(2000).optional().transform(v => v || undefined);
// Lead mobile stays free text — an overseas or legacy value must always save.
// When libphonenumber-js can read it the value is canonicalised to E.164 so
// lead → appointment → order carry the same number; anything else is kept
// verbatim and never errors.
const mobileText = z.string().trim().max(2000).optional().transform(v => {
  const value = v || undefined;
  if (!value) return undefined;
  return canonicalizePhone(value) ?? value;
});
const telegramChatIdText = z.preprocess(v=>v===""?undefined:v,z.string().trim().regex(/^\d{5,15}$/,"Telegram chat ID must be numeric").optional());
const linkCustomerId = z.preprocess(v=>v===""?undefined:v,z.string().uuid().optional());
const date = z.preprocess(v=>v===""?undefined:v,z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional());
const nullableDate = z.preprocess(v=>v===""?null:v,z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional());
const optionalEnum = <T extends readonly [string,...string[]]>(values:T)=>z.preprocess(v=>v===""?undefined:v,z.enum(values).optional());
const calendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(value=>{const parsed=new Date(`${value}T00:00:00Z`);return !Number.isNaN(parsed.getTime())&&parsed.toISOString().slice(0,10)===value;},"Enter a valid date");
const withClosureReason = <T extends z.ZodTypeAny>(schema: T) => schema.superRefine((value: any, ctx) => { if ((value.funnel_stage === "Lost" || value.funnel_stage === "Not Qualified") && !value.closure_reason) ctx.addIssue({ code: "custom", path: ["closure_reason"], message: "Closure reason is required when closing a lead" }); });
export const leadCreateSchema = withClosureReason(z.object({ ...priorityFields, estimated_value_sgd: optionalEstimate, name:z.string().trim().min(1).max(200), mobile:mobileText, telegram_chat_id:telegramChatIdText, development:text, contact_channel:z.enum(CONTACT_CHANNELS), source:optionalEnum(LEAD_SOURCES), inbound_outbound:optionalEnum(LEAD_DIRECTIONS), primary_product:optionalEnum(SELECTABLE_PRIMARY_PRODUCTS), first_initiated_date:z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Enter an initiated date"), funnel_stage:z.enum(FUNNEL_STAGES).default("Qualify Lead"), closure_reason:optionalEnum(CLOSURE_REASONS), interaction_summary:text, next_action_date:z.preprocess(v=>v===""?undefined:v,calendarDate.optional()) }));
export const leadDetailsSchema = withClosureReason(z.object({ ...priorityFields, estimated_value_sgd: optionalEstimate, id:z.string().uuid(), expected_updated_at:z.coerce.date(), name:z.string().trim().min(1).max(200).optional(), mobile:mobileText, development:text, contact_channel:z.enum(CONTACT_CHANNELS).optional(), source:z.preprocess(v=>v===""?null:v,z.enum(LEAD_SOURCES).nullable().optional()), inbound_outbound:z.preprocess(v=>v===""?null:v,z.enum(LEAD_DIRECTIONS).nullable().optional()), primary_product:z.preprocess(v=>v===""?null:v,z.enum(PRIMARY_PRODUCTS).nullable().optional()), keys_collected:z.preprocess(v=>v==="true"?true:v==="false"?false:v===""?null:v,z.boolean().nullable()).optional(), move_in_date:nullableDate, owner_id:z.string().uuid("Select an owner"), closure_reason:z.preprocess(v=>v===""?null:v,z.enum(CLOSURE_REASONS).nullable()).optional(), is_archived:z.boolean().optional(), funnel_stage:z.enum(FUNNEL_STAGES).optional(), link_customer_id:linkCustomerId }));
export const leadQuickEditSchema = withClosureReason(z.object({ ...priorityFields, expected_updated_at:z.coerce.date(), historical_summary:z.preprocess(v=>v===""?null:v,z.string().trim().max(20000).nullable().optional()), keys_collected:z.preprocess(v=>v==="true"?true:v==="false"?false:v===""?null:v,z.boolean().nullable().optional()), interaction_summary:z.preprocess(v=>v===""?null:v,z.string().trim().max(2000).nullable().optional()), last_outcome:z.preprocess(v=>v===""?null:v,z.enum(LEAD_OUTCOMES).nullable().optional()), id:z.string().uuid(), name:z.string().trim().min(1).max(200), owner_id:z.string().uuid("Select an owner"), funnel_stage:z.enum(FUNNEL_STAGES), closure_reason:optionalEnum(CLOSURE_REASONS), next_action_date:nullableDate, move_in_date:nullableDate, action_detail:text, estimated_value_sgd:optionalEstimate, mobile:mobileText, development:text, contact_channel:z.enum(CONTACT_CHANNELS), source:z.preprocess(v=>v===""?null:v,z.enum(LEAD_SOURCES).nullable()), primary_product:z.preprocess(v=>v===""?null:v,z.enum(PRIMARY_PRODUCTS).nullable()), link_customer_id:linkCustomerId }));
export const logUpdateSchema = withClosureReason(z.object({ expected_updated_at:z.coerce.date(), lead_id:z.string().uuid(), funnel_stage:z.enum(FUNNEL_STAGES), last_outcome:z.enum(LEAD_OUTCOMES), closure_reason:optionalEnum(CLOSURE_REASONS), next_action_date:date, action_detail:text, interaction_summary:text, interaction_type:z.enum(INTERACTION_TYPES), direction:z.preprocess(v=>v===""?null:v,z.enum(LEAD_DIRECTIONS).nullable()), note:text }));
export const recommendationSchema=z.object({lead_id:z.string().uuid(),code:z.enum(["customer-confirmed","customer-declined","appointment-booked","quotation-sent","quote-aged","quote-expired","move-in-near"]),closure_reason:optionalEnum(CLOSURE_REASONS)});
export const archiveLeadSchema=z.object({lead_id:z.string().uuid()});
// Phase 18 (C2): manual Won is for a deal closed outside the CRM — it never
// links an order, and is refused while the current enquiry has a live job.
export const markAsWonSchema=z.object({lead_id:z.string().uuid(),expected_updated_at:z.coerce.date()});
// Phase 18 §B Reopen: a new enquiry on a Won / Lost / Not Qualified lead.
// Every live quote from the last enquiry is carried or declined (with a
// reason); declined quotes may be brought back. The server re-checks that
// every live old quote has a choice.
const reopenQuoteChoice = z.discriminatedUnion("choice", [
  z.object({ order_id: z.string().uuid(), choice: z.literal("carry") }),
  z.object({ order_id: z.string().uuid(), choice: z.literal("decline"), reason: z.enum(CLOSURE_REASONS, { message: "Select a reason" }) }),
]);
export const reopenLeadSchema = z.object({
  lead_id: z.string().uuid(),
  expected_updated_at: z.coerce.date(),
  source: z.enum(LEAD_SOURCES, { message: "Select a source" }),
  owner_id: z.string().uuid("Select an owner"),
  note: z.preprocess(v => typeof v === "string" && v.trim() === "" ? undefined : v, z.string().trim().max(2000).optional()),
  live_quotes: z.array(reopenQuoteChoice).max(50).default([]),
  bring_back: z.array(z.string().uuid()).max(50).default([]),
});
export type ReopenLeadInput = z.input<typeof reopenLeadSchema>;
export const reopenContextSchema = z.object({ lead_id: z.string().uuid() });
