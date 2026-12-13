import { z } from "zod";

import { canonicalizePhone } from "@/lib/phone";

// Either an existing customer is chosen, or a new one is described. Never both,
// never neither — a discriminated union makes the impossible state unspellable.
const customerRef = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("existing"), customer_id: z.string().uuid() }),
  z.object({
    mode: z.literal("new"),
    name: z.string().trim().min(1, "Customer name is required").max(200),
    // Optional at the schema boundary: a lead that already has a mobile or a
    // Telegram chat has a usable identity key. The action still requires one
    // here when the lead has neither.
    mobile: z.preprocess(
      value => value === "" ? undefined : value,
      z.string().trim().max(40).transform(v => canonicalizePhone(v) ?? v).optional(),
    ),
    email: z.string().trim().email().optional().or(z.literal("")),
  }),
]);

export const appointmentCreateSchema = z.object({
  lead_id: z.string().uuid(),
  consultant_id: z.string().uuid("Select a consultant"),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD"),
  time: z.string().regex(/^\d{2}:\d{2}$/, "Use HH:MM"),
  duration_mins: z.coerce.number().int().min(15).max(480).default(90),
  expected_updated_at: z.preprocess(value => value === "" ? undefined : value, z.coerce.date().optional()),
  link_customer_id: z.preprocess(value => value === "" ? undefined : value, z.string().uuid().optional()),
  development: z.string().trim().max(200).optional(),
  address: z
    .string()
    .trim()
    .min(1, "Installation address is required")
    .max(500),
  notes: z.string().trim().max(2000).optional(),
  customer: customerRef,
});

export const appointmentRescheduleSchema = z.object({
  id: z.string().uuid(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  time: z.string().regex(/^\d{2}:\d{2}$/),
  duration_mins: z.coerce.number().int().min(15).max(480),
});

export const appointmentStatusSchema = z.object({
  id: z.string().uuid(),
  // Completion is derived from final order creation. The manual terminal
  // actions are only the two paths where no consultation order should follow.
  status: z.enum(["cancelled", "no_show"]),
});

export type AppointmentCreateInput = z.infer<typeof appointmentCreateSchema>;
