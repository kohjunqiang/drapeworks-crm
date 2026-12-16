import "server-only";

import { sql, type Kysely } from "kysely";
import { notFound } from "next/navigation";
import { z } from "zod";

import { requireRole } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import type { DB, FulfilmentStatus } from "@/lib/db/schema";
import { canScheduleInstallation } from "@/lib/fulfilment/status";
import { todayInSingapore } from "@/lib/leads/sg-date";
import { primaryOrderIdentifier } from "@/lib/orders/reference";

import {
  DEFAULT_CREW,
  getOffer,
  jobsFor,
  lockSchedule,
  readRules,
  SchedulingOrderUnavailable,
  workForOrders,
  type CapacityOffer,
} from "./capacity";
import { crewBufferBlockedSlots, crewMonthEnd, crewMonthStart, readCrewShifts } from "./crew";
import { CUSTOMER_SHORTAGE_NOTE, ensureTask } from "./tasks";

const deskStatuses: FulfilmentStatus[] = ["shipping_sg", "delivered_checked", "fulfilment"];
const monthPattern = /^\d{4}-(0[1-9]|1[0-2])$/;
const hangingNote = "Arrange curtain hanging on the customer's existing tracks.";

type PortalTarget = { kind: "crew"; crewId: string } | { kind: "customer"; orderId: string };

export function installationPortalUrl(kind: PortalTarget["kind"], token: string): string | null {
  const base = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  if (!base) return null;
  try {
    const site = new URL(base);
    if (!["http:", "https:"].includes(site.protocol) || site.username || site.password) return null;
    return new URL(`/${kind === "crew" ? "crew" : "booking"}/${token}`, site).href;
  } catch {
    return null;
  }
}

/** Includes expired records so they can be revoked before inserting a replacement. */
export function portalTargetLinks(trx: Kysely<DB>, target: PortalTarget) {
  const links = trx.selectFrom("installation_links")
    .where("revoked_at", "is", null)
    .where("kind", "=", target.kind);
  return target.kind === "crew"
    ? links.where("crew_id", "=", target.crewId)
    : links.where("order_id", "=", target.orderId);
}

async function openTasks(trx: Kysely<DB>, orderIds: string[]) {
  if (orderIds.length === 0) return [];
  const rows = await trx.selectFrom("installation_tasks")
    .select(["id", "order_id as orderId", "kind", "owner", "note", "created_at as createdAt"])
    .where("order_id", "in", orderIds)
    .where("resolved_at", "is", null)
    .orderBy("created_at")
    .execute();
  return rows.map(({ orderId, createdAt, ...task }) => ({
    orderId,
    task: { ...task, createdAt: createdAt.toISOString() },
  }));
}

type DeskTask = Awaited<ReturnType<typeof openTasks>>[number]["task"];

function activeCustomerLink(trx: Kysely<DB>, orderId: string) {
  return portalTargetLinks(trx, { kind: "customer", orderId })
    .innerJoin("installation_crews as crew", "crew.id", "installation_links.crew_id")
    .select("installation_links.crew_id")
    .where("expires_at", ">", sql<Date>`statement_timestamp()`)
    .where("crew.active", "=", true)
    .executeTakeFirst();
}

function lacksShortageTask(offer: CapacityOffer, tasks: DeskTask[]): boolean {
  return offer.reason !== "order_not_ready" &&
    !offer.booking &&
    offer.slots.length === 0 &&
    !tasks.some((task) => task.kind === "shortage");
}

async function recheckObservedShortage(trx: Kysely<DB>, orderId: string) {
  await lockSchedule(trx);
  const link = await activeCustomerLink(trx, orderId);
  const offer = await getOffer(trx, orderId, link?.crew_id ?? DEFAULT_CREW);
  let tasks = (await openTasks(trx, [orderId])).map(({ task }) => task);
  if (link && lacksShortageTask(offer, tasks)) {
    await ensureTask(trx, orderId, "shortage", CUSTOMER_SHORTAGE_NOTE);
    tasks = (await openTasks(trx, [orderId])).map(({ task }) => task);
  }
  return { linked: Boolean(link), offer, tasks };
}

async function assignNewHangingTasks(trx: Kysely<DB>, orderIds: string[]) {
  if (orderIds.length === 0) return;
  const previouslyAssigned = await trx.selectFrom("installation_tasks")
    .select("order_id")
    .where("order_id", "in", orderIds)
    .where("kind", "=", "hanging")
    .execute();
  const assigned = new Set(previouslyAssigned.map((task) => task.order_id));
  const unassigned = orderIds.filter((id) => !assigned.has(id));
  if (unassigned.length === 0) return;

  await lockSchedule(trx);
  const eligible = await trx.selectFrom("orders as o")
    .select("o.id")
    .where("o.id", "in", unassigned)
    .where("o.stage", "=", "order")
    .where("o.current_status", "in", deskStatuses)
    .where((eb) => eb.not(eb.exists(
      eb.selectFrom("installation_tasks as t").select("t.id")
        .whereRef("t.order_id", "=", "o.id")
        .where("t.kind", "=", "hanging"),
    )))
    .where((eb) => eb.not(eb.exists(
      eb.selectFrom("fulfilment_arrangements as fa").select("fa.id")
        .whereRef("fa.order_id", "=", "o.id")
        .where("fa.cancelled_at", "is", null),
    )))
    .orderBy("o.id")
    .forUpdate()
    .execute();
  const work = await workForOrders(trx, eligible.map((order) => order.id));
  for (const [orderId, estimate] of work) {
    if (estimate.route === "jason") await ensureTask(trx, orderId, "hanging", hangingNote);
  }
}

