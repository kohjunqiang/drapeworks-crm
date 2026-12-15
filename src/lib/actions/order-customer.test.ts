import type { Transaction } from "kysely";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AppointmentStatus, DB } from "@/lib/db/schema";
import type { FunnelStage } from "@/lib/leads/funnel-types";

vi.mock("server-only", () => ({}));

// The durable-queue path must run the REAL salutation-sync module against the
// fake transaction — but its remote half (books.ts) pulls in env-dependent
// connection setup, so only that leaf is stubbed.
vi.mock("@/lib/zoho/books", () => ({
  updateZohoPrimaryContactSalutation: vi.fn(),
}));

// queueZohoSalutationSync writes through the passed transaction, never `db` —
// but salutation-sync constructs the real client at import, so stub it off.
vi.mock("@/lib/db/kysely", () => ({ db: {} }));
vi.mock("@/lib/customers/identity", () => ({
  findCollision: vi.fn(async () => null),
  findOrCreateCustomer: vi.fn(async () => ({ customerId: "customer-1", matchedBy: null, savedName: "Kenny" })),
  // Default: a title-only change (no name/mobile written, so no lead bump).
  setCustomerContact: vi.fn(async () => ({ collision: null, customerId: "customer-1", changed: true, nameOrSalutationChanged: true, wrote: { name: false, mobile: false } })),
  lockLiveCustomer: vi.fn(async () => ({ id: "customer-1" })),
  lockIdentityKeys: vi.fn(async () => {}),
  identityWriteError: (error: unknown) => error,
  CustomerIdentityError: class CustomerIdentityError extends Error {},
  mobileEditCollision: vi.fn(async () => null),
}));
vi.mock("@/lib/customers/confirm-link", () => ({ executeConfirmedCustomerLink: vi.fn(), linkDecision: vi.fn(async () => ({ canLink: true, refusal: null })) }));

import { lockLiveCustomer, setCustomerContact } from "@/lib/customers/identity";
import { completeAppointmentForOrder, resolveOrderCustomer } from "./order-customer";

type Insert = { table: string; values: Record<string, unknown> };
type Update = { table: string; values: Record<string, unknown> };

function fakeTransaction(options: {
  appointmentStatus?: AppointmentStatus;
  leadStage?: FunnelStage;
}) {
  const inserts: Insert[] = [];
  const updates: Update[] = [];

  const builder = (result?: Record<string, unknown>) => {
    const chain = {
      select: () => chain,
      where: () => chain,
      whereRef: () => chain,
      orderBy: () => chain,
      innerJoin: () => chain,
      forUpdate: () => chain,
      returning: () => chain,
      set: (values?: Record<string, unknown>) => {
        void values;
        return chain;
      },
      values: (values?: Record<string, unknown>) => {
        void values;
        return chain;
      },
      execute: async () => [],
      executeTakeFirst: async () => result,
      executeTakeFirstOrThrow: async () => {
        if (!result) throw new Error("missing fake row");
        return result;
      },
    };
    return chain;
  };

  const trx = {
    selectFrom(table: string) {
      if (table === "appointments") {
        return builder(options.appointmentStatus ? {
          lead_id: "lead-1",
          scheduled_at: new Date("2026-09-02T02:00:00Z"),
          status: options.appointmentStatus,
          cycle: 1,
        } : undefined);
      }
      if (table === "leads") {
        return builder({ funnel_stage: options.leadStage ?? "Attend Appointment" });
      }
      throw new Error(`Unexpected select: ${table}`);
    },
    updateTable(table: string) {
      const chain = builder({});
      chain.set = (values?: Record<string, unknown>) => {
        if (values) updates.push({ table, values });
        return chain;
      };
      return chain;
    },
    insertInto(table: string) {
      const chain = builder();
      chain.values = (values?: Record<string, unknown>) => {
        if (values) inserts.push({ table, values });
        return chain;
      };
      return chain;
    },
  };

  return { trx: trx as unknown as Transaction<DB>, inserts, updates };
}

