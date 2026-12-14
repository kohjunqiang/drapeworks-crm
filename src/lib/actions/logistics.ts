"use server";

import "server-only";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireRole } from "@/lib/auth/require-role";
import { assertOrderVisible, isOpsSession } from "@/lib/orders/visibility";
import { db } from "@/lib/db/kysely";
import type { FulfilmentStatus } from "@/lib/db/schema";
import { canRecordShipmentArrival } from "@/lib/logistics/arrival-status";
import { loadOrderShipmentState } from "@/lib/logistics/load";
import { reconcileFulfilmentStatus } from "@/lib/logistics/reconcile";
import {
  normalizeFreightNumber,
  usableFreightNumber,
} from "@/lib/logistics/freight";
import {
  freightUnavailableReason,
  isFreightAssignable,
  type ScopedFreightComponent,
  type ScopedFreightOrder,
} from "@/lib/logistics/freight-scope";
import {
  hasExactShipmentCategories,
  requiresLocalDelivery,
  SHIPMENT_CATEGORIES,
} from "@/lib/logistics/shipments";
import { primaryOrderIdentifier } from "@/lib/orders/reference";
import { statusIndex } from "@/lib/status-flow";

const optionalNumber = z.string().max(200).nullable()
  .transform((value) => value?.trim() || null);
const shipmentSchema = z.object({
  category: z.enum(SHIPMENT_CATEGORIES),
  localDeliveryNumber: optionalNumber,
  overseasFreightNumber: optionalNumber,
  expectedUpdatedAt: z.coerce.date(),
});
const schema = z.object({
  orderId: z.string().uuid(),
  shipments: z.array(shipmentSchema).max(SHIPMENT_CATEGORIES.length),
});

export async function saveDeliveryNumbers(input: unknown): Promise<void> {
  const session = await requireRole(["ops", "admin"]);
  const parsed = schema.parse(input);

  await db.transaction().execute(async (trx) => {
    const order = await trx.selectFrom("orders")
      .select(["current_status", "stage"])
      .where("id", "=", parsed.orderId)
      .forUpdate()
      .executeTakeFirst();
    if (!order) throw new Error("Order not found");
    assertOrderVisible(session, order);
    if (statusIndex(order.current_status) < statusIndex("sent_logistic")) {
      throw new Error(
        "Local delivery numbers are recorded when the order is sent to the logistic partner.",
      );
    }

    const state = await loadOrderShipmentState(trx, parsed.orderId);
    if (state.categories.length === 0) {
      throw new Error("No shipment orders found. Review the vendor orders first.");
    }
    const receivedCategories = parsed.shipments.map((shipment) => shipment.category);
    if (!hasExactShipmentCategories(state.categories, receivedCategories)) {
      throw new Error("Shipment categories changed. Refresh and try again.");
    }

    const overseasRequired =
      statusIndex(order.current_status) >= statusIndex("shipping_sg");
    if (
      overseasRequired &&
      parsed.shipments.some((shipment) =>
        !state.shipments.find((row) => row.category === shipment.category)
          ?.notNeeded &&
        !usableFreightNumber(shipment.overseasFreightNumber))
    ) {
      throw new Error("Enter an overseas freight number for every shipment.");
    }
    for (const shipment of parsed.shipments) {
      const existing = state.shipments.find(
        (row) => row.category === shipment.category,
      );
      if (existing?.notNeeded) continue;
      const localChanged = requiresLocalDelivery(shipment.category) &&
        shipment.localDeliveryNumber !== existing?.localDeliveryNumber;
      const overseasChanged = overseasRequired &&
        shipment.overseasFreightNumber !== existing?.overseasFreightNumber;
      if ((localChanged || overseasChanged) &&
        new Date(existing?.updatedAt ?? 0).getTime() !==
          shipment.expectedUpdatedAt.getTime()) {
        throw new Error(
          "Shipment numbers were updated by someone else. Refresh and try again.",
        );
      }
      if (existing?.arrivedCheckedAt && (localChanged || overseasChanged)) {
        throw new Error(
          `Reopen the arrival check for ${shipment.category} before changing its tracking numbers.`,
        );
      }
      if (requiresLocalDelivery(shipment.category) && !shipment.localDeliveryNumber) {
        throw new Error(`Enter the local delivery number for ${shipment.category}.`);
      }
      if (!overseasRequired && !requiresLocalDelivery(shipment.category)) {
        continue;
      }

      await trx.insertInto("order_shipments").values({
        order_id: parsed.orderId,
        category: shipment.category,
        local_delivery_number: requiresLocalDelivery(shipment.category)
          ? shipment.localDeliveryNumber
          : state.shipments.find((row) => row.category === shipment.category)
              ?.localDeliveryNumber ?? null,
        overseas_freight_number: overseasRequired
          ? shipment.overseasFreightNumber
          : null,
        overseas_freight_assigned_at:
          overseasRequired && shipment.overseasFreightNumber ? new Date() : null,
        source: "derived",
      }).onConflict((conflict) => conflict
        .columns(["order_id", "category"])
          .doUpdateSet({
          ...(requiresLocalDelivery(shipment.category)
            ? { local_delivery_number: shipment.localDeliveryNumber }
            : {}),
          ...(overseasRequired
            ? {
                overseas_freight_number: shipment.overseasFreightNumber,
                ...(overseasChanged
                  ? {
                      overseas_freight_assigned_at:
                        shipment.overseasFreightNumber ? new Date() : null,
                    }
                  : {}),
              }
            : {}),
          source: "derived",
        }))
        .execute();
    }
  });

  revalidatePath(`/orders/${parsed.orderId}`);
  revalidatePath("/orders");
}

