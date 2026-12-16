import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  role: vi.fn(),
  offer: vi.fn(),
  lock: vi.fn(),
  work: vi.fn(),
  ensureTask: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/kysely", () => ({ db: { transaction: mocks.transaction } }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: mocks.role }));
vi.mock("./capacity", async (original) => {
  const capacity = await original<typeof import("./capacity")>();
  return { ...capacity, getOffer: mocks.offer, lockSchedule: mocks.lock, workForOrders: mocks.work };
});
vi.mock("./tasks", () => ({ CUSTOMER_SHORTAGE_NOTE: "No dates are open.", ensureTask: mocks.ensureTask }));

import { getDesk, getDeskOrder } from "./desk";
import type { CapacityOffer } from "./capacity";

const orderId = "10000000-0000-4000-8000-000000000001";
const crewId = "20000000-0000-4000-8000-000000000001";
const shortage = {
  id: "shortage-task",
  orderId,
  kind: "shortage",
  owner: "ops",
  note: "No dates are open.",
  createdAt: new Date("2026-06-19T00:00:00Z"),
};
const offer: CapacityOffer = {
  work: { route: "crew", minutes: 30, summary: "1 blind" },
  slots: [],
  booking: null,
  locked: false,
  start: "2026-06-19",
  end: "2026-07-02",
  minimumDates: 2,
  reason: "no_availability",
};
const order = {
  id: orderId,
  order_reference: "REF-1",
  display_id: "DW-1",
  current_status: "shipping_sg",
  customer: "Fixture Customer",
  linkedCrew: crewId,
  bookingId: null,
};

function setup() {
  const state = { linked: true, tasks: [] as (typeof shortage)[] };
  const trx = {
    selectFrom: (table: string) => {
      const chain = {
        select: () => chain,
        innerJoin: () => chain,
        leftJoin: () => chain,
        where: () => chain,
        orderBy: () => chain,
        execute: async () => {
          if (table === "orders as o") return [order];
          if (table === "installation_tasks") return state.tasks;
          throw new Error(`Unexpected list for ${table}`);
        },
        executeTakeFirst: async () => {
          if (table === "orders as o") return order;
          if (table === "installation_links") return state.linked ? { crew_id: crewId } : undefined;
          throw new Error(`Unexpected lookup for ${table}`);
        },
      };
      return chain;
    },
  };
  mocks.transaction.mockReturnValue({ execute: (callback: (trx: unknown) => unknown) => callback(trx) });
  mocks.ensureTask.mockImplementation(() => state.tasks.push(shortage));
  return state;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.offer.mockResolvedValue(offer);
  mocks.work.mockResolvedValue(new Map([[orderId, offer.work]]));
});

describe.each([
  { label: "desk list", load: async () => (await getDesk()).rows[0] },
  { label: "order detail", load: () => getDeskOrder(orderId) },
])("$label after time advances past the last open date", ({ load }) => {
  it("persists the observed shortage under the scheduling lock and keeps it after recovery", async () => {
    setup();
    const first = await load();
    expect(first.tasks).toMatchObject([{ id: shortage.id, kind: "shortage", owner: "ops" }]);
    expect(mocks.offer).toHaveBeenCalledTimes(2);
    expect(mocks.lock).toHaveBeenCalledBefore(mocks.ensureTask);
    expect(mocks.ensureTask).toHaveBeenCalledTimes(1);

    mocks.offer.mockResolvedValue({ ...offer, slots: [{ date: "2026-06-22", session: "am" }] });
    expect((await load()).tasks).toMatchObject([{ id: shortage.id }]);
    expect(mocks.ensureTask).toHaveBeenCalledTimes(1);
  });

  it("does not create a shortage if the link expires before the locked recheck", async () => {
    const state = setup();
    mocks.lock.mockImplementation(() => { state.linked = false; });
    const result = await load();
    expect(result).toMatchObject({ linked: false, tasks: [] });
    expect(mocks.ensureTask).not.toHaveBeenCalled();
  });

  it("does not write an already assigned shortage again", async () => {
    setup().tasks.push(shortage);
    expect((await load()).tasks).toMatchObject([{ id: shortage.id }]);
    expect(mocks.lock).not.toHaveBeenCalled();
    expect(mocks.ensureTask).not.toHaveBeenCalled();
  });
});

it("exposes customer link presence without including the portal URL in the detail", async () => {
  setup();
  mocks.offer.mockResolvedValue({ ...offer, slots: [{ date: "2026-06-22", session: "am" }] });
  expect(await getDeskOrder(orderId)).toMatchObject({ linked: true, url: null });
});
