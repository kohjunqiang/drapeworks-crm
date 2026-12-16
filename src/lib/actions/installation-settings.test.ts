import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  revalidatePath: vi.fn(),
  transaction: vi.fn(),
  lockSchedule: vi.fn(),
  ready: vi.fn(),
  refreshShortages: vi.fn(),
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
  return { ...actual, sql: () => ({}) };
});

import { saveInstallationBookingSettings } from "./installation-settings";

function updateChain(row: { customer_notice_days: number; version: number } | undefined) {
  const captured: { set?: Record<string, unknown>; whereCount: number } = { whereCount: 0 };
  const chain: Record<string, unknown> = {
    set: (values: Record<string, unknown>) => {
      captured.set = values;
      return chain;
    },
    where: () => {
      captured.whereCount += 1;
      return chain;
    },
    returning: () => chain,
    executeTakeFirst: async () => row,
  };
  return { chain, captured };
}

function selectChain(row: { customer_notice_days: number; version: number } | undefined) {
  const chain: Record<string, unknown> = {
    select: () => chain,
    where: () => chain,
    executeTakeFirst: async () => row,
  };
  return chain;
}

function useTransaction(options: {
  updated?: { customer_notice_days: number; version: number };
  current?: { customer_notice_days: number; version: number };
}) {
  const update = updateChain(options.updated);
  const trx = {
    updateTable: vi.fn(() => update.chain),
    selectFrom: vi.fn(() => selectChain(options.current)),
  };
  mocks.transaction.mockImplementation(() => ({
    execute: async (action: (transaction: unknown) => Promise<unknown>) => action(trx),
  }));
  return { trx, captured: update.captured };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireRole.mockResolvedValue({ user: { id: "admin-1" }, profile: { role: "admin" } });
  mocks.ready.mockResolvedValue(true);
  mocks.lockSchedule.mockResolvedValue(undefined);
  mocks.refreshShortages.mockResolvedValue(undefined);
  mocks.transaction.mockImplementation(() => ({
    execute: async (action: (transaction: unknown) => Promise<unknown>) => action({}),
  }));
});

describe("saveInstallationBookingSettings", () => {
  it("saves a valid admin update atomically inside the scheduling lock", async () => {
    const { trx, captured } = useTransaction({ updated: { customer_notice_days: 4, version: 8 } });

    const result = await saveInstallationBookingSettings({
      customerNoticeDays: "4",
      expectedVersion: 7,
    });

    expect(result).toEqual({ ok: true, customerNoticeDays: 4, version: 8 });
    expect(mocks.lockSchedule).toHaveBeenCalledOnce();
    expect(mocks.ready).toHaveBeenCalledOnce();
    expect(mocks.lockSchedule.mock.invocationCallOrder[0]).toBeLessThan(mocks.ready.mock.invocationCallOrder[0]);
    expect(trx.updateTable).toHaveBeenCalledWith("installation_booking_settings");
    expect(captured.set).toMatchObject({
      customer_notice_days: 4,
      updated_by: "admin-1",
    });
    expect(captured.set).toHaveProperty("version");
    expect(captured.whereCount).toBe(2);
    expect(mocks.refreshShortages).toHaveBeenCalledOnce();
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/admin/installations/settings");
  });

  it("denies a non-admin before validating or touching the database", async () => {
    mocks.requireRole.mockRejectedValueOnce(new Error("Forbidden"));
    const result = await saveInstallationBookingSettings({
      customerNoticeDays: "2",
      expectedVersion: 0,
    });
    expect(result).toMatchObject({ ok: false, code: "forbidden" });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each(["", " ", "2.5", 2.5, -1, 366])(
    "rejects invalid notice input %j without a database write",
    async (customerNoticeDays) => {
      const result = await saveInstallationBookingSettings({
        customerNoticeDays,
        expectedVersion: 0,
      });
      expect(result).toEqual({
        ok: false,
        code: "validation",
        error: "Enter a whole number of calendar days from 0 to 365.",
      });
      expect(mocks.transaction).not.toHaveBeenCalled();
    },
  );

  it("fails gracefully when the full scheduling schema is not ready", async () => {
    mocks.ready.mockResolvedValueOnce(false);
    const result = await saveInstallationBookingSettings({
      customerNoticeDays: 2,
      expectedVersion: 0,
    });
    expect(result).toMatchObject({ ok: false, code: "unavailable" });
    expect(mocks.lockSchedule).toHaveBeenCalledOnce();
    expect(mocks.refreshShortages).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("reports a version conflict with the current saved value and does not refresh or revalidate", async () => {
    useTransaction({ current: { customer_notice_days: 5, version: 9 } });

    const result = await saveInstallationBookingSettings({
      customerNoticeDays: "4",
      expectedVersion: 7,
    });

    expect(result).toMatchObject({
      ok: false,
      code: "conflict",
      currentCustomerNoticeDays: 5,
      currentVersion: 9,
    });
    expect(mocks.refreshShortages).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("fails closed when the settings row is unavailable", async () => {
    useTransaction({});

    const result = await saveInstallationBookingSettings({
      customerNoticeDays: 2,
      expectedVersion: 0,
    });

    expect(result).toMatchObject({ ok: false, code: "unavailable" });
    expect(mocks.refreshShortages).not.toHaveBeenCalled();
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("returns a save failure instead of throwing raw database internals", async () => {
    mocks.transaction.mockImplementation(() => ({
      execute: async () => {
        throw new Error("relation installation_booking_settings does not exist");
      },
    }));

    const result = await saveInstallationBookingSettings({
      customerNoticeDays: 2,
      expectedVersion: 0,
    });

    expect(result).toEqual({
      ok: false,
      code: "error",
      error: "Could not save installation booking settings.",
    });
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });
});