const freightComponentSchema = z.object({
  orderId: z.string().uuid(),
  category: z.enum(SHIPMENT_CATEGORIES),
  // Optional expected-state: the usable freight code the caller saw at load
  // time. When present, a component whose code moved under the caller — for
  // example after a reassign was confirmed against an older code — fails the
  // whole save instead of being moved under a stale confirmation.
  expectedFreightNumber: z.string().max(200).nullable().optional(),
});

const freightAssignmentSchema = z.object({
  freightNumber: z.string().trim().min(1, "Enter a freight code.").max(200),
  components: z.array(freightComponentSchema).min(1, "Select at least one component.").max(250),
  confirmReassign: z.boolean().default(false),
});

function freightComponentKey(orderId: string, category: string): string {
  return `${orderId}:${category}`;
}

/** Adds order components to one overseas freight code. */
export async function assignFreightComponents(input: unknown): Promise<void> {
  const session = await requireRole(["ops", "admin"]);
  const parsed = freightAssignmentSchema.parse(input);
  const freightNumber = normalizeFreightNumber(parsed.freightNumber);
  const selectedKeys = new Set(
    parsed.components.map(({ orderId, category }) =>
      freightComponentKey(orderId, category)),
  );
  if (selectedKeys.size !== parsed.components.length) {
    throw new Error("A shipment component was selected more than once.");
  }

  const affectedOrderIds = await db.transaction().execute(async (trx) => {
    const selectedRows = await trx.selectFrom("order_shipments")
      .innerJoin("orders", "orders.id", "order_shipments.order_id")
      .select([
        "order_shipments.order_id",
        "order_shipments.category",
        "order_shipments.overseas_freight_number",
        "order_shipments.overseas_freight_assigned_at",
        "order_shipments.arrived_checked_at",
        "order_shipments.not_needed",
        "orders.current_status",
        "orders.stage",
      ])
      .where((eb) => eb.or(parsed.components.map(({ orderId, category }) =>
        eb.and([
          eb("order_shipments.order_id", "=", orderId),
          eb("order_shipments.category", "=", category),
        ]))))
      // Lock the order rows together with the shipment rows so the reconcile
      // below runs against an orders lock this transaction already holds —
      // the same lock the other status writers take first.
      .forUpdate(["order_shipments", "orders"])
      .execute();
    if (selectedRows.length !== selectedKeys.size) {
      throw new Error("One or more shipment components changed. Refresh and try again.");
    }
    for (const row of selectedRows) assertOrderVisible(session, row);

    const rows = new Map(selectedRows.map((row) => [
      freightComponentKey(row.order_id, row.category),
      row,
    ]));
    const expected = new Map(parsed.components.map((component) => [
      freightComponentKey(component.orderId, component.category),
      component.expectedFreightNumber,
    ]));
    const now = new Date();
    const affected = new Set<string>();

    for (const row of rows.values()) {
      if (row.not_needed) throw new Error("This shipment is marked Not needed. Restore it before assigning freight.");
      const existingNumber = usableFreightNumber(row.overseas_freight_number) ?? "";
      const existingNormalized = normalizeFreightNumber(existingNumber);
      const expectedNumber = expected.get(freightComponentKey(row.order_id, row.category));
      if (
        expectedNumber !== undefined &&
        existingNormalized !== normalizeFreightNumber(usableFreightNumber(expectedNumber) ?? "")
      ) {
        throw new Error(
          "A shipment's freight code changed since you loaded it. Reload the selected orders and try again.",
        );
      }
      // Expected-state callers loaded a scoped manifest — guard the whole
      // eligibility window, not just the code: an order that advanced past
      // shipping under the stale UI must fail here, not get a new code.
      if (
        expectedNumber !== undefined &&
        statusIndex(row.current_status) > statusIndex("shipping_sg")
      ) {
        throw new Error(
          "An order moved past the freight stage since you loaded it. Reload the selected orders and try again.",
        );
      }
      const belongsToThisCode = existingNormalized === freightNumber;
      const changesNumber = existingNormalized !== freightNumber;

      if (changesNumber && row.arrived_checked_at) {
        throw new Error(
          "An arrived component cannot be reassigned. Reopen its arrival from the order first.",
        );
      }
      if (
        existingNumber && !belongsToThisCode &&
        !parsed.confirmReassign
      ) {
        throw new Error("Confirm the components that will move from another freight code.");
      }
      if (
        statusIndex(row.current_status) < statusIndex("sent_to_vendor")
      ) {
        throw new Error("Freight can only be assigned after an order is sent to its vendor.");
      }
      if (!changesNumber) continue;

      await trx.updateTable("order_shipments")
        .set({
          overseas_freight_number: freightNumber,
          overseas_freight_assigned_at: belongsToThisCode
            ? row.overseas_freight_assigned_at ?? now
            : now,
        })
        .where("order_id", "=", row.order_id)
        .where("category", "=", row.category)
        .executeTakeFirstOrThrow();
      affected.add(row.order_id);
    }

    // Completing the freight manifest is itself a status fact: an order whose
    // required components all carry a real freight code is Shipping to SG.
    // Orders already at or past their reconciled status emit no events.
    for (const orderId of affected) {
      await reconcileFulfilmentStatus(trx, {
        orderId,
        createdBy: session.user.id,
      });
    }

    return [...affected];
  });

  for (const orderId of affectedOrderIds) revalidatePath(`/orders/${orderId}`);
  revalidatePath("/orders");
}