describe("completeAppointmentForOrder", () => {
  beforeEach(() => vi.useRealTimers());

  // Phase 18 §E: the consultation completes its appointment only. The lead's
  // stage follows the new job through the database derive — the app writes
  // no lead row and no lead stage event (the appointment fallback is gone).
  it("atomically completes a scheduled appointment without writing the lead", async () => {
    const { trx, inserts, updates } = fakeTransaction({ appointmentStatus: "scheduled" });

    await completeAppointmentForOrder(trx, "appointment-1", "lead-1", "user-1");

    expect(updates.map(item => item.table)).toEqual(["appointments"]);
    expect(inserts.map(item => item.table)).toEqual(["appointment_events"]);
  });

  it("writes nothing for a directly selected lead when no appointment was linked", async () => {
    const { trx, inserts, updates } = fakeTransaction({});

    await completeAppointmentForOrder(trx, null, "lead-1", "user-1");

    expect(updates).toEqual([]);
    expect(inserts).toEqual([]);
  });

  it("does not duplicate completion history for an already completed appointment", async () => {
    const { trx, inserts, updates } = fakeTransaction({
      appointmentStatus: "completed",
      leadStage: "Send Quotation",
    });

    await completeAppointmentForOrder(trx, "appointment-1", "lead-1", "user-1");

    expect(updates).toEqual([]);
    expect(inserts).toEqual([]);
  });

  it.each(["cancelled", "no_show"] as const)(
    "rejects a %s appointment",
    async status => {
      const { trx, inserts, updates } = fakeTransaction({ appointmentStatus: status });

      await expect(
        completeAppointmentForOrder(trx, "appointment-1", "lead-1", "user-1"),
      ).rejects.toThrow("cannot finish a consultation");
      expect(inserts).toEqual([]);
      expect(updates).toEqual([]);
    },
  );
});

