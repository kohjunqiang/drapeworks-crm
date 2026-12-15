import "server-only";

import type { Transaction } from "kysely";

import type { DB } from "@/lib/db/schema";
import { collisionError, linkRefusal } from "@/lib/customers/collision";
import { executeConfirmedCustomerLink } from "@/lib/customers/confirm-link";
import { findOrCreateCustomer, lockLiveCustomer, mobileEditCollision, setCustomerContact } from "@/lib/customers/identity";
import { ATTEND_APPOINTMENT_STAGE } from "@/lib/leads/funnel-types";
import { normalizeSalutation } from "@/lib/salutation";
import { UserFacingError } from "@/lib/user-facing-error";
import { queueZohoSalutationSync } from "@/lib/zoho/salutation-sync";

export type ResolvedOrderCustomer = {
  customerId: string;
  appointmentId: string | null;
  leadId: string | null;
  resyncAppointmentIds: string[];
};

/**
 * Finishing a non-draft consultation is also the authoritative attendance
 * signal. Keep the appointment and its analytics ledger in the same
 * transaction as the order so the journey cannot be left half-finished.
 */
export async function completeAppointmentForOrder(
  trx: Transaction<DB>,
  appointmentId: string | null,
  leadId: string | null,
  userId: string,
): Promise<void> {
  if (!leadId) return;

  const occurredAt = new Date();
  const appointment = appointmentId
    ? await trx
        .selectFrom("appointments")
        .select(["lead_id", "scheduled_at", "status", "cycle"])
        .where("id", "=", appointmentId)
        .where("lead_id", "=", leadId)
        .forUpdate()
        .executeTakeFirst()
    : undefined;

  if (appointmentId && !appointment) {
    throw new Error("This appointment is no longer available");
  }
  if (appointment?.status === "cancelled" || appointment?.status === "no_show") {
    throw new Error("A cancelled or no-show appointment cannot finish a consultation");
  }

  if (appointment?.status === "scheduled" && appointmentId) {
    await trx.updateTable("appointments")
      .set({ status: "completed", updated_at: occurredAt })
      .where("id", "=", appointmentId)
      .where("status", "=", "scheduled")
      .executeTakeFirstOrThrow();
    await trx.insertInto("appointment_events").values({
      appointment_id: appointmentId,
      lead_id: appointment.lead_id,
      cycle: appointment.cycle,
      event_type: "completed",
      occurred_at: occurredAt,
      scheduled_at: appointment.scheduled_at,
      created_by: userId,
    }).execute();
  }

  // Phase 18 §D: the lead's stage follows its jobs through the database
  // derive trigger (a new draft quote puts it at Send Quotation). The app no
  // longer forces the stage here.
}

type SubmittedCustomer = {
  name: string;
  mobile: string;
  email?: string;
  salutation?: string;
};

export type CustomerLinkOptions = {
  /** The collision target the user confirmed with Link. */
  linkCustomerId?: string;
  /** The lead's updated_at as the form saw it; checked before any merge write. */
  leadExpectedUpdatedAt?: Date;
  actorRole: "consultant" | "admin";
};


/**
 * Explicit consultation/order-form edit of an existing customer's contact.
 * A new mobile that belongs to another live customer is a collision: without
 * a confirmed Link it refuses (CustomerCollisionError, readable in production);
 * with one it merges first (consultant within the Link rule, admin per A-Z) and
 * then applies the edit to the survivor — all inside the caller's transaction.
 */