const arrivalsSchema = z.object({
  orderId: z.string().uuid(),
  arrivals: z.array(z.object({
    category: z.enum(SHIPMENT_CATEGORIES),
    arrivedChecked: z.boolean(),
    expectedUpdatedAt: z.coerce.date(),
  })).max(SHIPMENT_CATEGORIES.length),
  note: z.string().trim().max(2000).optional(),
  markDelivered: z.boolean().default(false),
}).refine((value) => value.arrivals.length > 0 || value.markDelivered, {
  message: "No arrival changes were submitted.",
});

export async function saveShipmentArrivals(
  input: unknown,
): Promise<{ delivered: boolean; status: FulfilmentStatus }> {
  const session = await requireRole(["ops", "admin"]);
  const parsed = arrivalsSchema.parse(input);

  const reconciled = await db.transaction().execute(async (trx) => {
    const order = await trx.selectFrom("orders")
      .select(["current_status", "stage"])
      .where("id", "=", parsed.orderId)
      .forUpdate()
      .executeTakeFirst();
    if (!order) throw new Error("Order not found");
    assertOrderVisible(session, order);
    if (!canRecordShipmentArrival(order.current_status)) {
      throw new Error(
        "Arrival progress can only be changed from Sent to Vendor through Shipping to SG.",
      );
    }

    // markDelivered is honoured wherever the arrival window is open: the
    // reconciliation performs the audited catch-up at any in-window status,
    // and a premature request still fails the whole save below.
    const state = await loadOrderShipmentState(trx, parsed.orderId);
    if (state.categories.length === 0) {
      throw new Error("No shipment orders found. Review the vendor orders first.");
    }
    const submittedCategories = parsed.arrivals.map((arrival) => arrival.category);
    if (new Set(submittedCategories).size !== submittedCategories.length ||
      submittedCategories.some((category) => !state.categories.includes(category))) {
      throw new Error("Shipment orders changed. Refresh and try again.");
    }

    const now = new Date();
    for (const arrival of parsed.arrivals) {
      const existing = state.shipments.find(
        (shipment) => shipment.category === arrival.category,
      );
      if (!existing) throw new Error("Shipment order not found");
      if (existing.notNeeded) throw new Error("This shipment is marked Not needed. Restore it before recording arrival.");
      if (new Date(existing.updatedAt).getTime() !== arrival.expectedUpdatedAt.getTime()) {
        throw new Error(
          "Shipment arrival progress was updated by someone else. Refresh and try again.",
        );
      }
      if (arrival.arrivedChecked && !usableFreightNumber(existing.overseasFreightNumber)) {
        throw new Error(
          `Enter a real overseas freight number for ${arrival.category} first.`,
        );
      }
      const wasArrived = Boolean(existing.arrivedCheckedAt);
      if (wasArrived === arrival.arrivedChecked) continue;
      if (wasArrived && !parsed.note) {
        throw new Error("Add a reason when reopening an arrival check.");
      }

      await trx.updateTable("order_shipments").set({
        arrived_checked_at: arrival.arrivedChecked ? now : null,
        arrived_checked_by: arrival.arrivedChecked ? session.user.id : null,
        arrival_note: parsed.note || null,
      }).where("order_id", "=", parsed.orderId)
        .where("category", "=", arrival.category)
        .executeTakeFirstOrThrow();
      await trx.insertInto("order_shipment_events").values({
        order_id: parsed.orderId,
        category: arrival.category,
        event_type: arrival.arrivedChecked
          ? "arrival_recorded"
          : "arrival_reopened",
        note: parsed.note || null,
        created_by: session.user.id,
      }).execute();
    }

    // A completed manifest catches the status up to Delivered & Checked — or
    // Fulfillment Arrangement when installation is already booked — even when
    // the last check-in lands while the order is still with the vendor. The
    // criteria are identical at every in-window status: every required row
    // arrived and carrying a real (non-placeholder) freight number.
    const reconciled = await reconcileFulfilmentStatus(trx, {
      orderId: parsed.orderId,
      createdBy: session.user.id,
    });
    if (
      parsed.markDelivered &&
      statusIndex(reconciled.to) < statusIndex("delivered_checked")
    ) {
      throw new Error(
        "Every required shipment needs a real overseas freight number and an arrival check before Delivered & Checked.",
      );
    }
    return reconciled;
  });

  revalidatePath(`/orders/${parsed.orderId}`);
  revalidatePath("/orders");
  return {
    delivered: statusIndex(reconciled.to) >= statusIndex("delivered_checked"),
    status: reconciled.to,
  };
}

