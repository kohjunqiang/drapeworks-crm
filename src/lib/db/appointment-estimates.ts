import "server-only";

import { db } from "@/lib/db/kysely";
import type { AppointmentStatus } from "@/lib/db/schema";
import {
  estimateWorksheetSchema,
  type EstimateWorksheet,
} from "@/lib/validation/appointment-estimate";
import type { CalculatorValues } from "@/lib/validation/pricing-calculator";

export type LoadedAppointmentEstimate = {
  appointmentId: string;
  leadId: string;
  leadName: string;
  appointmentDate: Date;
  appointmentStatus: AppointmentStatus;
  values: CalculatorValues;
  override: string | null;
  calculatedPriceCents: number;
  finalPriceCents: number;
  netCostCents: number;
  marginBps: number;
  updatedAt: Date;
  updatedByName: string;
  revision: number;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function loadEstimate(appointmentId: string | undefined | null): Promise<LoadedAppointmentEstimate | null> {
  if (!appointmentId || !UUID.test(appointmentId)) return null;
  const row = await db.selectFrom("appointment_estimates")
    .innerJoin("appointments", "appointments.id", "appointment_estimates.appointment_id")
    .innerJoin("leads", "leads.id", "appointments.lead_id")
    // Phase 18D: the customer is the lead's identity.
    .innerJoin("customers", "customers.id", "leads.customer_id")
    .leftJoin("profiles", "profiles.id", "appointment_estimates.updated_by")
    .select([
      "appointment_estimates.appointment_id",
      "appointment_estimates.worksheet",
      "appointment_estimates.calculated_price_cents",
      "appointment_estimates.final_price_cents",
      "appointment_estimates.net_cost_cents",
      "appointment_estimates.margin_bps",
      "appointment_estimates.revision",
      "appointment_estimates.archived_at",
      "appointment_estimates.updated_at",
      "appointments.scheduled_at",
      "appointments.status",
      "leads.id as lead_id",
      "customers.name as lead_name",
      "profiles.full_name as updated_by_name",
    ])
    .where("appointment_estimates.appointment_id", "=", appointmentId)
    .executeTakeFirst();
  if (!row || row.archived_at) return null;
  const worksheet = estimateWorksheetSchema.safeParse(row.worksheet);
  if (!worksheet.success) return null;
  const stored: EstimateWorksheet = worksheet.data;
  return {
    appointmentId: row.appointment_id,
    leadId: row.lead_id,
    leadName: row.lead_name,
    appointmentDate: new Date(row.scheduled_at),
    appointmentStatus: row.status,
    values: stored.values,
    override: stored.override,
    calculatedPriceCents: row.calculated_price_cents,
    finalPriceCents: row.final_price_cents,
    netCostCents: row.net_cost_cents,
    marginBps: row.margin_bps,
    updatedAt: new Date(row.updated_at),
    updatedByName: row.updated_by_name ?? "Unknown",
    revision: row.revision,
  };
}
