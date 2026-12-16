import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  revalidatePath: vi.fn(),
  updateTable: vi.fn(),
  selectFrom: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: mocks.requireRole }));
vi.mock("@/lib/db/kysely", () => ({
  db: { updateTable: mocks.updateTable, selectFrom: mocks.selectFrom },
}));
vi.mock("@/lib/errors", () => ({
  userMessage: (_error: unknown, fallback: string) => fallback,
}));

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

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireRole.mockResolvedValue({ user: { id: "admin-1" }, profile: { role: "admin" } });
});

describe("saveInstallationBookingSettings", () => {
  it("saves a valid admin update atomically against the expected singleton version", async () => {
    const { chain, captured } = updateChain({ customer_notice_days: 4, version: 8 });
    mocks.updateTable.mockReturnValue(chain);

    const result = await saveInstallationBookingSettings({
      customerNoticeDays: "4",
      expectedVersion: 7,
    });

    expect(result).toEqual({ ok: true, customerNoticeDays: 4, version: 8 });
    expect(mocks.updateTable).toHaveBeenCalledWith("installation_booking_settings");
    expect(captured.set).toMatchObject({
      customer_notice_days: 4,
      updated_by: "admin-1",
    });
    expect(captured.set).toHaveProperty("version");
    expect(captured.whereCount).toBe(2);
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/admin/installations/settings");
  });

  it("denies a non-admin before validating or touching the database", async () => {
    mocks.requireRole.mockRejectedValueOnce(new Error("Forbidden"));
    const result = await saveInstallationBookingSettings({
      customerNoticeDays: "2",
      expectedVersion: 0,
    });
    expect(result).toMatchObject({ ok: false, code: "forbidden" });
    expect(mocks.updateTable).not.toHaveBeenCalled();
    expect(mocks.selectFrom).not.toHaveBeenCalled();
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
      expect(mocks.updateTable).not.toHaveBeenCalled();
    },
  );

  it("reports a version conflict with the current saved value and does not revalidate", async () => {
    mocks.updateTable.mockReturnValue(updateChain(undefined).chain);
    mocks.selectFrom.mockReturnValue(selectChain({ customer_notice_days: 5, version: 9 }));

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
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("fails closed when the settings row is unavailable", async () => {
    mocks.updateTable.mockReturnValue(updateChain(undefined).chain);
    mocks.selectFrom.mockReturnValue(selectChain(undefined));

    const result = await saveInstallationBookingSettings({
      customerNoticeDays: 2,
      expectedVersion: 0,
    });

    expect(result).toMatchObject({ ok: false, code: "unavailable" });
    expect(mocks.revalidatePath).not.toHaveBeenCalled();
  });

  it("returns a save failure instead of throwing raw database internals", async () => {
    mocks.updateTable.mockImplementation(() => {
      throw new Error("relation installation_booking_settings does not exist");
    });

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