const reopenArrivalSchema = z.object({
  orderId: z.string().uuid(),
  category: z.enum(SHIPMENT_CATEGORIES),
  expectedUpdatedAt: z.coerce.date(),
  reason: z.string().trim().min(1, "Reason required").max(2000),
});

export async function reopenShipmentArrival(input: unknown): Promise<void> {
  const session = await requireRole(["admin"]);
  const parsed = reopenArrivalSchema.parse(input);

  await db.transaction().execute(async (trx) => {
    const order = await trx.selectFrom("orders")
      .select("current_status")
      .where("id", "=", parsed.orderId)
      .forUpdate()
      .executeTakeFirst();
    if (!order) throw new Error("Order not found");
    if (order.current_status !== "delivered_checked") {
      throw new Error(
        "Revert the order to Delivered & Checked before reopening an arrival.",
      );
    }
    const shipment = await trx.selectFrom("order_shipments")
      .select(["arrived_checked_at", "updated_at"])
      .where("order_id", "=", parsed.orderId)
      .where("category", "=", parsed.category)
      .executeTakeFirst();
    if (!shipment?.arrived_checked_at) {
      throw new Error("This shipment is not marked as arrived.");
    }
    if (new Date(shipment.updated_at).getTime() !== parsed.expectedUpdatedAt.getTime()) {
      throw new Error(
        "Shipment arrival progress was updated by someone else. Refresh and try again.",
      );
    }
    await trx.updateTable("order_shipments").set({
      arrived_checked_at: null,
      arrived_checked_by: null,
      arrival_note: parsed.reason,
    }).where("order_id", "=", parsed.orderId)
      .where("category", "=", parsed.category)
      .executeTakeFirstOrThrow();
    await trx.insertInto("order_shipment_events").values({
      order_id: parsed.orderId,
      category: parsed.category,
      event_type: "arrival_reopened",
      note: parsed.reason,
      created_by: session.user.id,
    }).execute();
    await trx.insertInto("order_status_events").values({
      order_id: parsed.orderId,
      status: "shipping_sg",
      note: `Arrival reopened for ${parsed.category}: ${parsed.reason}`,
      created_by: session.user.id,
    }).execute();
  });

  revalidatePath(`/orders/${parsed.orderId}`);
  revalidatePath("/orders");
}

