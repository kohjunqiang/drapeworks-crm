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
 * signal. Keep the appointment, lead stage, and analytics ledgers in the same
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
        .select(["lead_id", "scheduled_at", "status"])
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
      event_type: "completed",
      occurred_at: occurredAt,
      scheduled_at: appointment.scheduled_at,
      created_by: userId,
    }).execute();
  }

  const lead = await trx.selectFrom("leads")
    .select("funnel_stage")
    .where("id", "=", leadId)
    .forUpdate()
    .executeTakeFirstOrThrow();

  await trx.updateTable("leads").set({
    funnel_stage: "Send Quotation",
    last_outcome: null,
    next_action_date: null,
    updated_at: occurredAt,
  }).where("id", "=", leadId).execute();

  if (lead.funnel_stage !== "Send Quotation") {
    await trx.insertInto("lead_stage_events").values({
      lead_id: leadId,
      from_stage: lead.funnel_stage,
      to_stage: "Send Quotation",
      changed_at: occurredAt,
      changed_by: userId,
      source: "system",
    }).execute();
  }
}

/**
 * Resolve the lead an order workflow may synchronize. An explicit
 * orders.lead_id is authoritative — the unique index makes it the canonical
 * association. The appointment path is only a legacy fallback for orders
 * created before the link existed: a detached order (unlinked by Mark as
 * Won but still carrying appointment_id) must never move the lead its
 * appointment still names. The canonical check runs after the lead row lock
 * so a concurrent link swap cannot slip between the read and the write.
 * Callers must already hold the order row lock so lock order stays
 * orders → lead.
 */
export async function resolveLeadForOrderSync(
  trx: Transaction<DB>,
  order: { lead_id: string | null; appointment_id: string | null },
) {
  const candidateId = order.lead_id ?? (order.appointment_id
    ? (await trx.selectFrom("appointments").select("lead_id")
        .where("id", "=", order.appointment_id).executeTakeFirst())?.lead_id
    : null);
  if (!candidateId) return null;
  const lead = await trx.selectFrom("leads")
    .select(["id", "funnel_stage"])
    .where("id", "=", candidateId).forUpdate().executeTakeFirst();
  if (!lead) return null;
  if (!order.lead_id) {
    const canonical = await trx.selectFrom("orders").select("id")
      .where("lead_id", "=", lead.id).executeTakeFirst();
    if (canonical) return null;
  }
  return lead;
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
  return { customerId, nameOrSalutationChanged: contact.nameOrSalutationChanged, resyncAppointmentIds };
}

/**
 * Resolve the customer journey on the server. The dropdown is only guidance;
 * this transaction is the authority for lead eligibility, customer identity
 * and one-order-per-lead.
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

  // The lead picker carries only leadId. Resolve its one scheduled appointment
  // here so the order retains the booking/customer link and can complete it.
  const appointment = appointmentId || leadId
    ? await trx
        .selectFrom("appointments")
        .select(["id", "lead_id", "customer_id", "status"])
        .$if(Boolean(appointmentId), query => query.where("id", "=", appointmentId!))
        .$if(!appointmentId && Boolean(leadId), query =>
          query.where("lead_id", "=", leadId!).where("status", "=", "scheduled"))
        .forUpdate()
        .executeTakeFirst()
    : undefined;

  if (appointmentId && !appointment) throw new UserFacingError("This appointment is no longer available");
  if (appointment && appointment.status !== "scheduled") throw new UserFacingError("Only a scheduled appointment can start a consultation");
  if (appointment && leadId && appointment.lead_id !== leadId) throw new UserFacingError("The selected lead does not match this appointment");

  const resolvedLeadId = appointment?.lead_id ?? leadId;
  const lead = resolvedLeadId
    ? await trx
        .selectFrom("leads")
        .select(["id", "customer_id", "funnel_stage", "is_archived", "telegram_chat_id"])
        .where("id", "=", resolvedLeadId)
        .forUpdate()
        .executeTakeFirst()
    : undefined;

  if (resolvedLeadId && (!lead || lead.is_archived)) throw new UserFacingError("This lead is no longer available");
  if (lead && lead.funnel_stage !== ATTEND_APPOINTMENT_STAGE) throw new UserFacingError("Only a lead at Attend Appointment can start a consultation");

  if (lead) {
    const existingOrder = await trx.selectFrom("orders").select("id").where("lead_id", "=", lead.id).executeTakeFirst();
    if (existingOrder) throw new UserFacingError("This lead already has an order");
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
    // New customer path: an automatic match on mobile/Telegram keeps the
    // saved name ("Saved as <name>"); otherwise a customer is created.
    const resolved = await findOrCreateCustomer(trx, {
      name: customer.name,
      mobile: customer.mobile.trim() ? customer.mobile : null,
      telegramChatId: lead?.telegram_chat_id,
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
