import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  requireRole: vi.fn(), revalidatePath: vi.fn(), transaction: vi.fn(),
  setCustomerContact: vi.fn(), queueZohoSalutationSync: vi.fn(), syncZohoSalutation: vi.fn(),
  syncAppointment: vi.fn(),
  original: undefined as Record<string, unknown> | undefined,
  // Every update, with its where clauses, in call order.
  updates: [] as { table: string; values: Record<string, unknown>; where: unknown[][] }[],
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: mocks.requireRole }));
vi.mock("@/lib/db/kysely", () => ({ db: { transaction: mocks.transaction } }));
vi.mock("@/lib/calendar/sync", () => ({ syncAppointment: mocks.syncAppointment }));
vi.mock("@/lib/customers/confirm-link", () => ({ executeConfirmedCustomerLink: vi.fn() }));
vi.mock("@/lib/customers/collision", () => ({
  describeCollision: vi.fn(async () => ({ ok: false, error: "This mobile belongs to another customer." })),
}));
vi.mock("@/lib/customers/identity", () => ({
  findCollision: vi.fn(async () => null),
  identityWriteError: (error: unknown) => error,
  lockIdentityKeys: vi.fn(async () => {}),
  setCustomerContact: mocks.setCustomerContact,
}));
vi.mock("@/lib/customers/merge", () => ({ executeMerge: vi.fn(), planMerge: vi.fn(), resetCustomerRepairContext: vi.fn() }));
vi.mock("@/lib/zoho/salutation-sync", () => ({
  queueZohoSalutationSync: mocks.queueZohoSalutationSync,
  syncZohoSalutation: mocks.syncZohoSalutation,
}));

import { updateCustomerContact } from "./customers";

const CUSTOMER = "00000000-0000-4000-8000-0000000000c1";
const ADMIN = "00000000-0000-4000-8000-0000000000a1";
const VERSION = new Date("2026-12-10T03:00:00.000Z");

const edit = (overrides: Record<string, unknown> = {}) => ({
  customer_id: CUSTOMER, expected_updated_at: VERSION.toISOString(),
  name: "Synthetic Customer", mobile: "81234567", ...overrides,
});
const contactResult = (wrote: { name: boolean; mobile: boolean }) => ({
  collision: null, customerId: CUSTOMER, changed: true, nameOrSalutationChanged: wrote.name, wrote,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.updates = [];
  mocks.original = {
    id: CUSTOMER, name: "Synthetic Customer", mobile: "81234567", mobile_key: "81234567",
    telegram_chat_id: null, email: null, salutation: null, merged_into_id: null, updated_at: VERSION,
  };
  mocks.requireRole.mockResolvedValue({ user: { id: ADMIN }, profile: { role: "admin" } });
  mocks.setCustomerContact.mockResolvedValue(contactResult({ name: false, mobile: false }));
  const select = (table: string) => {
    const chain = {
      select: () => chain,
      where: () => chain,
      execute: async () => [],
      executeTakeFirst: async () => (table === "customers" ? mocks.original : undefined),
      executeTakeFirstOrThrow: async () => {
        throw new Error(`unexpected required read from ${table}`);
      },
    };
    return chain;
  };
  const update = (table: string) => {
    const entry = { table, values: {} as Record<string, unknown>, where: [] as unknown[][] };
    mocks.updates.push(entry);
    const chain = {
      set: (values: Record<string, unknown>) => { entry.values = values; return chain; },
      where: (...args: unknown[]) => { entry.where.push(args); return chain; },
      execute: async () => [],
    };
    return chain;
  };
  mocks.transaction.mockReturnValue({
    execute: (callback: (trx: unknown) => Promise<unknown>) => callback({ selectFrom: select, updateTable: update }),
  });
});

// Phase 18D: the customer is the lead's identity. A customer-page edit that
// writes the name or mobile no longer mirrors them onto the leads; it bumps
// the unarchived leads' updated_at so a lead form opened on the old identity
// is refused as stale.
describe("updateCustomerContact lead bump", () => {
  it.each([
    ["name", { name: true, mobile: false }, { name: "Synthetic Renamed" }],
    ["mobile", { name: false, mobile: true }, { mobile: "87654321" }],
  ] as const)("bumps the unarchived leads' updated_at when the %s changes, writing no lead identity", async (_field, wrote, change) => {
    mocks.setCustomerContact.mockResolvedValue(contactResult(wrote));

    await expect(updateCustomerContact(edit(change))).resolves.toEqual({ ok: true, customerId: CUSTOMER, merged: false });

    const leadUpdates = mocks.updates.filter((entry) => entry.table === "leads");
    expect(leadUpdates).toEqual([{
      table: "leads",
      values: { updated_at: expect.any(Date) },
      where: [["customer_id", "=", CUSTOMER], ["is_archived", "=", false]],
    }]);
    expect(leadUpdates[0].values).not.toHaveProperty("name");
    expect(leadUpdates[0].values).not.toHaveProperty("mobile");
  });

  it("leaves the leads alone when the edit wrote neither the name nor the mobile", async () => {
    await expect(updateCustomerContact(edit({ email: "synthetic@example.test" }))).resolves.toMatchObject({ ok: true });

    expect(mocks.setCustomerContact).toHaveBeenCalledTimes(1);
    expect(mocks.updates.filter((entry) => entry.table === "leads")).toEqual([]);
  });

  it("writes nothing to the leads when the contact edit collides", async () => {
    mocks.setCustomerContact.mockResolvedValue({
      collision: { customerId: "00000000-0000-4000-8000-0000000000c2", name: "Other", leadId: null, leadRef: null },
      changed: false, nameOrSalutationChanged: false,
    });

    await expect(updateCustomerContact(edit({ mobile: "87654321" }))).resolves.toMatchObject({ ok: false });

    expect(mocks.updates).toEqual([]);
  });
});
