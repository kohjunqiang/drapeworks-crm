"use server";

import "server-only";

import { sql } from "kysely";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { syncFulfilmentArrangement } from "@/lib/calendar/fulfilment-sync";
import { db } from "@/lib/db/kysely";
import {
  confirmCustomerInstallationDate,
  orderInstallationAppointmentSource,
} from "@/lib/fulfilment/installation-notice";
import { canScheduleInstallation } from "@/lib/fulfilment/status";
import { reconcileFulfilmentStatus } from "@/lib/logistics/reconcile";
import { requirePortal } from "@/lib/scheduling/auth";
import {
  getOffer,
  lockSchedule,
} from "@/lib/scheduling/capacity";
import { ensureTask, refreshShortages } from "@/lib/scheduling/tasks";

const INVALID_PORTAL_SESSION = "Invalid installation portal session";
const SESSION_TIME = { am: "11:00", pm: "14:00" } as const;
const ARRIVAL_LABEL = { am: "10:30–11:30 am", pm: "2–3 pm" } as const;

const isoDateSchema = z.iso.date();
const bookCustomerSchema = z
  .object({
    token: z.uuid(),
    date: isoDateSchema,
    session: z.enum(["am", "pm"]),
    version: z.string().min(1).max(200).nullable(),
  })
  .strict();
const requestCustomerSchema = z
  .object({
    token: z.uuid(),
    kind: z.enum(["preferences", "reschedule"]),
    note: z.string().max(1000),
    dates: z.array(isoDateSchema).max(2),
  })
  .strict();

type ActionResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

class CustomerActionError extends Error {}

function invalidPortal(error: unknown): boolean {
  return error instanceof Error && error.message === INVALID_PORTAL_SESSION;
}

function failure(error: unknown, fallback: string): ActionResult<never> {
  if (error instanceof CustomerActionError) {
    return { ok: false, error: error.message };
  }
  if (invalidPortal(error)) {
    return {
      ok: false,
      error: "Your secure session has expired. Sign in again to continue.",
    };
  }
  return { ok: false, error: fallback };
}

function sgInstant(date: string, time: string): Date {
  return new Date(`${date}T${time}:00+08:00`);
}

function isWeekday(date: string): boolean {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay();
  return day >= 1 && day <= 5;
}

function revalidateBooking(token: string, orderId: string): void {
  revalidatePath(`/booking/${token}`);
  revalidatePath(`/orders/${orderId}`);
  revalidatePath("/orders");
  revalidatePath(`/installations/${orderId}`);
  revalidatePath("/installations");
  revalidatePath("/installations/crew");
}

export async function bookCustomer(input: unknown): Promise<ActionResult<string>> {
  const parsed = bookCustomerSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "Check the booking details and try again." };
  }

  try {
    const committed = await db.transaction().execute(async (trx) => {
      await lockSchedule(trx);
      const link = await requirePortal(trx, parsed.data.token, "customer");
      if (!link.orderId) {
        throw new CustomerActionError(
          "This booking link is not available. Contact the Drapeworks team.",
        );
      }

      const order = await trx
        .selectFrom("orders")
        .select(["id", "stage", "current_status", "site_address"])
        .where("id", "=", link.orderId)
        .forUpdate()
        .executeTakeFirst();
      if (
        !order ||
        order.stage !== "order" ||
        !canScheduleInstallation(order.current_status)
      ) {
        throw new CustomerActionError(
          "This installation cannot be booked online. Contact the Drapeworks team.",
        );
      }

      const previousArrangement = await trx
        .selectFrom("fulfilment_arrangements")
        .select(["id", "cancelled_at", "address"])
        .where("order_id", "=", order.id)
        .forUpdate()
        .executeTakeFirst();
      const offer = await getOffer(trx, order.id, link.crewId);
      const actualVersion = offer.booking?.version ?? null;
      if (actualVersion !== parsed.data.version) {
        throw new CustomerActionError(
          "The installation times have changed. Review the latest times and try again.",
        );
      }

      const notice = await confirmCustomerInstallationDate(
        {
          targetDate: parsed.data.date,
          appointmentSource: orderInstallationAppointmentSource(order.id, trx),
          independentMinimumDate: offer.start ?? undefined,
        },
        trx,
      );
      if (!notice.allowed) {
        throw new CustomerActionError(notice.message);
      }

      const offered = offer.slots.some(
        (slot) =>
          slot.date === parsed.data.date && slot.session === parsed.data.session,
      );
      if (!offered) {
        throw new CustomerActionError(
          "That arrival window is no longer available. Review the latest times and try again.",
        );
      }

      const address = previousArrangement?.cancelled_at
        ? order.site_address
        : (previousArrangement?.address ?? order.site_address);
      if (!address?.trim()) {
        throw new CustomerActionError(
          "This installation cannot be booked online yet. Contact the Drapeworks team.",
        );
      }

      const time = SESSION_TIME[parsed.data.session];
      const scheduledAt = sgInstant(parsed.data.date, time);
      const durationMinutes = offer.work.minutes;
      const capacityMinutes = offer.booking?.capacityMinutes ?? durationMinutes;
      const arrangement = await trx
        .insertInto("fulfilment_arrangements")
        .values({
          order_id: order.id,
          scheduled_at: scheduledAt,
          duration_mins: durationMinutes,
          capacity_duration_mins: capacityMinutes,
          address,
          google_sync_state: "pending",
          google_sync_error: null,
          created_by: link.createdBy,
          installation_crew_id: link.crewId,
        })
        .onConflict((conflict) =>
          conflict.column("order_id").doUpdateSet({
            scheduled_at: scheduledAt,
            duration_mins: durationMinutes,
            capacity_duration_mins: capacityMinutes,
            address,
            google_sync_state: "pending",
            google_sync_error: null,
            cancelled_at: null,
            cancelled_by: null,
            cancellation_reason: null,
            installation_crew_id: link.crewId,
            // A re-book after cancellation must not resurrect an installer link
            // already sent out; a live reschedule keeps the existing token.
            ...(previousArrangement?.cancelled_at
              ? { installer_token: sql`gen_random_uuid()` }
              : {}),
          }),
        )
        .returning("id")
        .executeTakeFirstOrThrow();

      const eventType =
        !previousArrangement || previousArrangement.cancelled_at
          ? "booked"
          : "rescheduled";
      await trx
        .insertInto("fulfilment_arrangement_events")
        .values({
          arrangement_id: arrangement.id,
          event_type: eventType,
          scheduled_at: scheduledAt,
          duration_mins: durationMinutes,
          address,
          cancellation_reason: null,
          created_by: link.createdBy,
        })
        .execute();

      const customerAuditNote = eventType === "rescheduled"
        ? `Customer rescheduled online to ${parsed.data.date}, arrival ${ARRIVAL_LABEL[parsed.data.session]}.`
        : `Customer booked online for ${parsed.data.date}, arrival ${ARRIVAL_LABEL[parsed.data.session]}.`;
      const now = new Date();
      await trx
        .updateTable("installation_tasks")
        .set({
          resolved_at: now,
          resolved_by: link.createdBy,
        })
        .where("order_id", "=", order.id)
        .where("resolved_at", "is", null)
        .where("kind", "in", ["preferences", "reschedule", "shortage"])
        .execute();

      // Arrangement events have no actor metadata column. A resolved task is
      // the durable customer-authored audit record; created_by remains the
      // staff sponsor required by the foreign key.
      await trx
        .insertInto("installation_tasks")
        .values({
          order_id: order.id,
          kind: eventType === "rescheduled" ? "reschedule" : "preferences",
          owner: "ops",
          note: customerAuditNote,
          resolved_at: now,
          resolved_by: link.createdBy,
        })
        .execute();

      await reconcileFulfilmentStatus(trx, {
        orderId: order.id,
        createdBy: link.createdBy,
        fulfilmentNote:
          `[CUSTOMER] Installation booked for ${parsed.data.date} ${time}`,
      });
      await refreshShortages(trx);

      return { arrangementId: arrangement.id, orderId: order.id };
    });

    // An unexpected Calendar or sync-state write failure cannot undo a
    // confirmed appointment. The persisted sync state remains retryable.
    await syncFulfilmentArrangement(committed.arrangementId).catch(() => undefined);
    revalidateBooking(parsed.data.token, committed.orderId);
    return {
      ok: true,
      data: `Installation confirmed for ${parsed.data.date}, arrival ${ARRIVAL_LABEL[parsed.data.session]}.`,
    };
  } catch (error) {
    return failure(
      error,
      "We could not confirm that installation time. Review the latest times and try again.",
    );
  }
}

