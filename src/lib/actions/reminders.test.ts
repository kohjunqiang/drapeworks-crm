import { beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(),
  requireSession: vi.fn(),
  revalidatePath: vi.fn(),
  insertInto: vi.fn(),
  transaction: vi.fn(),
  loadReminders: vi.fn(),
  inserts: [] as Record<string, unknown>[],
  updates: [] as { set: Record<string, unknown>; wheres: unknown[][] }[],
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
import {
  reminderKeyOf,
  type LoadedReminder,
} from "@/lib/reminders/engine";

const consultantId = "00000000-0000-4000-8000-0000000000a1";
const opsId = "00000000-0000-4000-8000-0000000000b2";
const adminId = "00000000-0000-4000-8000-0000000000c3";

const session = (id: string, role: string) => ({
  user: { id, email: `${role}@remqa.test` },
  profile: { id, role, full_name: role, is_active: true },
});

const occurrence = (over: Partial<LoadedReminder> = {}): LoadedReminder => {
  const merged: LoadedReminder = {
    key: "",
    ruleKey: "sent_to_vendor",
    ruleLabel: "Check production status",
    fn: "postsales",
    entityKind: "order",
    entityId: "order-1",
    action: "Check production status",
    customerName: "Customer",
    reference: "DW-100",
    href: "/orders/order-1",
    anchorKey: "evt-1",
    anchorDate: "2026-11-28",
    initialDue: "2026-11-30",
    occurrenceDue: "2026-11-30",
    isDue: true,
    group: "today",
    read: false,
    ...over,
  };
  // The key is derived from the final fields so a fixture overriding
  // rule/entity/anchor/occurrenceDue produces the matching occurrence key —
  // an older occurrenceDue yields a genuinely stale key, not the current one.
  merged.key =
    over.key ??
    reminderKeyOf({
      ruleKey: merged.ruleKey,
      entityId: merged.entityId,
      anchorKey: merged.anchorKey,
      occurrenceDue: merged.occurrenceDue,
    });
  return merged;
};

const payload = (occurrences: LoadedReminder[]) => ({
  today: "2026-11-30",
  generatedAt: "2026-11-30T02:00:00.000Z",
  rules: [],
  occurrences,
  unreadDueCount: occurrences.filter((o) => o.isDue && !o.read).length,
  canSeePreSales: true,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.inserts = [];
  mocks.updates = [];
  mocks.requireSession.mockResolvedValue(session(consultantId, "consultant"));
  mocks.requireRole.mockResolvedValue(session(adminId, "admin"));
  mocks.loadReminders.mockResolvedValue(payload([occurrence()]));
  mocks.insertInto.mockImplementation(() => ({
    values: (values: Record<string, unknown>) => {
      mocks.inserts.push(values);
      return {
        onConflict: () => ({ execute: vi.fn().mockResolvedValue([]) }),
      };
    },
  }));
  mocks.transaction.mockReturnValue({
    execute: (callback: (trx: unknown) => Promise<unknown>) =>
      callback({
        updateTable: () => {
          const record = {
            set: {} as Record<string, unknown>,
            wheres: [] as unknown[][],
          };
          mocks.updates.push(record);
          const chain = {
            set: (set: Record<string, unknown>) => {
              record.set = set;
              return chain;
            },
            where: (...args: unknown[]) => {
              record.wheres.push(args);
              return chain;
            },
            executeTakeFirst: async () => ({ numUpdatedRows: BigInt(1) }),
          };
          return chain;
        },
      }),
  });
});

describe("setReminderRead", () => {
  it("writes the receipt for the signed-in user, never a supplied user_id", async () => {
    await setReminderRead({
      key: occurrence().key,
      read: true,
      user_id: opsId,
    });
    expect(mocks.inserts).toHaveLength(1);
    expect(mocks.inserts[0]).toMatchObject({
      user_id: consultantId,
      rule_key: "sent_to_vendor",
      entity_id: "order-1",
      anchor_key: "evt-1",
      occurrence_due: "2026-11-30",
      is_read: true,
    });
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/reminders");
  });

  it("rejects a forged key that matches no derived occurrence", async () => {
    await expect(
      setReminderRead({ key: "sent_to_vendor|order-9|evt-9|2026-11-30", read: true }),
    ).rejects.toThrow("no longer current");
    expect(mocks.insertInto).not.toHaveBeenCalled();
  });

  it("rejects a stale key whose occurrence boundary has moved on", async () => {
    const stale = occurrence({ occurrenceDue: "2026-11-27" });
    await expect(
      setReminderRead({ key: stale.key, read: true }),
    ).rejects.toThrow("no longer current");
    expect(mocks.insertInto).not.toHaveBeenCalled();
  });

  it("rejects a not-yet-due occurrence so upcoming reminders cannot be marked", async () => {
    const future = occurrence({ isDue: false, group: "upcoming" });
    mocks.loadReminders.mockResolvedValue(payload([future]));
    await expect(
      setReminderRead({ key: future.key, read: true }),
    ).rejects.toThrow("no longer current");
    expect(mocks.insertInto).not.toHaveBeenCalled();
  });

  it("rejects a lead occurrence key for ops, who derive no lead rows", async () => {
    mocks.requireSession.mockResolvedValue(session(opsId, "ops"));
    mocks.loadReminders.mockResolvedValue(payload([occurrence()]));
    await expect(
      setReminderRead({
        key: "lead_next_action|lead-1|2026-11-30|2026-11-30",
        read: true,
      }),
    ).rejects.toThrow("no longer current");
    expect(mocks.insertInto).not.toHaveBeenCalled();
  });

  it("re-derives under the caller's role before matching the key", async () => {
    await setReminderRead({ key: occurrence().key, read: false });
    expect(mocks.loadReminders).toHaveBeenCalledWith({
      userId: consultantId,
      role: "consultant",
    });
    expect(mocks.inserts[0]).toMatchObject({
      is_read: false,
      read_at: null,
    });
  });
});

describe("saveReminderRuleConfigs", () => {
  const valid = {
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

  it("guards admin-only before opening a transaction", async () => {
    mocks.requireRole.mockRejectedValue(new Error("forbidden"));
    await expect(saveReminderRuleConfigs(valid)).rejects.toThrow("forbidden");
    expect(mocks.requireRole).toHaveBeenCalledWith(["admin"]);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("writes every submitted rule row attributed to the admin", async () => {
    await saveReminderRuleConfigs(valid);
    expect(mocks.updates).toHaveLength(2);
    expect(mocks.updates[0].set).toMatchObject({
      enabled: true,
      delay_days: 2,
      repeat_days: 3,
      updated_by: adminId,
    });
    expect(mocks.updates[0].wheres[0]).toEqual([
      "key",
      "=",
      "sent_to_vendor",
    ]);
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/admin/reminders");
    expect(mocks.revalidatePath).toHaveBeenCalledWith("/reminders");
  });

  it("rejects unknown rule keys and bad timing before opening a transaction", async () => {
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
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
