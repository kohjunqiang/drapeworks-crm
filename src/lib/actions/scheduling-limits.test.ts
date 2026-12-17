import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  revalidatePath: vi.fn(),
  transaction: vi.fn(),
  lockSchedule: vi.fn(),
  ready: vi.fn(),
  refreshShortages: vi.fn(),
  sqlExecute: vi.fn(),
  sqlStatements: [] as string[],
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: mocks.requireRole }));
vi.mock("@/lib/db/kysely", () => ({ db: { transaction: mocks.transaction } }));
vi.mock("@/lib/errors", () => ({
  userMessage: (_error: unknown, fallback: string) => fallback,
}));
vi.mock("@/lib/scheduling/capacity", () => ({
  lockSchedule: mocks.lockSchedule,
  ready: mocks.ready,
}));
vi.mock("@/lib/scheduling/tasks", () => ({ refreshShortages: mocks.refreshShortages }));
vi.mock("kysely", async (importOriginal) => {
  const actual = await importOriginal<typeof import("kysely")>();
  return {
    ...actual,
    sql: (strings: TemplateStringsArray, ...values: unknown[]) => {
      mocks.sqlStatements.push(strings.reduce((text, part, index) => text + part + (index < values.length ? "?" : ""), ""));
      return { execute: mocks.sqlExecute };
    },
  };
});

import { saveSchedulingLimits } from "./scheduling-limits";

const input = {
  shippingDays: "7",
  windowDays: "14",
  afternoonMaxMinutes: "120",
  bufferMinutes: "60",
  minimumDates: "2",
  blindMinutes: "30",
  singleMinutes: "45",
  doubleMinutes: "45",
  meshMinutes: "60",
  trackOnlyMinutes: "45",
  expectedVersion: 7,
};

const currentRow = {
  shipping_days: 7,
  window_days: 14,
  afternoon_max_minutes: 120,
  buffer_minutes: 60,
  minimum_dates: 2,
  blind_minutes: 30,
  single_minutes: 45,
  double_minutes: 45,
  mesh_minutes: 60,
  track_only_minutes: 45,
  version: 7,
};

const updatedRow = { ...currentRow, double_minutes: 30, version: 8 };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sqlStatements.length = 0;
  mocks.requireRole.mockResolvedValue({ user: { id: "admin-1" }, profile: { role: "admin" } });
  mocks.ready.mockResolvedValue(true);
  mocks.lockSchedule.mockResolvedValue(undefined);
  mocks.refreshShortages.mockResolvedValue(undefined);
  mocks.transaction.mockImplementation(() => ({
    execute: async (action: (trx: unknown) => Promise<unknown>) => action({}),
  }));
});