export async function applyCustomerContactEdit(
  trx: Transaction<DB>,
  args: {
    customerId: string;
    leadId: string | null;
    customer: SubmittedCustomer;
    salutation: string | null;
    userId: string;
    options: CustomerLinkOptions;
  },
): Promise<{ customerId: string; nameOrSalutationChanged: boolean; resyncAppointmentIds: string[] }> {
  const { options } = args;
  let customerId = args.customerId;
  const resyncAppointmentIds: string[] = [];
  const current = await trx.selectFrom("customers").select(["mobile"]).where("id", "=", customerId).executeTakeFirst();
  const submittedMobile = args.customer.mobile.trim() ? args.customer.mobile : undefined;
  const collision = await mobileEditCollision(trx, customerId, submittedMobile, current?.mobile);

  if (collision) {
    if (!options.linkCustomerId) throw await collisionError(trx, customerId, collision, options.actorRole);
    if (options.linkCustomerId !== collision.customerId) {
      throw linkRefusal("This customer match changed. Review it and try again.");
    }
    if (args.leadId && options.leadExpectedUpdatedAt) {
      const lead = await trx.selectFrom("leads").select("updated_at").where("id", "=", args.leadId).executeTakeFirst();
      if (!lead || lead.updated_at.getTime() !== options.leadExpectedUpdatedAt.getTime()) {
        throw linkRefusal("This lead changed since you opened it. Reload and try again.");
      }
    }
    const linked = await executeConfirmedCustomerLink(trx, {
      currentCustomerId: customerId,
      targetCustomerId: collision.customerId,
      actorId: args.userId,
      actorRole: options.actorRole,
    });
    if (!linked.ok) throw linkRefusal(linked.error);
    customerId = linked.survivorId;
    resyncAppointmentIds.push(...linked.appointmentIds);
  } else if (options.linkCustomerId) {
    throw linkRefusal("This customer match changed. Review it and try again.");
  }

  const contact = await setCustomerContact(trx, customerId, {
    name: args.customer.name,
    // Drafts may leave mobile blank; do not erase the booked number.
    ...(submittedMobile !== undefined ? { mobile: submittedMobile } : {}),
    email: args.customer.email ?? null,
    salutation: args.salutation,
  });
  if (contact.collision) throw await collisionError(trx, customerId, contact.collision, options.actorRole);
  // The customer is the lead's identity (Phase 18D). A name or mobile change
  // bumps the customer's unarchived leads so a lead form opened on the old
  // identity is refused as stale instead of saving over it.
  if (contact.wrote.name || contact.wrote.mobile) {
    await trx.updateTable("leads").set({ updated_at: new Date() })
      .where("customer_id", "=", customerId).where("is_archived", "=", false).execute();
  }
  return { customerId, nameOrSalutationChanged: contact.nameOrSalutationChanged, resyncAppointmentIds };
}

/**
 * Resolve the customer journey on the server. The dropdown is only guidance;
 * this transaction is the authority for lead eligibility and customer
 * identity; resolveJobLead (orders/entry.ts) then picks the enquiry.
 */
