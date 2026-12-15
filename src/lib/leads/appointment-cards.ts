import type { Kysely } from "kysely";

import type { AppointmentStatus, DB } from "@/lib/db/schema";

/**
 * The latest current-cycle appointment, plus every still-scheduled appointment
 * left behind by an earlier enquiry. Earlier rows stay resolvable. They do not
 * become the current enquiry's card, but one scheduled appointment per lead
 * means they block booking another visit until resolved.
 */
export function splitAppointmentCards<T extends {
  id: string;
  cycle: number | null;
  status: AppointmentStatus;
}>(rows: readonly T[], currentCycle: number): {
  current: T | undefined;
  earlierScheduled: T[];
} {
  const unique = rows.filter((row, index) => rows.findIndex((other) => other.id === row.id) === index);
  return {
    current: unique.find((row) => row.cycle === currentCycle),
    earlierScheduled: unique.filter((row) => row.cycle !== currentCycle && row.status === "scheduled"),
  };
}

export function leadAppointmentCardsQuery(db: Kysely<DB>, leadId: string, currentCycle: number) {
  return db.selectFrom("appointments")
    .leftJoin("orders", join => join
      .onRef("orders.appointment_id", "=", "appointments.id")
      .on("orders.is_draft", "=", true))
    .leftJoin("appointment_estimates as estimate", join => join
      .onRef("estimate.appointment_id", "=", "appointments.id")
      .on("estimate.archived_at", "is", null))
    .leftJoin("profiles as estimate_updater", "estimate_updater.id", "estimate.updated_by")
    .selectAll("appointments")
    .select([
      "orders.id as draft_order_id",
      "estimate.final_price_cents as estimate_final_price_cents",
      "estimate.updated_at as estimate_updated_at",
      "estimate_updater.full_name as estimate_updated_by_name",
    ])
    .where("appointments.lead_id", "=", leadId)
    .where((eb) => eb.or([
      eb("appointments.cycle", "=", currentCycle),
      eb("appointments.status", "=", "scheduled"),
    ]))
    .orderBy("appointments.created_at", "desc");
}

export async function loadLeadAppointmentCards(db: Kysely<DB>, leadId: string, currentCycle: number) {
  const rows = await leadAppointmentCardsQuery(db, leadId, currentCycle).execute();
  return splitAppointmentCards(rows, currentCycle);
}

export function estimateForAppointment(row: {
  estimate_final_price_cents: number | null;
  estimate_updated_at: Date | null;
  estimate_updated_by_name: string | null;
}) {
  return row.estimate_final_price_cents != null ? {
    finalPriceCents: row.estimate_final_price_cents,
    updatedAt: row.estimate_updated_at!,
    updatedByName: row.estimate_updated_by_name ?? "Unknown",
  } : null;
}
