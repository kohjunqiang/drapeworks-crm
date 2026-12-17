import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  requirePortal: vi.fn(),
  lockSchedule: vi.fn(),
  getOffer: vi.fn(),
  confirmNotice: vi.fn(),
  ensureTask: vi.fn(),
  refreshShortages: vi.fn(),
  reconcile: vi.fn(),
  sync: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/db/kysely", () => ({ db: { transaction: mocks.transaction } }));
vi.mock("@/lib/calendar/fulfilment-sync", () => ({ syncFulfilmentArrangement: mocks.sync }));
vi.mock("@/lib/logistics/reconcile", () => ({ reconcileFulfilmentStatus: mocks.reconcile }));
vi.mock("@/lib/fulfilment/installation-notice", () => ({
  confirmCustomerInstallationDate: mocks.confirmNotice,
  orderInstallationAppointmentSource: vi.fn(),
}));
vi.mock("@/lib/scheduling/auth", () => ({ requirePortal: mocks.requirePortal }));
vi.mock("@/lib/scheduling/capacity", () => ({
  lockSchedule: mocks.lockSchedule,
  getOffer: mocks.getOffer,
}));
vi.mock("@/lib/scheduling/tasks", () => ({
  ensureTask: mocks.ensureTask,
  refreshShortages: mocks.refreshShortages,
}));

import { bookCustomer, requestCustomer } from "./customer-booking";

const token = "10000000-0000-4000-8000-000000000001";
const slot = { date: "2026-06-19", session: "pm" };
const booked = { date: "2026-06-18", session: "am", version: "2026-06-10T01:02:03.456Z", durationMinutes: 60, capacityMinutes: 75 };
const offer = {
  work: { route: "crew", minutes: 90 },
  slots: [slot],
  start: "2026-06-15",
  end: "2026-06-28",
  locked: false,
  booking: null,
};

function setup(previous?: { id: string; cancelled_at: Date | null; address: string }) {
  const inserts = new Map<string, Record<string, unknown>>();
  const conflictSet = vi.fn();
  const orderLock = vi.fn();
  const updateSet = vi.fn();
  let committed = false;
  const trx = {
    selectFrom: (table: string) => {
      const chain = {
        select: () => chain,
        where: () => chain,
        forUpdate: () => {
          if (table === "orders") orderLock();
          return chain;
        },
        executeTakeFirst: async () => table === "orders"
          ? { id: "order-1", stage: "order", current_status: "shipping_sg", site_address: "Order site" }
          : previous,
      };
      return chain;
    },
    insertInto: (table: string) => ({
      values: (values: Record<string, unknown>) => {
        inserts.set(table, values);
        const chain = {
          onConflict: (configure: (conflict: { column: () => { doUpdateSet: typeof conflictSet } }) => unknown) => {
            configure({ column: () => ({ doUpdateSet: conflictSet }) });
            return chain;
          },
          returning: () => chain,
          executeTakeFirstOrThrow: async () => ({ id: "new-arrangement" }),
          execute: async () => [],
        };
        return chain;
      },
    }),
    updateTable: () => {
      const chain = {
        set: (values: Record<string, unknown>) => {
          updateSet(values);
          return chain;
        },
        where: () => chain,
        execute: async () => [],
      };
      return chain;
    },
  };
  mocks.transaction.mockReturnValue({
    execute: async (callback: (trx: unknown) => Promise<unknown>) => {
      const result = await callback(trx);
      committed = true;
      return result;
    },
  });
  mocks.sync.mockImplementation(async () => {
    if (!committed) throw new Error("sync called before commit");
  });
  return { trx, inserts, conflictSet, orderLock, updateSet, committed: () => committed };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.requirePortal.mockResolvedValue({ id: "link", createdBy: "sponsor", orderId: "order-1", crewId: "crew-1" });
  mocks.getOffer.mockResolvedValue(offer);
  mocks.confirmNotice.mockResolvedValue({ allowed: true });
});

