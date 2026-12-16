import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from "kysely";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DB, FulfilmentStatus } from "@/lib/db/schema";

import { DEFAULT_CREW, getOffer, jobsFor, ready, workFor } from "./capacity";
import { defaults, fits } from "./rules";

vi.mock("server-only", () => ({}));

const orderId = "10000000-0000-4000-8000-000000000001";
const otherOrderId = "10000000-0000-4000-8000-000000000002";
const installerToken = "20000000-0000-4000-8000-000000000001";
const updatedAt = new Date("2026-06-10T01:02:03.456Z");
const blind = {
  orderId,
  no_installation: false,
  blind_type_id: "blind",
  track_only: false,
  track_kind: null,
  day_track_required: false,
  night_track_required: false,
  day_curtain_type_id: null,
  night_curtain_type_id: null,
};
const hangingOnly = {
  ...blind,
  blind_type_id: null,
  day_curtain_type_id: "curtain",
};
const shipment = {
  not_needed: false,
  overseas_freight_number: "FR-101",
  overseas_freight_assigned_at: new Date("2026-06-10T08:00:00Z"),
};
const appointment = {
  date: "2026-06-19",
  minuteOfDay: 11 * 60 + 30,
  scheduled_at: new Date("2026-06-19T03:30:00Z"),
  updatedAt,
};
const job = {
  address: "Saved installation address",
  date: "2026-06-19",
  displayId: "DW-1",
  durationMins: 90,
  installationCrewId: null,
  installerToken,
  minuteOfDay: 11 * 60 + 30,
  orderId,
  orderReference: "TESTREF",
};

type Fixture = {
  order?: { currentStatus: FulfilmentStatus; siteAddress: string | null; customerMobile: string | null } | null;
  windows?: (typeof blind | typeof hangingOnly)[];
  shipments?: Array<Omit<typeof shipment, "overseas_freight_assigned_at"> & {
    overseas_freight_assigned_at: Date | null;
  }>;
  appointment?: typeof appointment;
  shifts?: Array<{ date: string; session: "am" | "pm" }>;
  jobs?: (typeof job)[];
  catalogReady?: boolean;
  activeCrew?: boolean;
};

function capacityDb(fixture: Fixture = {}) {
  const order = fixture.order === undefined
    ? { currentStatus: "shipping_sg", siteAddress: "Order site", customerMobile: "+65 9123 4567" }
    : fixture.order;
  const read = vi.fn((query: CompiledQuery): unknown[] => {
    const sql = query.sql.trim();
    if (sql.startsWith("with required_tables")) return [{ ready: fixture.catalogReady ?? true }];
    if (sql.includes('from "orders"')) return order ? [{ ...order, id: orderId }] : [];
    if (sql.includes('join "windows"')) return fixture.windows ?? [blind];
    if (sql.includes('join "mesh_panels"')) return [];
    if (sql.includes('from "installation_booking_settings"')) {
      return [{
        shipping_days: 7,
        window_days: 14,
        afternoon_max_minutes: 120,
        buffer_minutes: 60,
        minimum_dates: 2,
        customer_notice_days: 2,
      }];
    }
    if (sql.includes('from "fulfilment_arrangements" as "fa"')) return fixture.jobs ?? [];
    if (sql.includes('from "fulfilment_arrangements"')) return fixture.appointment ? [fixture.appointment] : [];
    if (sql.includes('from "installation_crews"')) return fixture.activeCrew === false ? [] : [{ id: DEFAULT_CREW }];
    if (sql.includes('from "order_shipments"')) return fixture.shipments ?? [shipment];
    if (sql.includes('from "installation_shifts"')) return fixture.shifts ?? [];
    throw new Error(`Unexpected query: ${sql}`);
  });
  const driver = new DummyDriver();
  driver.acquireConnection = async () => ({
    executeQuery: async <Row>(query: CompiledQuery) => ({ rows: read(query) as Row[] }),
    async *streamQuery() {},
  });
  const db = new Kysely<DB>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return { db, read };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-06-10T01:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("scheduling schema readiness", () => {
  it("checks catalog and RLS before accessing any new table", async () => {
    const { db, read } = capacityDb({ catalogReady: false });
    await expect(ready(db)).resolves.toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0][0].sql).toContain("c.relrowsecurity");
  });

  it("requires the enabled default crew once the schema is present", async () => {
    const { db, read } = capacityDb({ activeCrew: false });
    await expect(ready(db)).resolves.toBe(false);
    expect(read.mock.calls[1][0].parameters).toEqual([DEFAULT_CREW, true]);
    await expect(ready(capacityDb().db)).resolves.toBe(true);
  });
});

describe("installation work and existing jobs", () => {
  it("estimates manual work without a contact or site address", async () => {
    const { db, read } = capacityDb({
      order: { currentStatus: "po_ready", siteAddress: null, customerMobile: null },
    });
    await expect(workFor(db, orderId)).resolves.toMatchObject({ minutes: 30, route: "crew" });
    expect(read.mock.calls[0][0].sql).not.toContain('"customers"');
    expect(read.mock.calls[0][0].parameters).toContain("order");
  });

  it.each([workFor, (db: Kysely<DB>, id: string) => getOffer(db, id, DEFAULT_CREW)])(
    "rejects when the order-stage lookup finds no row",
    async (load) => {
      const { db, read } = capacityDb({ order: null });
      await expect(load(db, orderId)).rejects.toThrow("Order not found");
      expect(read.mock.calls[0][0].parameters).toContain("order");
    },
  );

  it.each([[690, 90, true], [691, 91, false]])(
    "only adds morning overrun after 11:30 for a job starting at minute %i",
    async (minuteOfDay, minutes, pmFits) => {
      const { db, read } = capacityDb({
        jobs: [{ ...job, minuteOfDay }, { ...job, orderId: otherOrderId }],
        windows: [blind, { ...hangingOnly, orderId: otherOrderId }],
      });
      const jobs = await jobsFor(db, DEFAULT_CREW, job.date, job.date);
      expect(jobs).toMatchObject([{
        orderId, session: "am", minutes, durationMinutes: 90, installerToken,
        time: minuteOfDay === 690 ? "11:30" : "11:31",
      }]);
      expect(fits({ date: job.date, session: "pm" }, 120, jobs, defaults)).toBe(pmFits);
      const jobQuery = read.mock.calls[0][0];
      expect(jobQuery.sql).toContain('"fa"."cancelled_at" is null');
      expect(jobQuery.sql).toContain("Asia/Singapore");
      expect(jobQuery.parameters).toEqual([job.date, job.date, DEFAULT_CREW]);
    },
  );
});

