import "server-only";

import type { Kysely } from "kysely";

import { db } from "@/lib/db/kysely";
import type { DB } from "@/lib/db/schema";
import { canScheduleInstallation } from "@/lib/fulfilment/status";
import { primaryOrderIdentifier } from "@/lib/orders/reference";

import { requirePortal } from "./auth";
import { getOffer, lockSchedule, SchedulingOrderUnavailable } from "./capacity";
import { CUSTOMER_SHORTAGE_NOTE, ensureTask } from "./tasks";

const INVALID_PORTAL_SESSION = "Invalid installation portal session";

type CustomerView = {
  orderId: string;
  reference: string;
  offer: Awaited<ReturnType<typeof getOffer>>;
  pending: string[];
  summary: string;
};

async function loadView(trx: Kysely<DB>, token: string): Promise<CustomerView | null> {
  let link: Awaited<ReturnType<typeof requirePortal>>;
  try {
    link = await requirePortal(trx, token, "customer");
  } catch (error) {
    if (error instanceof Error && error.message === INVALID_PORTAL_SESSION) return null;
    throw error;
  }
  if (!link.orderId) return null;

  const order = await trx
    .selectFrom("orders")
    .select(["id", "stage", "current_status", "order_reference", "display_id"])
    .where("id", "=", link.orderId)
    .executeTakeFirst();
  if (!order || order.stage !== "order" || !canScheduleInstallation(order.current_status)) {
    return null;
  }

  let offer: CustomerView["offer"];
  try {
    offer = await getOffer(trx, order.id, link.crewId);
  } catch (error) {
    if (error instanceof SchedulingOrderUnavailable) return null;
    throw error;
  }
  const pending = await trx
    .selectFrom("installation_tasks")
    .select("kind")
    .where("order_id", "=", order.id)
    .where("resolved_at", "is", null)
    .execute();
  return {
    orderId: order.id,
    reference: primaryOrderIdentifier(order.order_reference, order.display_id),
    offer,
    pending: pending.map((row) => row.kind),
    summary: offer.work.summary,
  };
}

function needsShortage({ offer, pending }: CustomerView): boolean {
  return offer.work.route === "crew" &&
    !offer.booking && offer.slots.length === 0 && !pending.includes("shortage");
}

export async function getCustomerView(token: string): Promise<Omit<CustomerView, "orderId"> | null> {
  return db.transaction().execute(async (trx) => {
    let view = await loadView(trx, token);
    if (!view) return null;
    if (needsShortage(view)) {
      await lockSchedule(trx);
      // A booking, revocation or crew submission can land while waiting for
      // the lock. Recheck both the session and the offer before writing.
      view = await loadView(trx, token);
      if (!view) return null;
      if (needsShortage(view)) {
        await ensureTask(trx, view.orderId, "shortage", CUSTOMER_SHORTAGE_NOTE);
        view.pending.push("shortage");
      }
    }
    return {
      reference: view.reference,
      offer: view.offer,
      pending: view.pending,
      summary: view.summary,
    };
  });
}