export async function resolveOrderCustomer(
  trx: Transaction<DB>,
  appointmentId: string | undefined,
  leadId: string | undefined,
  customer: SubmittedCustomer,
  userId: string,
  selectedCustomerId?: string,
  options: CustomerLinkOptions = { actorRole: "consultant" },
): Promise<ResolvedOrderCustomer> {
  if (selectedCustomerId && (appointmentId || leadId)) {
    throw new UserFacingError("Choose either an appointment lead or an existing customer");
  }

  // The lead picker carries only leadId. Resolve its current-cycle scheduled
  // appointment here so the order retains the booking/customer link and can
  // complete it.
  const appointment = appointmentId || leadId
    ? await trx
        .selectFrom("appointments")
        .innerJoin("leads as appointment_lead", "appointment_lead.id", "appointments.lead_id")
        .select(["appointments.id", "appointments.lead_id", "appointments.customer_id", "appointments.status", "appointments.cycle"])
        .$if(Boolean(appointmentId), query => query.where("appointments.id", "=", appointmentId!))
        .$if(!appointmentId && Boolean(leadId), query =>
          query.where("appointments.lead_id", "=", leadId!)
            .where("appointments.status", "=", "scheduled")
            .whereRef("appointments.cycle", "=", "appointment_lead.cycle")
            .orderBy("appointments.created_at", "desc"))
        .forUpdate("appointments")
        .executeTakeFirst()
    : undefined;

  if (appointmentId && !appointment) throw new UserFacingError("This appointment is no longer available");
  if (appointment && appointment.status !== "scheduled") throw new UserFacingError("Only a scheduled appointment can start a consultation");
  if (appointment && leadId && appointment.lead_id !== leadId) throw new UserFacingError("The selected lead does not match this appointment");

  const resolvedLeadId = appointment?.lead_id ?? leadId;
  const lead = resolvedLeadId
    ? await trx
        .selectFrom("leads")
        .select(["id", "customer_id", "funnel_stage", "is_archived", "cycle"])
        .where("id", "=", resolvedLeadId)
        .forUpdate()
        .executeTakeFirst()
    : undefined;

  if (resolvedLeadId && (!lead || lead.is_archived)) throw new UserFacingError("This lead is no longer available");
  if (appointment && lead && appointment.cycle !== lead.cycle) {
    throw new UserFacingError("This appointment belongs to an earlier enquiry. Open the lead and start the consultation again.");
  }

  if (lead) {
    // Phase 18 §C: a lead holds many jobs. The Attend Appointment gate
    // applies only to the first job of an enquiry; which enquiry the job
    // joins (or whether it must Reopen first) is resolveJobLead's decision.
    const cycleJob = await trx.selectFrom("orders").select("id")
      .where("lead_id", "=", lead.id).where("lead_cycle", "=", lead.cycle).where("is_draft", "=", false)
      .executeTakeFirst();
    if (!cycleJob && lead.funnel_stage !== ATTEND_APPOINTMENT_STAGE) {
      throw new UserFacingError("Only a lead at Attend Appointment can start a consultation");
    }
  }

  if (appointment && lead) {
    if (!lead.customer_id) {
      // Repair a legacy appointment whose customer link predates the lead's
      // customer_id. The appointment is already locked and is authoritative.
      await trx.updateTable("leads")
        .set({ customer_id: appointment.customer_id, updated_at: new Date() })
        .where("id", "=", lead.id)
        .execute();
    } else if (appointment.customer_id !== lead.customer_id) {
      throw new UserFacingError("The appointment and selected lead belong to different customers");
    }
  }

  const journeyCustomerId = appointment?.customer_id ?? lead?.customer_id ?? null;
  if (selectedCustomerId && journeyCustomerId && selectedCustomerId !== journeyCustomerId) {
    throw new UserFacingError("The selected customer does not match this appointment");
  }
  // A picked customer must still be a live identity row (not merged away).
  const selectedCustomer = selectedCustomerId && !journeyCustomerId
    ? await lockLiveCustomer(trx, selectedCustomerId)
    : undefined;

  // The schema normalizes the title already; normalize again here so the
  // customer row and the queued Zoho push carry the canonical spelling even
  // if a caller bypasses the schema.
  const salutation = normalizeSalutation(customer.salutation);
  const existingCustomerId = journeyCustomerId ?? selectedCustomer?.id ?? null;

  if (!existingCustomerId) {
    // New customer path: an automatic match on mobile keeps the saved name
    // ("Saved as <name>"); otherwise a customer is created. Only a lead-less
    // order reaches here (every lead has a customer since Phase 18A), so there
    // is no lead or customer Telegram chat to carry over.
    const resolved = await findOrCreateCustomer(trx, {
      name: customer.name,
      mobile: customer.mobile.trim() ? customer.mobile : null,
      email: customer.email ?? null,
      salutation,
      createdBy: userId,
    });
    if (lead && !lead.customer_id) {
      await trx.updateTable("leads")
        .set({ customer_id: resolved.customerId, updated_at: new Date() })
        .where("id", "=", lead.id)
        .execute();
    }
    if (!resolved.matchedBy) {
      // A brand-new customer has no link row, so this is a no-op — kept for the
      // symmetric contract that every title save queues its durable retry.
      await queueZohoSalutationSync(trx, resolved.customerId, salutation);
    }
    return {
      customerId: resolved.customerId,
      appointmentId: appointment?.id ?? null,
      leadId: lead?.id ?? null,
      resyncAppointmentIds: [],
    };
  }

  const edited = await applyCustomerContactEdit(trx, {
    customerId: existingCustomerId,
    leadId: lead?.id ?? null,
    customer,
    salutation,
    userId,
    options,
  });
  // Durable retry marker, committed WITH the title save: a post-commit sync
  // that never runs leaves the row queued for retry instead of looking synced.
  if (edited.nameOrSalutationChanged) await queueZohoSalutationSync(trx, edited.customerId, salutation);

  return {
    customerId: edited.customerId,
    appointmentId: appointment?.id ?? null,
    leadId: lead?.id ?? null,
    resyncAppointmentIds: edited.resyncAppointmentIds,
  };
}