describe("online capacity offers", () => {
  it.each([
    [" ", "+65 9123 4567", "missing_address"],
    ["Site address", "1234", "invalid_mobile"],
    ["Site address", null, "invalid_mobile"],
  ])("returns safely when the order lacks a usable address or mobile", async (siteAddress, customerMobile, reason) => {
    const { db, read } = capacityDb({ order: { currentStatus: "shipping_sg", siteAddress, customerMobile } });
    const offer = await getOffer(db, orderId, DEFAULT_CREW);
    expect(offer).toMatchObject({ reason, slots: [], start: null, end: null, minimumDates: 2 });
    expect(read.mock.calls.some(([query]) => query.sql.includes('from "installation_shifts"'))).toBe(false);
  });

  it.each([
    { label: "empty manifest", shipments: [] },
    { label: "only not-needed shipments", shipments: [{ ...shipment, not_needed: true }] },
    { label: "missing assignment date", shipments: [{ ...shipment, overseas_freight_assigned_at: null }] },
    { label: "one placeholder freight number", shipments: [shipment, { ...shipment, overseas_freight_number: "n/a" }] },
  ])("withholds every slot for $label", async ({ shipments }) => {
    const { db } = capacityDb({ shipments, shifts: [{ date: "2026-06-19", session: "am" }] });
    await expect(getOffer(db, orderId, DEFAULT_CREW)).resolves.toMatchObject({
      reason: "shipping_pending",
      slots: [],
      start: null,
    });
  });

  it("starts at the latest Singapore freight assignment plus shipping days and keeps one replacement date bookable", async () => {
    const { db, read } = capacityDb({
      appointment,
      shipments: [
        shipment,
        { ...shipment, overseas_freight_assigned_at: new Date("2026-06-11T16:30:00Z") },
        { ...shipment, not_needed: true, overseas_freight_assigned_at: new Date("2026-06-30T00:00:00Z") },
      ],
      shifts: [
        { date: "2026-06-18", session: "am" },
        { date: "2026-06-19", session: "am" },
        { date: "2026-06-19", session: "pm" },
        { date: "2026-06-20", session: "am" },
        { date: "2026-07-03", session: "am" },
      ],
    });
    await expect(getOffer(db, orderId, DEFAULT_CREW)).resolves.toEqual({
      work: { route: "crew", minutes: 30, summary: "1 blind" },
      booking: { date: "2026-06-19", session: "am", time: "11:30", version: updatedAt.toISOString() },
      start: "2026-06-19",
      end: "2026-07-02",
      slots: [{ date: "2026-06-19", session: "pm" }],
      locked: false,
      reason: null,
      minimumDates: 2,
    });
    const shiftQuery = read.mock.calls.find(([query]) => query.sql.includes('from "installation_shifts"'))?.[0];
    expect(shiftQuery?.parameters).toEqual([DEFAULT_CREW, true, "2026-06-19", "2026-07-02"]);
    const jobsQuery = read.mock.calls.find(([query]) => query.sql.includes('from "fulfilment_arrangements" as "fa"'))?.[0];
    expect(jobsQuery?.parameters).toEqual(["2026-06-19", "2026-07-02", DEFAULT_CREW, orderId]);
  });

  it("preserves the exact time of a legacy afternoon appointment", async () => {
    const { db } = capacityDb({
      appointment: { ...appointment, minuteOfDay: 15 * 60 + 20, scheduled_at: new Date("2026-06-19T07:20:00Z") },
    });
    const offer = await getOffer(db, orderId, DEFAULT_CREW);
    expect(offer.booking).toEqual({
      date: "2026-06-19", session: "pm", time: "15:20", version: updatedAt.toISOString(),
    });
  });

  it("keeps the standard time represented by its arrival window", async () => {
    const { db } = capacityDb({
      appointment: { ...appointment, minuteOfDay: 14 * 60, scheduled_at: new Date("2026-06-19T06:00:00Z") },
    });
    const offer = await getOffer(db, orderId, DEFAULT_CREW);
    expect(offer.booking).toEqual({
      date: "2026-06-19", session: "pm", version: updatedAt.toISOString(),
    });
  });

  it("respects the notice minimum and locks an existing booking inside the cutoff", async () => {
    const { db } = capacityDb({
      shipments: [{ ...shipment, overseas_freight_assigned_at: new Date("2026-06-01T01:00:00Z") }],
      appointment: { ...appointment, date: "2026-06-12", scheduled_at: new Date("2026-06-12T03:30:00Z") },
      shifts: [{ date: "2026-06-19", session: "am" }],
    });
    await expect(getOffer(db, orderId, DEFAULT_CREW)).resolves.toMatchObject({
      booking: { date: "2026-06-12", version: updatedAt.toISOString() },
      start: "2026-06-13",
      slots: [],
      locked: true,
      reason: "reschedule_locked",
    });
  });
});