describe("customer booking", () => {
  it("checks the latest offer under the schedule and order locks, then books the one remaining date", async () => {
    const { trx, inserts, orderLock, updateSet, committed } = setup();
    await expect(bookCustomer({ token, ...slot, version: null })).resolves.toMatchObject({ ok: true });
    expect(mocks.lockSchedule).toHaveBeenCalledBefore(mocks.requirePortal);
    expect(orderLock).toHaveBeenCalledBefore(mocks.getOffer);
    expect(mocks.confirmNotice).toHaveBeenCalledWith(
      expect.objectContaining({ targetDate: slot.date, independentMinimumDate: offer.start }),
      trx,
    );
    expect(inserts.get("fulfilment_arrangements")).toMatchObject({
      address: "Order site", scheduled_at: new Date("2026-06-19T06:00:00Z"), duration_mins: 90,
      order_id: "order-1", installation_crew_id: "crew-1", capacity_duration_mins: 90,
    });
    expect(inserts.get("fulfilment_arrangement_events")).toMatchObject({ event_type: "booked" });
    expect(inserts.get("installation_tasks")).toMatchObject({ note: expect.stringContaining("Customer booked online") });
    expect(updateSet).toHaveBeenCalledWith(expect.objectContaining({ resolved_by: "sponsor" }));
    expect(mocks.refreshShortages).toHaveBeenCalledWith(trx);
    expect(committed()).toBe(true);
    expect(mocks.sync).toHaveBeenCalledWith("new-arrangement");
  });

  it("keeps a live installer token when an explicitly versioned booking is replaced", async () => {
    const { conflictSet, inserts } = setup({ id: "previous", cancelled_at: null, address: "Saved installation address" });
    mocks.getOffer.mockResolvedValue({ ...offer, work: { ...offer.work, minutes: booked.durationMinutes }, booking: booked });
    await expect(bookCustomer({ token, ...slot, version: booked.version })).resolves.toMatchObject({ ok: true });
    expect(conflictSet.mock.calls[0][0]).not.toHaveProperty("installer_token");
    expect(conflictSet.mock.calls[0][0]).toMatchObject({ duration_mins: 60, capacity_duration_mins: 75 });
    expect(inserts.get("fulfilment_arrangement_events")).toMatchObject({
      event_type: "rescheduled", address: "Saved installation address", duration_mins: 60,
    });
    expect(inserts.get("installation_tasks")).toMatchObject({ note: expect.stringContaining("Customer rescheduled online") });
  });

  it("replaces the installer token after a cancellation and confirms even if the later calendar step fails", async () => {
    const { conflictSet, inserts, committed } = setup({
      id: "previous", cancelled_at: new Date("2026-06-10T00:00:00Z"), address: "Previous site",
    });
    mocks.sync.mockRejectedValue(new Error("internal calendar details"));
    await expect(bookCustomer({ token, ...slot, version: null })).resolves.toMatchObject({ ok: true });
    expect(committed()).toBe(true);
    expect(conflictSet.mock.calls[0][0]).toHaveProperty("installer_token");
    expect(inserts.get("fulfilment_arrangement_events")).toMatchObject({ event_type: "booked", address: "Order site" });
  });

  it.each([
    { name: "stale null version", alternativeOffer: { ...offer, booking: booked }, notice: { allowed: true } },
    { name: "taken slot", alternativeOffer: { ...offer, slots: [] }, notice: { allowed: true } },
    { name: "locked existing booking", alternativeOffer: { ...offer, locked: true },
      notice: { allowed: false, message: "Too close to reschedule." } },
  ])("does not write when the $name fails validation", async ({ alternativeOffer, notice }) => {
    const { inserts, updateSet, committed } = setup();
    mocks.getOffer.mockResolvedValue(alternativeOffer);
    mocks.confirmNotice.mockResolvedValue(notice);
    await expect(bookCustomer({ token, ...slot, version: null })).resolves.toMatchObject({ ok: false });
    expect(inserts.size).toBe(0);
    expect(updateSet).not.toHaveBeenCalled();
    expect(committed()).toBe(false);
    expect(mocks.sync).not.toHaveBeenCalled();
  });
});

describe("customer follow-ups", () => {
  it("accepts a contact-only request even with no eligible period", async () => {
    const { trx } = setup();
    mocks.getOffer.mockResolvedValue({ ...offer, start: null, slots: [] });
    await expect(requestCustomer({ token, kind: "preferences", dates: [], note: "" }))
      .resolves.toEqual({ ok: true, data: "Request sent. The Drapeworks team will contact you." });
    expect(mocks.ensureTask).toHaveBeenCalledWith(
      trx, "order-1", "preferences", "Customer asked the Drapeworks team to make contact.",
    );
  });

  it("records preferences for currently closed weekdays inside the eligible period", async () => {
    const { trx } = setup();
    mocks.getOffer.mockResolvedValue({ ...offer, slots: [] });
    await expect(requestCustomer({ token, kind: "preferences", dates: ["2026-06-16"], note: "Morning" }))
      .resolves.toMatchObject({ ok: true });
    expect(mocks.ensureTask).toHaveBeenCalledWith(
      trx, "order-1", "preferences", "Preferred dates: 2026-06-16\nCustomer note: Morning",
    );
  });

  it("uses the offer end when validating submitted preference dates", async () => {
    setup();
    mocks.getOffer.mockResolvedValue({ ...offer, end: "2026-06-16" });
    await expect(requestCustomer({ token, kind: "preferences", dates: ["2026-06-17"], note: "" }))
      .resolves.toMatchObject({ ok: false });
    expect(mocks.ensureTask).not.toHaveBeenCalled();
  });

  it("does not create a reschedule request after the booking enters the notice cutoff", async () => {
    setup();
    mocks.getOffer.mockResolvedValue({ ...offer, booking: booked, locked: true, start: null, slots: [] });
    await expect(requestCustomer({ token, kind: "reschedule", dates: [], note: "Please call" }))
      .resolves.toMatchObject({ ok: false, error: expect.stringContaining("too close") });
    expect(mocks.ensureTask).not.toHaveBeenCalled();
  });
});
