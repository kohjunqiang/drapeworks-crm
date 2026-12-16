import "server-only";

import { sql, type Kysely } from "kysely";

import type { DB } from "@/lib/db/schema";
import { canScheduleInstallation } from "@/lib/fulfilment/status";
import { STATUS_FLOW } from "@/lib/status-flow";

import { getOffer, SchedulingOrderUnavailable } from "./capacity";

type InstallationTaskKind = "shortage" | "preferences" | "reschedule" | "hanging";
type InstallationTaskOwner = "ops" | "jason";

export const CUSTOMER_SHORTAGE_NOTE =
  "No installation dates are currently available for this customer booking link.";

const ownerForKind: Record<InstallationTaskKind, InstallationTaskOwner> = {
  shortage: "ops",
  preferences: "ops",
  reschedule: "ops",
  hanging: "jason",
};

/**
 * Create or refresh the single unresolved task of this kind for an order.
 * Tasks are operator-owned follow-up promises, so capacity recovering must
 * never resolve one implicitly; only resolveTask may close it.
 */
export async function ensureTask(
  trx: Kysely<DB>,
  orderId: string,
  kind: InstallationTaskKind,
  note?: string,
): Promise<void> {
  await trx
    .insertInto("installation_tasks")
    .values({
      order_id: orderId,
      kind,
      owner: ownerForKind[kind],
      note: note ?? "",
    })
    .onConflict((oc) =>
      oc
        .columns(["order_id", "kind"])
        .where("resolved_at", "is", null)
        .doUpdateSet(kind === "preferences" || kind === "reschedule"
          ? {
            // A Resolve button rendered for the previous submission must
            // never resolve a newer request for the same order.
            id: sql`gen_random_uuid()`,
            created_at: sql`clock_timestamp()`,
            note: sql`case when btrim(installation_tasks.note) = '' then excluded.note
              else excluded.note || E'\n\nPrevious request at '
                || to_char(installation_tasks.created_at at time zone 'Asia/Singapore', 'YYYY-MM-DD HH24:MI:SS')
                || E' SGT\n' || installation_tasks.note end`,
          }
          : {
            note: sql`case when excluded.note <> '' then excluded.note else installation_tasks.note end`,
          }),
    )
    .execute();
}

/**
 * Re-check customer booking links that are still live but have no active
 * booking. A linked order with zero distinct open dates must always leave an
 * Ops shortage task behind; the converse is deliberately not true, so this
 * function never auto-resolves anything.
 */
export async function refreshShortages(trx: Kysely<DB>): Promise<void> {
  const links = await trx
    .selectFrom("installation_links")
    .leftJoin("fulfilment_arrangements", (join) =>
      join
        .onRef("fulfilment_arrangements.order_id", "=", "installation_links.order_id")
        .on("fulfilment_arrangements.cancelled_at", "is", null),
    )
    .innerJoin("orders", "orders.id", "installation_links.order_id")
    .innerJoin("installation_crews", "installation_crews.id", "installation_links.crew_id")
    .select(["installation_links.order_id", "installation_links.crew_id"])
    .where("installation_links.kind", "=", "customer")
    .where("installation_links.revoked_at", "is", null)
    .where("installation_links.expires_at", ">", sql<Date>`now()`)
    .where("fulfilment_arrangements.id", "is", null)
    .where("orders.stage", "=", "order")
    .where("orders.current_status", "in", STATUS_FLOW.filter(canScheduleInstallation))
    .where("installation_crews.active", "=", true)
    .execute();

  for (const link of links) {
    if (!link.order_id) continue;
    let offer: Awaited<ReturnType<typeof getOffer>>;
    try {
      offer = await getOffer(trx, link.order_id, link.crew_id);
    } catch (error) {
      if (error instanceof SchedulingOrderUnavailable) continue;
      throw error;
    }
    if (!offer.booking && offer.slots.length === 0) {
      await ensureTask(trx, link.order_id, "shortage", CUSTOMER_SHORTAGE_NOTE);
    }
  }
}
