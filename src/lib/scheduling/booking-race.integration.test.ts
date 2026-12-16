// This suite writes only to an explicitly selected disposable race database.
// It uses the two small blind orders from scripts/qa-schedule-local.ts and
// creates a separate crew for its shifts and portal links.
import { randomUUID } from "node:crypto";

import { sql, type Kysely } from "kysely";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { DB } from "@/lib/db/schema";

const ACTOR = "22222222-2222-4222-8222-2222222222aa";
const FIXTURE_ORDERS = [
  "5ced0000-0000-4000-8000-000001000001",
  "5ced0000-0000-4000-8000-000002000001",
] as const;
const FIXTURE_REFERENCES = ["QA-SCHED-01", "QA-SCHED-02"];
const DATABASE_NAME = "dw_schedule_race_local";
const TARGET = `postgresql://127.0.0.1:55439/${DATABASE_NAME}`;
const enabled =
  process.env.DATABASE_URL === TARGET && process.env.RUN_SCHEDULE_RACES === "1";

const mocks = vi.hoisted(() => ({
  calendarSync: vi.fn(async () => ({ ok: true })),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/auth/require-role", () => ({
  requireRole: async (roles: string[]) => {
    if (!roles.includes("admin")) throw new Error("Fixture requires the admin role");
    return { user: { id: "22222222-2222-4222-8222-2222222222aa" }, profile: { role: "admin" } };
  },
}));
vi.mock("@/lib/calendar/fulfilment-sync", () => ({
  syncFulfilmentArrangement: mocks.calendarSync,
}));
vi.mock("@/lib/scheduling/auth", () => ({
  requirePortal: async (trx: Kysely<DB>, token: string, kind: string) => {
    const row = await trx
      .selectFrom("installation_links")
      .select(["id", "crew_id as crewId", "order_id as orderId", "created_by as createdBy"])
      .where("token", "=", token)
      .where("kind", "=", kind)
      .where("revoked_at", "is", null)
      .where("expires_at", ">", new Date())
      .executeTakeFirst();
    if (!row) throw new Error("Invalid installation portal session");
    return row;
  },
}));

import { bookCustomer, requestCustomer } from "@/lib/actions/customer-booking";
import { saveInstallationBookingSettings } from "@/lib/actions/installation-settings";
import { db } from "@/lib/db/kysely";
import { addDays, todayInSingapore } from "@/lib/leads/sg-date";

import { getOffer, lockSchedule, readRules } from "./capacity";
import { getCustomerView } from "./customer";

type Link = { orderId: string; token: string };
type Notice = { customer_notice_days: number; version: number; updated_by: string | null };

const crewId = randomUUID();
let links: Link[] = [];
let availableDates: string[] = [];
let originalNotice: Notice | null = null;
let installedRaceCrew = false;
let noticeChanged = false;

function readNotice(trx: Kysely<DB>) {
  return trx.selectFrom("installation_booking_settings")
    .select(["customer_notice_days", "version", "updated_by"])
    .where("singleton", "=", true)
    .executeTakeFirstOrThrow();
}

function arrangement(orderId: string) {
  return db.selectFrom("fulfilment_arrangements")
    .select(["id", "order_id", "scheduled_at", "installer_token", "updated_at"])
    .where("order_id", "=", orderId)
    .executeTakeFirstOrThrow();
}

async function openShift(date: string) {
  await db.transaction().execute(async (trx) => {
    await lockSchedule(trx);
    await trx.updateTable("installation_shifts")
      .set({ available: true })
      .where("crew_id", "=", crewId)
      .where("session", "=", "am")
      .where("date", "=", sql<Date>`${date}::date`)
      .executeTakeFirstOrThrow();
  });
}