describe("resolveOrderCustomer", () => {
  function fakeResolveTransaction({
    appointmentCustomerId = "customer-1",
    leadCustomerId = "customer-1",
    appointmentCycle = 1,
    leadCycle = 1,
    leadStage = "Attend Appointment" as FunnelStage,
    hasCycleJob = false,
  }: {
    appointmentCustomerId?: string;
    leadCustomerId?: string | null;
    appointmentCycle?: number;
    leadCycle?: number;
    leadStage?: FunnelStage;
    hasCycleJob?: boolean;
  } = {}) {
    const selectedTables: string[] = [];
    const selectWheres: { table: string; args: unknown[] }[] = [];
    const selectRefs: { table: string; args: unknown[] }[] = [];
    const updatedTables: string[] = [];
    const updateWrites: { table: string; values: Record<string, unknown> }[] =
      [];
    const updateWheres: { table: string; args: unknown[] }[] = [];
    const rows: Record<string, Record<string, unknown> | undefined> = {
      appointments: {
        id: "appointment-1",
        lead_id: "lead-1",
        customer_id: appointmentCustomerId,
        status: "scheduled",
        cycle: appointmentCycle,
      },
      leads: {
        id: "lead-1",
        customer_id: leadCustomerId,
        funnel_stage: leadStage,
        is_archived: false,
        cycle: leadCycle,
        updated_at: new Date("2026-12-01T00:00:00Z"),
      },
      customers: { id: "customer-1", name: "Appointment customer" },
      orders: hasCycleJob ? { id: "order-1" } : undefined,
    };

    type ResolveChain = {
      select: () => ResolveChain;
      where: (...args: unknown[]) => ResolveChain;
      whereRef: (...args: unknown[]) => ResolveChain;
      innerJoin: (...args: unknown[]) => ResolveChain;
      forUpdate: () => ResolveChain;
      orderBy: () => ResolveChain;
      limit: () => ResolveChain;
      returning: () => ResolveChain;
      set: () => ResolveChain;
      values: () => ResolveChain;
      $if: (
        condition: boolean,
        callback: (query: ResolveChain) => ResolveChain,
      ) => ResolveChain;
      execute: () => Promise<unknown[]>;
      executeTakeFirst: () => Promise<Record<string, unknown> | undefined>;
      executeTakeFirstOrThrow: () => Promise<Record<string, unknown>>;
    };

    const builder = (result?: Record<string, unknown>, table?: string) => {
      const chain = {} as ResolveChain;
      Object.assign(chain, {
        select: () => chain,
        where: (...args: unknown[]) => {
          if (table) selectWheres.push({ table, args });
          return chain;
        },
        whereRef: (...args: unknown[]) => {
          if (table) selectRefs.push({ table, args });
          return chain;
        },
        innerJoin: () => chain,
        forUpdate: () => chain,
        orderBy: () => chain,
        limit: () => chain,
        returning: () => chain,
        set: () => chain,
        values: () => chain,
        $if: (
          condition: boolean,
          callback: (query: ResolveChain) => ResolveChain,
        ) => (condition ? callback(chain) : chain),
        execute: async () => [],
        executeTakeFirst: async () => result,
        executeTakeFirstOrThrow: async () => {
          if (!result) throw new Error("missing fake row");
          return result;
        },
      });
      return chain;
    };

    const trx = {
      selectFrom(table: string) {
        selectedTables.push(table);
        return builder(rows[table], table);
      },
      updateTable(table: string) {
        updatedTables.push(table);
        const chain = builder({});
        chain.set = ((values?: Record<string, unknown>) => {
          if (values) updateWrites.push({ table, values });
          return chain;
        }) as ResolveChain["set"];
        chain.where = ((...args: unknown[]) => {
          updateWheres.push({ table, args });
          return chain;
        }) as ResolveChain["where"];
        return chain;
      },
      insertInto() {
        return builder({ id: "new-customer" });
      },
    } as unknown as Transaction<DB>;

    return { trx, selectedTables, selectWheres, selectRefs, updatedTables, updateWrites, updateWheres };
  }

  it("recovers the current-cycle scheduled appointment when the lead picker sends only leadId", async () => {
    const { trx, selectedTables, selectWheres, selectRefs } = fakeResolveTransaction();

    const result = await resolveOrderCustomer(
      trx,
      undefined,
      "lead-1",
      { name: "Kenny", mobile: "91234567" },
      "user-1",
    );

    // Locks stay appointments → leads → orders; the trailing customers read is
    // the unlocked mobile comparison (setCustomerContact locks the row itself).
    expect(selectedTables).toEqual(["appointments", "leads", "orders", "customers"]);
    expect(selectWheres).toContainEqual({ table: "appointments", args: ["appointments.status", "=", "scheduled"] });
    expect(selectRefs).toContainEqual({ table: "appointments", args: ["appointments.cycle", "=", "appointment_lead.cycle"] });
    expect(result).toEqual({
      customerId: "customer-1",
      appointmentId: "appointment-1",
      leadId: "lead-1",
      resyncAppointmentIds: [],
    });
  });

  it("accepts a follow-up appointment at Decision Pending when the enquiry already has a job", async () => {
    const { trx } = fakeResolveTransaction({ leadStage: "Decision Pending", hasCycleJob: true });

    await expect(resolveOrderCustomer(
      trx,
      "appointment-1",
      undefined,
      { name: "Kenny", mobile: "91234567" },
      "user-1",
    )).resolves.toMatchObject({ appointmentId: "appointment-1", leadId: "lead-1" });
  });

  it("keeps the Attend Appointment gate for a first job", async () => {
    const { trx } = fakeResolveTransaction({ leadStage: "Decision Pending", hasCycleJob: false });

    await expect(resolveOrderCustomer(
      trx,
      "appointment-1",
      undefined,
      { name: "Kenny", mobile: "91234567" },
      "user-1",
    )).rejects.toThrow("Only a lead at Attend Appointment");
  });

  it("reuses a selected customer without attaching the new order to an old lead", async () => {
    const { trx, updatedTables, updateWrites } =
      fakeResolveTransaction();
    vi.mocked(lockLiveCustomer).mockClear();

    const result = await resolveOrderCustomer(
      trx,
      undefined,
      undefined,
      { name: "Kenny", mobile: "91234567", salutation: "Dr" },
      "user-1",
      "customer-1",
    );

    expect(lockLiveCustomer).toHaveBeenCalledWith(trx, "customer-1");
    // The durable Zoho title queue commits in the SAME transaction — a lost
    // post-commit sync leaves the new title visibly pending, not synced.
    expect(updatedTables).toEqual(["customer_zoho_links"]);
    expect(
      updateWrites.find((w) => w.table === "customer_zoho_links")?.values,
    ).toMatchObject({
      // The queued push carries the canonical spelling even when the caller
      // hands the un-normalized variant through.
      pending_salutation: "Dr.",
      salutation_sync_error: expect.any(String),
    });
    expect(result).toEqual({
      customerId: "customer-1",
      appointmentId: null,
      leadId: null,
      resyncAppointmentIds: [],
    });
  });

  // Phase 18D (review B3): the customer is the lead's identity, so a name or
  // mobile change bumps the customer's unarchived leads (stale lead forms are
  // refused) and never writes identity onto the lead.
  it.each([
    ["name", { name: true, mobile: false }],
    ["mobile", { name: false, mobile: true }],
  ] as const)("bumps the customer's unarchived leads when the edit wrote the %s", async (_field, wrote) => {
    vi.mocked(setCustomerContact).mockResolvedValueOnce({
      collision: null, customerId: "customer-1", changed: true, nameOrSalutationChanged: wrote.name, wrote,
    });
    const { trx, updatedTables, updateWrites, updateWheres } = fakeResolveTransaction();

    await resolveOrderCustomer(trx, undefined, "lead-1", { name: "Kenny Tan", mobile: "98765432" }, "user-1");

    expect(updatedTables[0]).toBe("leads");
    const leadWrites = updateWrites.filter((write) => write.table === "leads");
    expect(leadWrites).toEqual([{ table: "leads", values: { updated_at: expect.any(Date) } }]);
    expect(updateWheres.filter((where) => where.table === "leads").map((where) => where.args)).toEqual([
      ["customer_id", "=", "customer-1"],
      ["is_archived", "=", false],
    ]);
  });

  it("does not bump the leads when the edit wrote neither name nor mobile", async () => {
    const { trx, updatedTables } = fakeResolveTransaction();

    await resolveOrderCustomer(trx, undefined, "lead-1", { name: "Kenny", mobile: "91234567", salutation: "Dr" }, "user-1");

    expect(updatedTables).toEqual(["customer_zoho_links"]);
  });

  it("rejects an ambiguous lead and existing-customer selection", async () => {
    const { trx, selectedTables, updatedTables } = fakeResolveTransaction();

    await expect(resolveOrderCustomer(
      trx,
      undefined,
      "lead-1",
      { name: "Kenny", mobile: "91234567" },
      "user-1",
      "customer-1",
    )).rejects.toThrow("either an appointment lead or an existing customer");

    expect(selectedTables).toEqual([]);
    expect(updatedTables).toEqual([]);
  });

  it("rejects an appointment linked to a different customer than its lead", async () => {
    const { trx } = fakeResolveTransaction({
      appointmentCustomerId: "customer-appointment",
      leadCustomerId: "customer-lead",
    });

    await expect(resolveOrderCustomer(
      trx,
      undefined,
      "lead-1",
      { name: "Kenny", mobile: "91234567" },
      "user-1",
    )).rejects.toThrow("belong to different customers");
  });

  it("repairs a missing legacy lead customer from its locked appointment", async () => {
    const { trx, updatedTables, updateWrites } = fakeResolveTransaction({ leadCustomerId: null });

    const result = await resolveOrderCustomer(
      trx,
      undefined,
      "lead-1",
      { name: "Kenny", mobile: "91234567" },
      "user-1",
    );

    // The lead repair writes first; the customer contact write goes through
    // setCustomerContact (mocked here), then the Zoho title is queued.
    expect(updatedTables).toEqual(["leads", "customer_zoho_links"]);
    expect(setCustomerContact).toHaveBeenCalledWith(trx, "customer-1", { name: "Kenny", mobile: "91234567", email: null, salutation: null });
    expect(
      updateWrites.find((w) => w.table === "customer_zoho_links")?.values,
    ).toMatchObject({
      // No title typed → the queued value is null and the non-null queued
      // marker is what keeps the CLEAR visibly retryable.
      pending_salutation: null,
      salutation_sync_error: expect.any(String),
    });
    expect(result).toMatchObject({
      customerId: "customer-1",
      appointmentId: "appointment-1",
      leadId: "lead-1",
    });
  });

  it("rejects an appointment left in an earlier enquiry cycle", async () => {
    const { trx, updatedTables } = fakeResolveTransaction({ appointmentCycle: 1, leadCycle: 2 });

    await expect(resolveOrderCustomer(
      trx,
      "appointment-1",
      undefined,
      { name: "Kenny", mobile: "91234567" },
      "user-1",
    )).rejects.toThrow("belongs to an earlier enquiry");

    expect(updatedTables).toEqual([]);
  });
});