export async function requestCustomer(input: unknown): Promise<ActionResult<string>> {
  const parsed = requestCustomerSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: "Check the request details and try again." };
  }

  try {
    const committed = await db.transaction().execute(async (trx) => {
      await lockSchedule(trx);
      const link = await requirePortal(trx, parsed.data.token, "customer");
      if (!link.orderId) {
        throw new CustomerActionError(
          "This booking link is not available. Contact the Drapeworks team.",
        );
      }

      const order = await trx
        .selectFrom("orders")
        .select(["id", "stage", "current_status"])
        .where("id", "=", link.orderId)
        .forUpdate()
        .executeTakeFirst();
      if (
        !order ||
        order.stage !== "order" ||
        !canScheduleInstallation(order.current_status)
      ) {
        throw new CustomerActionError(
          "Requests cannot be sent for this order. Contact the Drapeworks team.",
        );
      }

      const offer = await getOffer(trx, order.id, link.crewId);
      if (offer.work.route !== "crew") {
        throw new CustomerActionError(
          "Requests cannot be sent for this installation. Contact the Drapeworks team.",
        );
      }
      const expectedKind = offer.booking ? "reschedule" : "preferences";
      if (parsed.data.kind !== expectedKind) {
        throw new CustomerActionError(
          "This page has changed. Refresh it and send the request again.",
        );
      }
      if (expectedKind === "reschedule" && offer.locked) {
        throw new CustomerActionError(
          "This installation is too close to change online. Contact the Drapeworks team to reschedule.",
        );
      }

      const dates = [...new Set(parsed.data.dates)];
      for (const date of dates) {
        if (
          !offer.start ||
          !offer.end ||
          !isWeekday(date) ||
          date < offer.start ||
          date > offer.end
        ) {
          throw new CustomerActionError(
            "Choose weekdays inside the eligible installation period, or send a note without dates.",
          );
        }
      }

      const trimmedNote = parsed.data.note.trim();
      const noteParts: string[] = [];
      if (dates.length > 0) {
        noteParts.push(`Preferred dates: ${dates.join(", ")}`);
      }
      if (trimmedNote) noteParts.push(`Customer note: ${trimmedNote}`);
      if (noteParts.length === 0) {
        noteParts.push("Customer asked the Drapeworks team to make contact.");
      }

      await ensureTask(trx, order.id, expectedKind, noteParts.join("\n"));
      return { orderId: order.id, kind: expectedKind };
    });

    revalidateBooking(parsed.data.token, committed.orderId);
    return {
      ok: true,
      data:
        committed.kind === "reschedule"
          ? "Reschedule request sent. Your current appointment remains confirmed while the team reviews it."
          : "Request sent. The Drapeworks team will contact you.",
    };
  } catch (error) {
    return failure(
      error,
      "We could not send that request. Please try again or contact the Drapeworks team.",
    );
  }
}
