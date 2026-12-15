import "server-only";

import { sql } from "kysely";
import { db } from "@/lib/db/kysely";
import { liveLeadSql } from "@/lib/leads/live-lead";
import { ATTEND_APPOINTMENT_STAGE } from "@/lib/leads/funnel-types";

import {
  PRE_DEPOSIT_ORDER_STATUSES,
  type ConsultationProduct,
} from "./consultation-selection";

/**
 * The consultation save action's first-job rule, in SQL form: only the first
 * non-draft job of an enquiry requires Attend Appointment. Once that enquiry
 * has a non-draft job — including the live quote a follow-up visit belongs to
 * — the appointment remains a valid consultation source in its own stage.
 */
export function consultationFirstJobGateSql() {
  return sql<boolean>`(
    leads.funnel_stage = ${ATTEND_APPOINTMENT_STAGE}
    or exists (
      select 1 from public.orders o
      where o.lead_id = leads.id
        and o.lead_cycle = leads.cycle
        and o.is_draft = false
    )
  )`;
}

/**
 * Leads with a current-cycle scheduled booking which may start a consultation
 * — the "Appointment leads" optgroup in the consultation picker. A new
 * scheduled lead qualifies on its own row only: an old paid order on the same
 * customer can never disqualify it, because the gate is THIS lead having no
 * job in its current enquiry.
 */
export async function loadConsultationLeadRows() {
  return db
    .selectFrom("leads")
    .innerJoin("appointments", (join) => join
      .onRef("appointments.lead_id", "=", "leads.id")
      .onRef("appointments.cycle", "=", "leads.cycle")
      .on("appointments.status", "=", "scheduled"))
    // A scheduled appointment's customer is its lead's customer (Phase 18A),
    // so the name, id and mobile all come from this one customer row.
    .innerJoin("customers", "customers.id", "appointments.customer_id")
    .select([
      "leads.id as lead_id", "customers.name as lead_name",
      "customers.id as customer_id",
      "customers.mobile as customer_mobile",
      "appointments.development as appointment_development",
      "leads.development as lead_development",
    ])
    .where(liveLeadSql())
    .where(consultationFirstJobGateSql())
    .orderBy("leads.updated_at", "desc")
    .execute();
}

/**
 * Customers reusable for another consultation. Every customer with at least
 * one order is returned; `has_pre_deposit_order` tells the picker whether they
 * belong under "Existing customers" or "Past customers". The development label
 * comes from the latest pre-deposit order when one exists — so an older unpaid
 * order still beats a newer paid one — and otherwise from the latest order
 * overall. Eligibility stays cross-product, as before.
 */
export async function loadRepeatCustomerRows() {
  const rows = await db
    .selectFrom("customers")
    .innerJoin("orders", "orders.customer_id", "customers.id")
    .select([
      "customers.id as customer_id",
      "customers.name as customer_name",
      "customers.mobile as customer_mobile",
      "orders.development",
      "orders.current_status as order_status",
    ])
    .orderBy("customers.id")
    .orderBy("orders.updated_at", "desc")
    .execute();

  const customers = new Map<string, {
    customer_id: string;
    customer_name: string;
    customer_mobile: string;
    development: string | null;
    has_pre_deposit_order: boolean;
  }>();

  // Rows arrive latest-first within each customer. The first row is therefore
  // the latest overall, while the first pre-deposit row is the latest unpaid
  // one even when a newer paid order exists.
  for (const row of rows) {
    let customer = customers.get(row.customer_id);
    if (!customer) {
      customer = {
        customer_id: row.customer_id,
        customer_name: row.customer_name,
        customer_mobile: row.customer_mobile ?? "",
        development: row.development,
        has_pre_deposit_order: false,
      };
      customers.set(row.customer_id, customer);
    }
    if (
      !customer.has_pre_deposit_order &&
      PRE_DEPOSIT_ORDER_STATUSES.includes(row.order_status)
    ) {
      customer.has_pre_deposit_order = true;
      customer.development = row.development;
    }
  }

  return [...customers.values()];
}

/**
 * Identity + address prefill for a returning customer remembered by the
 * product-scoped cookie. Address comes from the most recent pre-deposit order
 * of the CURRENT product when one exists, then the latest pre-deposit order of
 * the other product. A past customer with no unpaid orders falls back to the
 * latest order of any status so they can start a fresh consultation; only a
 * customer with no orders at all resolves to undefined.
 */
export async function loadCustomerPrefill(
  customerId: string,
  product: ConsultationProduct,
): Promise<
  | {
      customerId: string;
      customer: {
        name: string;
        salutation?: string;
        mobile: string;
        email?: string;
      };
      development: string | null;
      address: string | null;
    }
  | undefined
> {
  const rows = await db
    .selectFrom("customers")
    .innerJoin("orders", "orders.customer_id", "customers.id")
    .select([
      "customers.id",
      "customers.name",
      "customers.salutation",
      "customers.mobile",
      "customers.email",
      "orders.development",
      "orders.site_address",
      "orders.product_line",
      "orders.current_status as order_status",
    ])
    .where("customers.id", "=", customerId)
    .orderBy("orders.updated_at", "desc")
    .execute();
  if (rows.length === 0) return undefined;
  const preDepositRows = rows.filter((row) =>
    PRE_DEPOSIT_ORDER_STATUSES.includes(row.order_status),
  );
  const match =
    preDepositRows.find((row) => row.product_line === product) ??
    preDepositRows[0] ??
    rows[0];

  return {
    customerId: match.id,
    customer: {
      name: match.name,
      salutation: match.salutation ?? undefined,
      mobile: match.mobile ?? "",
      email: match.email ?? undefined,
    },
    development: match.development,
    address: match.site_address,
  };
}

export type BookedIdentity = {
  customer: {
    name: string;
    salutation?: string;
    mobile: string;
    email?: string;
  };
  development?: string | null;
  address?: string | null;
};

/**
 * Overlay the booked/selected identity and address onto template defaults
 * copied from an earlier consultation. The template supplies rooms and
 * measurements; the appointment or customer prefill supplies who this
 * consultation is for and where. An absent appointment field falls back to
 * the template value, so a booking with no address never blanks the copied
 * one — and a booking carrying no salutation keeps the template's.
 */
export function overlayAppointmentOntoDefaults<
  T extends {
    customer: { name: string; mobile: string; email?: string };
    order: { development?: string; site_address?: string };
  },
>(base: T, appointment: BookedIdentity): T {
  return {
    ...base,
    customer: {
      ...base.customer,
      name: appointment.customer.name,
      mobile: appointment.customer.mobile,
      email: appointment.customer.email ?? "",
      ...(appointment.customer.salutation === undefined
        ? {}
        : { salutation: appointment.customer.salutation }),
    },
    order: {
      ...base.order,
      development: appointment.development || base.order.development,
      site_address: appointment.address || base.order.site_address,
    },
  };
}