describe("saveSchedulingLimits", () => {
  it("saves valid limits inside the shared scheduling lock and refreshes shortages", async () => {
    mocks.sqlExecute
      .mockResolvedValueOnce({ rows: [currentRow] })
      .mockResolvedValueOnce({ rows: [updatedRow] });

    const result = await saveSchedulingLimits({ ...input, doubleMinutes: "30" });

    expect(result).toEqual({
      ok: true,
      data: {
        shippingDays: 7,
        windowDays: 14,
        afternoonMaxMinutes: 120,
        bufferMinutes: 60,
        minimumDates: 2,
        blindMinutes: 30,
        singleMinutes: 45,
        doubleMinutes: 30,
        meshMinutes: 60,
        trackOnlyMinutes: 45,
        version: 8,
      },
    });
    expect(mocks.lockSchedule).toHaveBeenCalledOnce();
    expect(mocks.ready).toHaveBeenCalledOnce();
    expect(mocks.refreshShortages).toHaveBeenCalledOnce();
    expect(mocks.lockSchedule.mock.invocationCallOrder[0]).toBeLessThan(mocks.ready.mock.invocationCallOrder[0]);
    expect(mocks.sqlStatements).toHaveLength(2);
    expect(mocks.sqlStatements[0]).toContain("for update");
    expect(mocks.sqlStatements[1]).toContain("update installation_booking_settings");
    expect(mocks.sqlStatements[1]).toContain("double_minutes = ?");
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/admin/installations/settings");
  });

  it("denies a non-admin before validation or database access", async () => {
    mocks.requireRole.mockRejectedValueOnce(new Error("Forbidden"));
    const result = await saveSchedulingLimits(input);
    expect(result).toMatchObject({ ok: false, code: "forbidden" });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each([
    [{ shippingDays: -1 }, "shipping days"],
    [{ shippingDays: 91 }, "shipping days"],
    [{ windowDays: 1 }, "booking window"],
    [{ windowDays: 61 }, "booking window"],
    [{ afternoonMaxMinutes: 0 }, "afternoon limit"],
    [{ afternoonMaxMinutes: 481 }, "afternoon limit"],
    [{ bufferMinutes: -1 }, "buffer"],
    [{ bufferMinutes: 241 }, "buffer"],
    [{ minimumDates: 1 }, "minimum dates"],
    [{ minimumDates: 15 }, "minimum dates"],
    [{ minimumDates: 15, windowDays: 14 }, "minimum dates"],
    [{ shippingDays: 2.5 }, "shipping days"],
    [{ shippingDays: "2.5" }, "shipping days"],
    [{ blindMinutes: "" }, "blind rate"],
    [{ singleMinutes: 0 }, "single-curtain rate"],
    [{ doubleMinutes: "40" }, "double-curtain rate"],
    [{ meshMinutes: "15.0" }, "mesh panel rate"],
    [{ trackOnlyMinutes: 495 }, "track-only rate"],
  ])("rejects invalid input %j before opening a transaction", async (change, label) => {
    const result = await saveSchedulingLimits({ ...input, ...change });
    expect(result).toMatchObject({ ok: false, code: "validation" });
    expect(result.ok === false && result.error.toLowerCase()).toContain(label);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects minimumDates above windowDays even when both are in range", async () => {
    const result = await saveSchedulingLimits({ ...input, windowDays: "5", minimumDates: "6" });
    expect(result).toEqual({
      ok: false,
      code: "validation",
      error: "Minimum dates cannot exceed the booking window.",
    });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects a minimum that cannot be satisfied by weekdays in the calendar window", async () => {
    const result = await saveSchedulingLimits({ ...input, windowDays: "14", minimumDates: "11" });
    expect(result).toEqual({
      ok: false,
      code: "validation",
      error: "Minimum dates cannot exceed the weekdays in the booking window.",
    });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("fails gracefully when the scheduling schema is not ready", async () => {
    mocks.ready.mockResolvedValueOnce(false);
    const result = await saveSchedulingLimits(input);
    expect(result).toMatchObject({ ok: false, code: "unavailable" });
    expect(mocks.lockSchedule).toHaveBeenCalledOnce();
    expect(mocks.sqlExecute).not.toHaveBeenCalled();
    expect(mocks.refreshShortages).not.toHaveBeenCalled();
  });

  it("reports an optimistic concurrency conflict with current limits and preserves the write", async () => {
    mocks.sqlExecute.mockResolvedValueOnce({ rows: [{ ...currentRow, version: 9, double_minutes: 60 }] });
    const result = await saveSchedulingLimits({ ...input, doubleMinutes: "30" });
    expect(result).toMatchObject({
      ok: false,
      code: "conflict",
      current: { version: 9, shippingDays: 7, doubleMinutes: 60 },
    });
    expect(mocks.sqlExecute).toHaveBeenCalledOnce();
    expect(mocks.refreshShortages).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("returns a save failure instead of throwing raw database internals", async () => {
    mocks.sqlExecute.mockRejectedValueOnce(new Error("column shipping_days does not exist"));
    const result = await saveSchedulingLimits(input);
    expect(result).toEqual({
      ok: false,
      code: "error",
      error: "Could not save installation scheduling limits.",
    });
    expect(mocks.refreshShortages).not.toHaveBeenCalled();
  });
});