const neededSchema = z.object({
  orderId: z.string().uuid(),
  category: z.enum(SHIPMENT_CATEGORIES),
  notNeeded: z.boolean(),
  expectedUpdatedAt: z.coerce.date(),
});

export async function setShipmentNotNeeded(input: unknown): Promise<void> {
  const session = await requireRole(["ops", "admin"]);
  const parsed = neededSchema.parse(input);
  await db.transaction().execute(async (trx) => {
    const order = await trx.selectFrom("orders").select(["current_status", "stage"])
      .where("id", "=", parsed.orderId).forUpdate().executeTakeFirstOrThrow();
    assertOrderVisible(session, order);
    if (statusIndex(order.current_status) < statusIndex("sent_to_vendor") ||
        statusIndex(order.current_status) >= statusIndex("delivered_checked")) {
      throw new Error("Shipment requirements can only change before Delivered & Checked.");
    }
    const shipment = await trx.selectFrom("order_shipments").selectAll()
      .where("order_id", "=", parsed.orderId).where("category", "=", parsed.category)
      .forUpdate().executeTakeFirstOrThrow();
    if (new Date(shipment.updated_at).getTime() !== parsed.expectedUpdatedAt.getTime()) {
      throw new Error("Shipment changed. Refresh and try again.");
    }
    if (shipment.arrived_checked_at || usableFreightNumber(shipment.overseas_freight_number)) {
      throw new Error("Only unassigned shipments can be marked Not needed.");
    }
    if (shipment.not_needed === parsed.notNeeded) return;
    await trx.updateTable("order_shipments").set({ not_needed: parsed.notNeeded })
      .where("order_id", "=", parsed.orderId).where("category", "=", parsed.category).execute();
    await trx.insertInto("order_status_events").values({
      order_id: parsed.orderId, status: order.current_status,
      note: `${parsed.category}: ${parsed.notNeeded ? "marked Not needed" : "restored as needed"}`,
      created_by: session.user.id,
    }).execute();
    // Dropping a category can complete the required manifest on its own.
    await reconcileFulfilmentStatus(trx, {
      orderId: parsed.orderId,
      createdBy: session.user.id,
    });
  });
  revalidatePath("/orders");
  revalidatePath(`/orders/${parsed.orderId}`);
}

