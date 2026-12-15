import { z } from "zod";

const postgresTimestamptzText = z.string().trim().max(64).regex(
  /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?[+-]\d{2}(?::?\d{2})?$/,
  "Invalid lead version",
);

const nullableRemark = z.preprocess(
  value => typeof value === "string" && value.trim() === "" ? null : value,
  z.string().trim().max(2000).nullable(),
);

export const leadRemarkSaveSchema = z.object({
  lead_id: z.string().uuid(),
  expected_updated_at: postgresTimestamptzText,
  action_detail: nullableRemark,
}).strict();

export type LeadRemarkSaveInput = z.infer<typeof leadRemarkSaveSchema>;
