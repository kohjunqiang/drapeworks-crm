import { z } from "zod";

import {
  calculatorWindowSchema,
  pricingCalculatorSchema,
} from "@/lib/validation/pricing-calculator";

const boundedString = z.string().max(200);

const boundedWindowSchema = calculatorWindowSchema.extend({
  id: boundedString,
  meshCategoryId: boundedString,
  meshColourId: boundedString,
  width: boundedString,
  height: boundedString,
  dayId: boundedString,
  nightId: boundedString,
  blindId: boundedString,
  addonIds: z.array(boundedString).max(20),
  comboId: boundedString,
});

const boundedRoomSchema = z.object({
  id: boundedString,
  label: boundedString,
  preset: z.boolean().optional(),
  windows: z.array(boundedWindowSchema).max(10),
});

export const boundedPricingCalculatorSchema = pricingCalculatorSchema.extend({
  rooms: z.array(boundedRoomSchema).max(40),
  packageId: boundedString,
  discount: boundedString,
  extraInstallation: boundedString,
});

export function invalidEstimateInputMessage(error: z.ZodError): string {
  for (const issue of error.issues) {
    if (issue.code !== "too_big" || issue.origin !== "array") continue;
    const leaf = issue.path[issue.path.length - 1];
    if (leaf === "rooms") return "Estimates can hold at most 40 rooms";
    if (leaf === "windows") return "Estimates can hold at most 10 coverings per room";
    if (leaf === "addonIds") return "Estimates can hold at most 20 add-ons per covering";
  }
  return "That worksheet could not be read.";
}

export const estimateWorksheetSchema = z.object({
  version: z.literal(1),
  values: pricingCalculatorSchema,
  override: boundedString.nullable(),
});
export type EstimateWorksheet = z.infer<typeof estimateWorksheetSchema>;

export const listAttachableAppointmentsSchema = z.object({
  query: z.string().max(80).trim().optional(),
});

export const attachEstimateSchema = z.object({
  appointmentId: z.string().uuid(),
  values: boundedPricingCalculatorSchema,
  override: boundedString.nullable(),
  expectedCalculatedCents: z.number().int().min(0).max(2147483647),
  expectedNetCostCents: z.number().int().min(0).max(2147483647),
  expectedRevision: z.number().int().positive().nullable(),
});

export const removeEstimateSchema = z.object({
  appointmentId: z.string().uuid(),
  expectedRevision: z.number().int().positive(),
});