describe.skipIf(!enabled)("customer installation races against real Postgres", () => {
  beforeAll(async () => {
    const { rows: [target] } = await sql<{ name: string; port: number }>`
      select current_database() as name, inet_server_port() as port
    `.execute(db);
    expect(target).toEqual({ name: DATABASE_NAME, port: 55439 });

    await db.transaction().execute(async (trx) => {
      await lockSchedule(trx);
      const orders = await trx.selectFrom("orders")
        .innerJoin("customers", "customers.id", "orders.customer_id")
        .select(["orders.id", "orders.order_reference", "orders.stage", "orders.current_status", "customers.mobile"])
        .where("orders.id", "in", FIXTURE_ORDERS)
        .orderBy("orders.order_reference")
        .execute();
      expect(orders.map((row) => row.order_reference)).toEqual(FIXTURE_REFERENCES);
      for (const [index, order] of orders.entries()) {
        expect(order.stage).toBe("order");
        expect(order.current_status).toBe("shipping_sg");
        expect(order.mobile?.replace(/\D/g, "").slice(-4)).toBe(String(2101 + index));
      }
      expect(await trx.selectFrom("fulfilment_arrangements").select("id").where("order_id", "in", FIXTURE_ORDERS).execute()).toEqual([]);
      expect(await trx.selectFrom("installation_tasks").select("id").where("order_id", "in", FIXTURE_ORDERS).execute()).toEqual([]);
      expect(await trx.selectFrom("installation_links").select("id").where("kind", "=", "customer").where("revoked_at", "is", null).execute()).toEqual([]);
      originalNotice = await readNotice(trx);
      const rules = await readRules(trx);
      expect(rules.minimumDates).toBeGreaterThanOrEqual(2);
      expect(originalNotice.customer_notice_days).toBeLessThan(350);
      expect(rules.windowDays).toBeGreaterThanOrEqual(7);
      const start = addDays(todayInSingapore(), originalNotice.customer_notice_days + 1);
      availableDates = Array.from({ length: 14 }, (_, index) => addDays(start, index)).filter((date) => {
        const weekday = new Date(date + "T00:00:00Z").getUTCDay();
        return weekday >= 1 && weekday <= 5;
      });

      await trx.insertInto("installation_crews").values({ id: crewId, name: "Booking race fixture crew" }).execute();
      await trx.insertInto("installation_shifts").values(availableDates.flatMap((date, index) =>
        (["am", "pm"] as const).map((session) => ({
          crew_id: crewId,
          date: sql<Date>`${date}::date`,
          session,
          available: index === 0 && session === "am",
        })),
      )).execute();
      const created = await trx.insertInto("installation_links").values(FIXTURE_ORDERS.map((orderId) => ({
        kind: "customer",
        crew_id: crewId,
        order_id: orderId,
        created_by: ACTOR,
        expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000),
      }))).returning(["order_id", "token"]).execute();
      links = created.map((link) => {
        if (!link.order_id) throw new Error("Fixture link is missing its order");
        return { orderId: link.order_id, token: link.token };
      });
    });
    installedRaceCrew = true;
  }, 15_000);

  afterAll(async () => {
    try {
      if (installedRaceCrew) {
        await db.transaction().execute(async (trx) => {
          await lockSchedule(trx);
          if (noticeChanged && originalNotice) {
            await trx.updateTable("installation_booking_settings")
              .set(originalNotice)
              .where("singleton", "=", true)
              .where("version", "=", originalNotice.version + 1)
              .execute();
          }
          const orders = await trx.selectFrom("fulfilment_arrangements").select("id")
            .where("installation_crew_id", "=", crewId)
            .where("order_id", "in", FIXTURE_ORDERS)
            .execute();
          const arrangementIds = orders.map((row) => row.id);
          if (arrangementIds.length > 0) {
            await trx.deleteFrom("fulfilment_arrangement_events").where("arrangement_id", "in", arrangementIds).execute();
            await trx.deleteFrom("fulfilment_arrangements").where("id", "in", arrangementIds).execute();
          }
          await trx.deleteFrom("installation_tasks").where("order_id", "in", FIXTURE_ORDERS).execute();
          await trx.deleteFrom("installation_links").where("crew_id", "=", crewId).execute();
          await trx.deleteFrom("installation_shifts").where("crew_id", "=", crewId).execute();
          await trx.deleteFrom("installation_crews").where("id", "=", crewId).execute();
        });
      }
    } finally {
      await db.destroy();
    }
  }, 15_000);

  it("serializes competing bookings, retains a losing reschedule and follows the latest notice", async () => {
    const [first, alternate, later] = availableDates;
    const currentOffers = await Promise.all(links.map((link) => getOffer(db, link.orderId, crewId)));
    expect(currentOffers.map((offer) => offer.slots)).toEqual([
      [{ date: first, session: "am" }],
      [{ date: first, session: "am" }],
    ]);

    const results = await Promise.all(links.map((link) => bookCustomer({
      token: link.token, date: first, session: "am", version: null,
    })));
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual([
      { ok: false, error: expect.stringContaining("no longer available") },
    ]);
    const winner = links[results.findIndex((result) => result.ok)];
    const loser = links.find((link) => link !== winner)!;
    const booked = await db.selectFrom("fulfilment_arrangements").select(["order_id", "scheduled_at"])
      .where("order_id", "in", FIXTURE_ORDERS)
      .where("cancelled_at", "is", null)
      .execute();
    expect(booked).toEqual([{ order_id: winner.orderId, scheduled_at: new Date(first + "T11:00:00+08:00") }]);
    expect(mocks.calendarSync).toHaveBeenCalledOnce();

    // With zero dates the losing link persists a shortage. A preference
    // request remains open when capacity returns, along with that shortage.
    const zero = await getCustomerView(loser.token);
    expect(zero).toMatchObject({ offer: { slots: [] }, pending: expect.arrayContaining(["shortage"]) });
    await expect(requestCustomer({
      token: loser.token, kind: "preferences", dates: [], note: "Fixture asks for a call",
    })).resolves.toMatchObject({ ok: true });

    await openShift(alternate);
    await expect(getCustomerView(loser.token)).resolves.toMatchObject({
      offer: { slots: [{ date: alternate, session: "am" }] },
      pending: expect.arrayContaining(["shortage", "preferences"]),
    });
    await expect(bookCustomer({
      token: loser.token, date: alternate, session: "am", version: null,
    })).resolves.toMatchObject({ ok: true });
    const previous = await arrangement(loser.orderId);
    const version = previous.updated_at.toISOString();

    await expect(bookCustomer({
      token: loser.token, date: first, session: "am", version,
    })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("no longer available") });
    await expect(arrangement(loser.orderId)).resolves.toEqual(previous);

    await openShift(later);
    expect((await getOffer(db, loser.orderId, crewId)).slots).toContainEqual({ date: later, session: "am" });
    await expect(bookCustomer({
      token: loser.token, date: later, session: "am", version: "stale-arrangement-version",
    })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("times have changed") });
    await expect(arrangement(loser.orderId)).resolves.toEqual(previous);

    if (!originalNotice) throw new Error("Fixture notice settings were not loaded");
    const saved = await saveInstallationBookingSettings({
      customerNoticeDays: 365, expectedVersion: originalNotice.version,
    });
    noticeChanged = saved.ok;
    expect(saved).toMatchObject({ ok: true, customerNoticeDays: 365 });
    await expect(bookCustomer({
      token: loser.token, date: later, session: "am", version,
    })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("too close") });
    await expect(arrangement(loser.orderId)).resolves.toEqual(previous);

    expect(mocks.calendarSync).toHaveBeenCalledTimes(2);
    const events = await db.selectFrom("fulfilment_arrangement_events").select("event_type")
      .where("arrangement_id", "=", previous.id)
      .execute();
    expect(events).toEqual([{ event_type: "booked" }]);
  }, 30_000);
});
