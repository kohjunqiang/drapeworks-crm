import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from "kysely";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DB } from "@/lib/db/schema";

import { fulfilmentCalendarEventId } from "./fulfilment-event-id";
import { syncFulfilmentArrangement } from "./fulfilment-sync";

const mocks = vi.hoisted(() => ({
  db: undefined as Kysely<DB> | undefined,
  calendarConfigured: vi.fn(),
  createEvent: vi.fn(),
  patchEvent: vi.fn(),
  deleteEvent: vi.fn(),
  loadInstallationSummary: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/kysely", () => ({ get db() { return mocks.db; } }));
vi.mock("@/lib/fulfilment/load-installation-summary", () => ({
  loadInstallationSummary: mocks.loadInstallationSummary,
}));
vi.mock("./google", () => ({
  CalendarApiError: class extends Error {},
  isCalendarConfigured: mocks.calendarConfigured,
  createEvent: mocks.createEvent,
  patchEvent: mocks.patchEvent,
  deleteEvent: mocks.deleteEvent,
}));

const ARRANGEMENT_ID = "a0b1c2d3-e4f5-4678-9abc-def012345678";
const INITIAL_VERSION = "2026-12-16 03:00:00.123456+00";
const UPDATED_VERSION = "2026-12-16 03:00:00.123789+00";
const INITIAL_DATE = new Date("2026-12-20T03:00:00Z");
const UPDATED_DATE = new Date("2026-12-21T06:00:00Z");

function setup({
  cancelledAt = null,
  eventId = "legacy-event",
}: {
  cancelledAt?: Date | null;
  eventId?: string | null;
} = {}) {
  const arrangement = {
    id: ARRANGEMENT_ID,
    order_id: "order-id",
    scheduled_at: INITIAL_DATE,
    duration_mins: 60,
    address: "Fixture site",
    google_event_id: eventId,
    cancelled_at: cancelledAt,
    updated_at_text: INITIAL_VERSION,
  };
  const reads: CompiledQuery[] = [];
  const writes: { query: CompiledQuery; matched: boolean }[] = [];
  const driver = new DummyDriver();
  driver.acquireConnection = async () => ({
    executeQuery: async <Row>(query: CompiledQuery) => {
      if (query.sql.startsWith("select ")) {
        reads.push(query);
        return { rows: [{ ...arrangement } as Row] };
      }
      if (!query.sql.startsWith('update "fulfilment_arrangements"')) {
        throw new Error(`Unexpected test query: ${query.sql}`);
      }
      const matched = query.parameters.at(-1) === arrangement.updated_at_text;
      writes.push({ query, matched });
      return { rows: matched ? [{ id: ARRANGEMENT_ID } as Row] : [] };
    },
    async *streamQuery() {},
  });
  mocks.db = new Kysely<DB>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
  return { arrangement, reads, writes };
}

function expectExactVersion(query: CompiledQuery, version: string) {
  expect(query.sql).toMatch(/updated_at = \$\d+::timestamptz/);
  expect(query.parameters.at(-1)).toBe(version);
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.calendarConfigured.mockReturnValue(true);
  mocks.createEvent.mockResolvedValue("created-event");
  mocks.loadInstallationSummary.mockResolvedValue({
    primaryReference: "QA-BOOKING",
    customerName: "Fixture Customer",
    text: "Fixture details",
  });
});

describe("installation Calendar sync optimistic version", () => {
  it("creates and records the Calendar event against the exact PostgreSQL timestamp", async () => {
    const { reads, writes } = setup({ eventId: null });

    await expect(syncFulfilmentArrangement(ARRANGEMENT_ID)).resolves.toEqual({ ok: true });

    expect(reads[0].sql).toContain('updated_at::text as "updated_at_text"');
    expect(mocks.createEvent).toHaveBeenCalledOnce();
    expect(writes).toHaveLength(1);
    expect(writes[0].matched).toBe(true);
    expect(writes[0].query.parameters).toContain("synced");
    expectExactVersion(writes[0].query, INITIAL_VERSION);
  });

  it("retries a booking changed within the same millisecond using the newest details", async () => {
    const { arrangement, reads, writes } = setup();
    mocks.patchEvent.mockImplementationOnce(async () => {
      arrangement.updated_at_text = UPDATED_VERSION;
      arrangement.scheduled_at = UPDATED_DATE;
    });

    await expect(syncFulfilmentArrangement(ARRANGEMENT_ID)).resolves.toEqual({ ok: true });

    expect(reads).toHaveLength(2);
    expect(writes.map(({ matched }) => matched)).toEqual([false, true]);
    expectExactVersion(writes[0].query, INITIAL_VERSION);
    expectExactVersion(writes[1].query, UPDATED_VERSION);
    expect(mocks.patchEvent.mock.calls.map(([eventId, event]) => [eventId, event.start.dateTime])).toEqual([
      ["legacy-event", INITIAL_DATE.toISOString()],
      ["legacy-event", UPDATED_DATE.toISOString()],
    ]);
  });

  it("records cancellation against the exact timestamp after removing both event ids", async () => {
    const { writes } = setup({ cancelledAt: INITIAL_DATE });

    await expect(syncFulfilmentArrangement(ARRANGEMENT_ID)).resolves.toEqual({ ok: true });

    expect(mocks.deleteEvent.mock.calls).toEqual([["legacy-event"], [fulfilmentCalendarEventId(ARRANGEMENT_ID)]]);
    expect(writes).toHaveLength(1);
    expect(writes[0].matched).toBe(true);
    expect(writes[0].query.parameters).toContain("synced");
    expectExactVersion(writes[0].query, INITIAL_VERSION);
  });

  it.each([false, true])("guards a failed Calendar update with its observed version (changed=%s)", async (changed) => {
    const { arrangement, writes } = setup();
    mocks.patchEvent.mockImplementationOnce(async () => {
      if (changed) arrangement.updated_at_text = UPDATED_VERSION;
      throw new Error("Calendar request failed");
    });

    await expect(syncFulfilmentArrangement(ARRANGEMENT_ID)).resolves.toEqual({
      ok: false,
      error: "Calendar request failed",
    });

    expect(writes).toHaveLength(1);
    expect(writes[0].matched).toBe(!changed);
    expect(writes[0].query.parameters).toContain("failed");
    expectExactVersion(writes[0].query, INITIAL_VERSION);
  });
});