export async function getDesk() {
  await requireRole(["admin", "ops"]);
  return db.transaction().execute(async (trx) => {
    const orders = await trx
      .selectFrom("orders as o")
      .innerJoin("customers as c", "c.id", "o.customer_id")
      .leftJoin("installation_links as l", (join) => join
        .onRef("l.order_id", "=", "o.id")
        .on("l.kind", "=", "customer")
        .on("l.revoked_at", "is", null)
        .on("l.expires_at", ">", sql<Date>`statement_timestamp()`))
      .leftJoin("installation_crews as crew", (join) => join
        .onRef("crew.id", "=", "l.crew_id")
        .on("crew.active", "=", true))
      .leftJoin("fulfilment_arrangements as fa", (join) => join
        .onRef("fa.order_id", "=", "o.id")
        .on("fa.cancelled_at", "is", null))
      .select([
        "o.id", "o.order_reference", "o.display_id", "o.current_status",
        "c.name as customer", "crew.id as linkedCrew", "fa.id as bookingId",
      ])
      .where("o.stage", "=", "order")
      .where((eb) => eb.or([
        eb("crew.id", "is not", null),
        eb.exists(eb.selectFrom("installation_tasks as t").select("t.id")
          .whereRef("t.order_id", "=", "o.id")
          .where("t.resolved_at", "is", null)),
        eb.and([eb("o.current_status", "in", deskStatuses), eb("fa.id", "is", null)]),
      ]))
      .orderBy("o.updated_at", "desc")
      .execute();

    const orderIds = orders.map((order) => order.id);
    const work = await workForOrders(trx, orderIds);
    await assignNewHangingTasks(trx, orders
      .filter((order) => !order.bookingId && deskStatuses.includes(order.current_status) && work.get(order.id)?.route === "jason")
      .map((order) => order.id));

    const tasksByOrder = new Map<string, DeskTask[]>();
    for (const { orderId, task } of await openTasks(trx, orderIds)) {
      const tasks = tasksByOrder.get(orderId) ?? [];
      tasks.push(task);
      tasksByOrder.set(orderId, tasks);
    }

    const rows = [];
    for (const order of orders) {
      const route = work.get(order.id)?.route ?? "none";
      let tasks = tasksByOrder.get(order.id) ?? [];
      let linked = order.linkedCrew !== null;
      let count: number | null = null;
      if (order.linkedCrew && !order.bookingId && canScheduleInstallation(order.current_status)) {
        try {
          let offer = await getOffer(trx, order.id, order.linkedCrew);
          if (lacksShortageTask(offer, tasks)) {
            ({ linked, offer, tasks } = await recheckObservedShortage(trx, order.id));
          }
          count = linked && !offer.booking ? new Set(offer.slots.map((slot) => slot.date)).size : null;
        } catch (error) {
          if (error instanceof SchedulingOrderUnavailable) continue;
          throw error;
        }
      }
      if (route === "none" && tasks.length === 0 && !linked) continue;
      rows.push({
        orderId: order.id,
        reference: primaryOrderIdentifier(order.order_reference, order.display_id),
        customer: order.customer,
        status: order.current_status,
        tasks,
        linked,
        count,
        route,
      });
    }
    return { rows };
  });
}

export async function getDeskOrder(orderId: string) {
  await requireRole(["admin", "ops"]);
  if (!z.uuid().safeParse(orderId).success) notFound();
  return db.transaction().execute(async (trx) => {
    const order = await trx.selectFrom("orders as o")
      .innerJoin("customers as c", "c.id", "o.customer_id")
      .select(["o.order_reference", "o.display_id", "o.current_status", "c.name as customer"])
      .where("o.id", "=", orderId)
      .where("o.stage", "=", "order")
      .executeTakeFirst();
    if (!order) notFound();
    const link = await activeCustomerLink(trx, orderId);
    let linked = Boolean(link);
    let offer: CapacityOffer;
    let tasks: DeskTask[];
    try {
      offer = await getOffer(trx, orderId, link?.crew_id ?? DEFAULT_CREW);
      if (!offer.booking && offer.work.route === "jason" && deskStatuses.includes(order.current_status)) {
        await assignNewHangingTasks(trx, [orderId]);
      }
      tasks = (await openTasks(trx, [orderId])).map(({ task }) => task);
      if (linked && lacksShortageTask(offer, tasks)) {
        ({ linked, offer, tasks } = await recheckObservedShortage(trx, orderId));
      }
    } catch (error) {
      if (error instanceof SchedulingOrderUnavailable) notFound();
      throw error;
    }
    return {
      reference: primaryOrderIdentifier(order.order_reference, order.display_id),
      customer: order.customer,
      offer,
      linked,
      url: null,
      tasks,
    };
  });
}

export async function getDeskCrew(month: string) {
  await requireRole(["admin", "ops"]);
  if (!monthPattern.test(month) || month.startsWith("0000")) notFound();
  const today = todayInSingapore();
  return db.transaction().execute(async (trx) => {
    const crew = await trx.selectFrom("installation_crews")
      .select(["id", "name", "pin_hashes"])
      .where("id", "=", DEFAULT_CREW)
      .where("active", "=", true)
      .executeTakeFirst();
    if (!crew) notFound();
    const link = await portalTargetLinks(trx, { kind: "crew", crewId: crew.id })
      .select("token")
      .where("expires_at", ">", sql<Date>`now()`)
      .executeTakeFirst();
    const shifts = await readCrewShifts(trx, crew.id, month);
    const jobs = await jobsFor(trx, crew.id, crewMonthStart(month), crewMonthEnd(month));
    return {
      name: crew.name,
      month,
      today,
      url: link ? installationPortalUrl("crew", link.token) : null,
      pinsConfigured: crew.pin_hashes.length === 2,
      shifts,
      jobs,
      blocked: crewBufferBlockedSlots(jobs, await readRules(trx)),
    };
  });
}
