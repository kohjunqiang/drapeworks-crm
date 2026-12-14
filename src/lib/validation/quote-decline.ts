import { z } from "zod";

import { CLOSURE_REASONS } from "@/lib/leads/funnel-types";

const optionalNote = z.preprocess(
  (value) => (typeof value === "string" && value.trim() === "" ? null : value),
  z.string().trim().max(2000, "Keep the note under 2000 characters").nullable().optional(),
);

export const declineQuoteSchema = z.object({
  order_id: z.string().uuid(),
  reason: z.enum(CLOSURE_REASONS, { message: "Select a reason" }),
  note: optionalNote,
});

export const undeclineQuoteSchema = z.object({
  order_id: z.string().uuid(),
  note: optionalNote,
});

export const declineContextSchema = z.object({ order_id: z.string().uuid() });

export type DeclineQuoteInput = z.input<typeof declineQuoteSchema>;
export type UndeclineQuoteInput = z.input<typeof undeclineQuoteSchema>;