const scopedFreightSchema = z.object({
  orderIds: z.array(z.string().uuid()).min(1, "Select at least one order.").max(250),
});

/**
 * Fresh shipment facts for a hand-picked set of orders — the bulk "Assign
 * freight" sheet loads only these rows, so members of a freight code outside
 * the selection can never leak into the scoped manifest. Orders with no
 * shipment rows come back with an empty component list rather than being
 * silently dropped; orders that vanished entirely are reported by id.
 */
export async function getScopedFreightComponents(
  input: unknown,
): Promise<{ orders: ScopedFreightOrder[]; missingOrderIds: string[] }> {
  const session = await requireRole(["ops", "admin"]);
  const parsed = scopedFreightSchema.parse(input);
  const orderIds = [...new Set(parsed.orderIds)];

  // Ops never see quote or declined jobs: they come back as missing.
  let scopedQuery = db
    .selectFrom("orders")
    .innerJoin("customers", "customers.id", "orders.customer_id")
    .leftJoin("order_shipments", "order_shipments.order_id", "orders.id")
    .select([
      "orders.id as order_id",
      "orders.display_id",
      "orders.order_reference",
      "orders.current_status",
      "orders.development",
      "customers.name as customer_name",
      "order_shipments.category",
      "order_shipments.not_needed",
      "order_shipments.overseas_freight_number",
      "order_shipments.overseas_freight_assigned_at",
      "order_shipments.arrived_checked_at",
      "order_shipments.updated_at",
    ])
    .where("orders.id", "in", orderIds);
  if (isOpsSession(session)) {
    scopedQuery = scopedQuery.where("orders.stage", "=", "order").where("orders.is_draft", "=", false);
  }
  const rows = await scopedQuery.execute();

  const categoryOrder = new Map(
    SHIPMENT_CATEGORIES.map((category, index) => [category, index]),
  );
  const byOrder = new Map<string, ScopedFreightOrder>();
  for (const row of rows) {
    let order = byOrder.get(row.order_id);
    if (!order) {
      order = {
        orderId: row.order_id,
        orderIdentifier: primaryOrderIdentifier(row.order_reference, row.display_id),
        customerName: row.customer_name,
        development: row.development,
        currentStatus: row.current_status,
        components: [],
      };
      byOrder.set(row.order_id, order);
    }
    if (!row.category) continue; // left-join null: no shipment components yet
    const facts = {
      currentStatus: row.current_status,
      arrivedCheckedAt: row.arrived_checked_at
        ? new Date(row.arrived_checked_at).toISOString()
        : null,
      notNeeded: row.not_needed ?? false,
    };
    const component: ScopedFreightComponent = {
      orderId: row.order_id,
      orderIdentifier: order.orderIdentifier,
      customerName: order.customerName,
      development: order.development,
      category: row.category,
      notNeeded: facts.notNeeded,
      freightNumber: usableFreightNumber(row.overseas_freight_number),
      freightAssignedAt: row.overseas_freight_assigned_at
        ? new Date(row.overseas_freight_assigned_at).toISOString()
        : null,
      arrivedCheckedAt: facts.arrivedCheckedAt,
      updatedAt: new Date(row.updated_at ?? 0).toISOString(),
      currentStatus: row.current_status,
      assignable: isFreightAssignable(facts),
      unavailableReason: freightUnavailableReason(facts),
    };
    order.components.push(component);
  }

  const orders = [...byOrder.values()];
  for (const order of orders) {
    order.components.sort(
      (a, b) =>
        (categoryOrder.get(a.category) ?? 99) -
        (categoryOrder.get(b.category) ?? 99),
    );
  }
  orders.sort((a, b) =>
    a.orderIdentifier.localeCompare(b.orderIdentifier, undefined, {
      numeric: true,
    }),
  );

  const missingOrderIds = orderIds.filter((id) => !byOrder.has(id));
  return { orders, missingOrderIds };
}
