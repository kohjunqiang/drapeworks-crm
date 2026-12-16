import { beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  requireSession: vi.fn(),
  revalidatePath: vi.fn(),
  insertInto: vi.fn(),
  transaction: vi.fn(),
  loadReminders: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/require-role", () => ({
  requireRole: mocks.requireRole,
  requireSession: mocks.requireSession,
}));
vi.mock("@/lib/db/kysely", () => ({
  db: { insertInto: mocks.insertInto, transaction: mocks.transaction },
}));
vi.mock("@/lib/reminders/load", () => ({
  loadReminders: mocks.loadReminders,
}));

import {
  saveReminderRuleConfigs,
  setReminderRead,
} from "./reminders";

const consultantId = "00000000-0000-4000-8000-0000000000a1";
const adminId = "00000000-0000-4000-8000-0000000000c3";

const session = (id: string, role: string) => ({
  user: { id, email: `${role}@remqa.test` },
  profile: { id, role, full_name: role, is_active: true },
});

const validRead = {
  key: "sent_to_vendor|order-1|evt-1|2026-11-30",
  read: true,
};

const validRules = {
  rules: [
    {
      key: "sent_to_vendor",
      enabled: true,
      delayDays: 2,
      repeatDays: 3,
    },
    {
      key: "lead_next_action",
      enabled: true,
      delayDays: 0,
      repeatDays: null,
    },
  ],
};

function expectNoLegacyWritePath() {
  expect(mocks.loadReminders).not.toHaveBeenCalled();
  expect(mocks.insertInto).not.toHaveBeenCalled();
  expect(mocks.transaction).not.toHaveBeenCalled();
  expect(mocks.revalidatePath).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireSession.mockResolvedValue(session(consultantId, "consultant"));
  mocks.requireRole.mockResolvedValue(session(adminId, "admin"));
});

describe("setReminderRead", () => {
  it("requires an authenticated session before failing closed", async () => {
    mocks.requireSession.mockRejectedValue(new Error("not signed in"));

    await expect(setReminderRead(validRead)).rejects.toThrow("not signed in");
    expect(mocks.requireSession).toHaveBeenCalledTimes(1);
    expectNoLegacyWritePath();
  });

  it("fails closed for an authenticated stale client without writing", async () => {
    await expect(setReminderRead(validRead)).rejects.toThrow(
      "previous reminder list has been retired",
    );
    expect(mocks.requireSession).toHaveBeenCalledTimes(1);
    expectNoLegacyWritePath();
  });

  it("still validates the legacy input shape before the retirement failure", async () => {
    await expect(setReminderRead({ key: "", read: true })).rejects.toThrow(
      ZodError,
    );
    expectNoLegacyWritePath();
  });
});

describe("saveReminderRuleConfigs", () => {
  it("requires admin before validation or any write path", async () => {
    mocks.requireRole.mockRejectedValue(new Error("forbidden"));

    await expect(
      saveReminderRuleConfigs({ rules: [{ key: "bogus" }] }),
    ).rejects.toThrow("forbidden");
    expect(mocks.requireRole).toHaveBeenCalledWith(["admin"]);
    expectNoLegacyWritePath();
  });

  it("fails closed for an admin stale client without writing rules", async () => {
    await expect(saveReminderRuleConfigs(validRules)).rejects.toThrow(
      "previous reminder settings have been retired",
    );
    expect(mocks.requireRole).toHaveBeenCalledWith(["admin"]);
    expectNoLegacyWritePath();
  });

  it("still validates keys and timing before the retirement failure", async () => {
    await expect(
      saveReminderRuleConfigs({
        rules: [
          { key: "bogus", enabled: true, delayDays: 0, repeatDays: null },
        ],
      }),
    ).rejects.toThrow(ZodError);
    await expect(
      saveReminderRuleConfigs({
        rules: [
          {
            key: "po_ready",
            enabled: true,
            delayDays: -1,
            repeatDays: null,
          },
        ],
      }),
    ).rejects.toThrow(ZodError);
    await expect(
      saveReminderRuleConfigs({
        rules: [
          { key: "po_ready", enabled: true, delayDays: 0, repeatDays: 0 },
        ],
      }),
    ).rejects.toThrow(ZodError);
    expectNoLegacyWritePath();
  });
});
