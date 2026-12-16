import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  portal: vi.fn(),
  offer: vi.fn(),
  lock: vi.fn(),
  ensureTask: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/kysely", () => ({ db: { transaction: mocks.transaction } }));
vi.mock("./auth", () => ({ requirePortal: mocks.portal }));
vi.mock("./capacity", () => ({ getOffer: mocks.offer, lockSchedule: mocks.lock }));
vi.mock("./tasks", () => ({ CUSTOMER_SHORTAGE_NOTE: "No dates are open.", ensureTask: mocks.ensureTask }));

import { getCustomerView } from "./customer";

const offer = {
  work: { route: "crew", minutes: 30, summary: "1 blind" },
  slots: [],
  booking: null,
  locked: false,
  start: "2026-06-19",
};

const trx = {
  selectFrom: (table: string) => {
    const chain = {
      select: () => chain,
      where: () => chain,
      execute: async () => [],
      executeTakeFirst: async () => table === "orders" ? {
        id: "order-1", stage: "order", current_status: "shipping_sg",
        order_reference: "REF-1", display_id: "DW-1",
      } : undefined,
    };
    return chain;
  },
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.transaction.mockReturnValue({ execute: (fn: (trx: unknown) => unknown) => fn(trx) });
  mocks.portal.mockResolvedValue({ orderId: "order-1", crewId: "crew-1" });
  mocks.offer.mockResolvedValue(offer);
});

describe("customer view", () => {
  it("does not load orders or write follow-ups before authorization", async () => {
    mocks.portal.mockRejectedValue(new Error("Invalid installation portal session"));
    await expect(getCustomerView("token")).resolves.toBeNull();
    expect(mocks.offer).not.toHaveBeenCalled();
    expect(mocks.lock).not.toHaveBeenCalled();
    expect(mocks.ensureTask).not.toHaveBeenCalled();
  });

  it("checks authorization and current capacity again under the lock before persisting a shortage", async () => {
    await expect(getCustomerView("token")).resolves.toEqual({
      reference: "REF-1",
      offer,
      pending: ["shortage"],
      summary: "1 blind",
    });
    expect(mocks.portal).toHaveBeenCalledTimes(2);
    expect(mocks.offer).toHaveBeenCalledTimes(2);
    expect(mocks.lock).toHaveBeenCalledBefore(mocks.ensureTask);
    expect(mocks.ensureTask).toHaveBeenCalledWith(trx, "order-1", "shortage", expect.any(String));
  });

  it("does not persist a stale shortage if an appointment was booked before it acquired the lock", async () => {
    const bookedOffer = { ...offer, booking: { date: "2026-06-19", session: "am", version: "latest" } };
    mocks.offer.mockResolvedValueOnce(offer).mockResolvedValueOnce(bookedOffer);
    await expect(getCustomerView("token")).resolves.toMatchObject({ offer: bookedOffer, pending: [] });
    expect(mocks.lock).toHaveBeenCalledOnce();
    expect(mocks.ensureTask).not.toHaveBeenCalled();
  });
});
