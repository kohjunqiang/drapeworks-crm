import "server-only";

import type { AppointmentPrefill } from "@/components/orders/consultation-form";
import { db } from "@/lib/db/kysely";
import { liveLeadSql } from "@/lib/leads/live-lead";
import {
  consultationFirstJobGateSql,
  loadCustomerPrefill,
} from "@/lib/orders/consultation-customers";
import type { ConsultationProduct } from "@/lib/orders/consultation-selection";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type AppointmentPrefillResult = {
  prefill: AppointmentPrefill | undefined;
  staleBookingLink: boolean;
};

/**
 * The customer booked for this appointment, if the link carried one. A stale
 * or malformed booking link is explicit: callers must not fall back to the
 * product's remembered customer and accidentally quote a different person.
 */
export async function loadAppointmentPrefill(
  appointmentId: string | undefined,
  leadId: string | undefined,
  customerId: string | undefined,
  product: ConsultationProduct,
): Promise<AppointmentPrefillResult> {
  const stale = { prefill: undefined, staleBookingLink: true } as const;
  if (appointmentId) {
    if (!UUID_RE.test(appointmentId)) return stale;
    const booked = await db
      .selectFrom("appointments")
      .innerJoin("customers", "customers.id", "appointments.customer_id")
      .select([
        "appointments.id as appointment_id",
        "appointments.lead_id",
        "appointments.development as development",
        "appointments.address as address",
        "customers.id as customer_id",
        "customers.name as customer_name",
        "customers.salutation as customer_salutation",
        "customers.mobile as customer_mobile",
        "customers.email as customer_email",
      ])
      .innerJoin("leads", "leads.id", "appointments.lead_id")
      .where("appointments.id", "=", appointmentId)
      .where("appointments.status", "=", "scheduled")
      .whereRef("appointments.cycle", "=", "leads.cycle")
      .where(liveLeadSql())
      .where(consultationFirstJobGateSql())
      .executeTakeFirst();

    if (!booked) return stale;
    return {
      staleBookingLink: false,
      prefill: {
        id: booked.appointment_id,
        leadId: booked.lead_id,
        customerId: booked.customer_id,
        customer: {
          name: booked.customer_name,
          salutation: booked.customer_salutation ?? undefined,
          mobile: booked.customer_mobile ?? "",
          email: booked.customer_email ?? undefined,
        },
        development: booked.development,
        address: booked.address,
      },
    };
  }

  if (leadId) {
    if (!UUID_RE.test(leadId)) return stale;
    const lead = await db.selectFrom("leads")
      .innerJoin("appointments", (join) => join
        .onRef("appointments.lead_id", "=", "leads.id")
        .onRef("appointments.cycle", "=", "leads.cycle")
        .on("appointments.status", "=", "scheduled"))
      // The appointment is the source of truth for the booked customer. Older
      // records may have an appointment customer even when leads.customer_id was
      // not backfilled, which previously left mobile blank on the order form.
      .innerJoin("customers", "customers.id", "appointments.customer_id")
      .select([
        "leads.id",
        "leads.development",
        "customers.id as customer_id",
        "customers.name as customer_name",
        "customers.salutation as customer_salutation",
        "customers.mobile as customer_mobile",
        "customers.email as customer_email",
        "appointments.id as appointment_id",
        "appointments.address as appointment_address",
        "appointments.development as appointment_development",
      ])
      .where("leads.id", "=", leadId)
      .where(liveLeadSql())
      .where(consultationFirstJobGateSql())
      .orderBy("appointments.created_at", "desc")
      .executeTakeFirst();

    if (!lead) return stale;
    return {
      staleBookingLink: false,
      prefill: {
        id: lead.appointment_id,
        leadId: lead.id,
        customerId: lead.customer_id,
        customer: {
          name: lead.customer_name,
          salutation: lead.customer_salutation ?? undefined,
          mobile: lead.customer_mobile ?? "",
          email: lead.customer_email ?? undefined,
        },
        development: lead.appointment_development ?? lead.development,
        address: lead.appointment_address,
      },
    };
  }

  if (!customerId || !UUID_RE.test(customerId)) {
    return { prefill: undefined, staleBookingLink: false };
  }
  // Cookie-remembered returning customer. Pre-deposit orders supply the
  // address when one exists; a past customer falls back to their latest order
  // so they can start a fresh consultation against the same customer record.
  return {
    prefill: await loadCustomerPrefill(customerId, product),
    staleBookingLink: false,
  };
}
