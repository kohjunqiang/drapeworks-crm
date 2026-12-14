import { z } from "zod";

import { canonicalizePhone } from "@/lib/phone";
import { salutationSchema } from "@/lib/salutation";

const mobileText = z.preprocess(
  (value) => value === "" ? null : value,
  z.string().trim().max(2000).nullable().optional().transform((value) => {
    if (value == null) return value;
    return canonicalizePhone(value) ?? value;
  }),
);

const telegramChatId = z.preprocess(
  (value) => value === "" ? null : value,
  z.string().trim().regex(/^\d{5,15}$/, "Telegram chat ID must be numeric").nullable().optional(),
);

export const customerContactSchema = z.object({
  customer_id: z.string().uuid(),
  expected_updated_at: z.coerce.date(),
  name: z.string().trim().min(1, "Customer name is required").max(200),
  mobile: mobileText,
  telegram_chat_id: telegramChatId,
  email: z.preprocess(
    (value) => value === "" ? null : value,
    z.string().trim().email("Enter a valid email").max(254).nullable().optional(),
  ),
  salutation: salutationSchema,
  link_customer_id: z.preprocess(
    (value) => value === "" ? undefined : value,
    z.string().uuid().optional(),
  ),
});

export const customerMergeSchema = z.object({
  aId: z.string().uuid(),
  bId: z.string().uuid(),
  fingerprint: z.string().max(20000).optional(),
  /** Phase 18 G: the admin's pick of the surviving enquiry when both customers have a live lead. */
  survivorLeadId: z.string().uuid().optional(),
});

export type CustomerContactInput = z.infer<typeof customerContactSchema>;
