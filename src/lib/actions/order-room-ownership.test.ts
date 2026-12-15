import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  type Row = Record<string, unknown>;
  type Write = { op: "insert" | "update" | "delete"; table: string };
  type QueryOp = "select" | "insert" | "update" | "delete";

  const state = {
    order: undefined as Row | undefined,
    rooms: [] as Row[],
    meshPanels: [] as Row[],
    windows: [] as Row[],
    writes: [] as Write[],
    insertCounts: {} as Record<string, number>,
  };

  function rowsFor(table: string): Row[] {
    if (table === "orders") return state.order ? [state.order] : [];
    if (table === "rooms") return state.rooms;
    if (table === "mesh_panels") return state.meshPanels;
    if (table === "windows") return state.windows;
    return [];
  }

  function terminalRows(table: string, op: QueryOp): Row[] {
    if (op === "select") return rowsFor(table);
    if (op === "insert") {
      const next = (state.insertCounts[table] ?? 0) + 1;
      state.insertCounts[table] = next;
      return [{ id: `inserted-${table}-${next}` }];
    }
    return [];
  }

  interface FakeQuery {
    select: (...args: unknown[]) => FakeQuery;
    innerJoin: (...args: unknown[]) => FakeQuery;
    leftJoin: (...args: unknown[]) => FakeQuery;
    where: (...args: unknown[]) => FakeQuery;
    forUpdate: (...args: unknown[]) => FakeQuery;
    orderBy: (...args: unknown[]) => FakeQuery;
    values: (...args: unknown[]) => FakeQuery;
    returning: (...args: unknown[]) => FakeQuery;
    set: (...args: unknown[]) => FakeQuery;
    execute: () => Promise<Row[]>;
    executeTakeFirst: () => Promise<Row | undefined>;
    executeTakeFirstOrThrow: () => Promise<Row>;
  }

  function makeQuery(table: string, op: QueryOp): FakeQuery {
    const execute = async () => {
      if (op !== "select") state.writes.push({ op, table });
      return terminalRows(table, op);
    };
    const query: FakeQuery = {
      select: () => query,
      innerJoin: () => query,
      leftJoin: () => query,
      where: () => query,
      forUpdate: () => query,
      orderBy: () => query,
      values: () => query,
      returning: () => query,
      set: () => query,
      execute,
      executeTakeFirst: async () => (await execute())[0],
      executeTakeFirstOrThrow: async () => {
        const row = (await execute())[0];
        if (!row) throw new Error(`No row available for ${table}`);
        return row;
      },
    };
    return query;
  }

  const trx = {
    selectFrom: (table: string) => makeQuery(table, "select"),
    insertInto: (table: string) => makeQuery(table, "insert"),
    updateTable: (table: string) => makeQuery(table, "update"),
    deleteFrom: (table: string) => makeQuery(table, "delete"),
  };

  return {
    state,
    trx,
    makeQuery,
    transaction: vi.fn(),
    redirect: vi.fn(),
    assertOrderAmountWritesOpen: vi.fn(),
  };
});

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/lib/auth/require-role", () => ({
  requireRole: async () => ({
    user: { id: "consultant-1" },
    profile: { role: "consultant" },
  }),
}));
vi.mock("@/lib/db/kysely", () => ({
  db: {
    transaction: mocks.transaction,
    selectFrom: (table: string) => mocks.makeQuery(table, "select"),
  },
}));
vi.mock("@/lib/db/mesh-catalogue", () => ({
  loadActiveMeshSystemBands: async () => [],
  loadMeshDrawRules: async () => ({}),
}));
vi.mock("@/lib/orders/mesh-system", () => ({ meshSystemProblems: () => [] }));
vi.mock("@/lib/actions/order-customer", () => ({
  resolveOrderCustomer: async () => ({ customerId: "customer", appointmentId: null, leadId: null, resyncAppointmentIds: [] }),
  applyCustomerContactEdit: vi.fn(async (_trx: unknown, input: { customerId: string }) => ({
    customerId: input.customerId, nameOrSalutationChanged: false, resyncAppointmentIds: [],
  })),
  completeAppointmentForOrder: vi.fn(),
  updateOrderCustomerIdentity: vi.fn(),
}));
vi.mock("@/lib/actions/order-shared", () => ({
  SEQ_PLACEHOLDERS: {},
  orderMetaColumns: () => ({}),
  stampQuoteBaseline: vi.fn(),
  cloneTemplateRoomPhotos: vi.fn(),
  cloneTemplateWindowPhotos: vi.fn(),
  sweepPhotoStorage: vi.fn(),
  sweepWindowPhotoStorage: vi.fn(),
  collectOrphanPhotoPaths: vi.fn(async () => []),
  collectDroppedWindowPhotoPaths: vi.fn(async () => []),
  collectOrphanWindowPhotoPaths: vi.fn(async () => []),
  deleteDroppedRooms: vi.fn(),
  PHOTO_BUCKET: "room-photos",
  WINDOW_PHOTO_BUCKET: "window-photos",
}));
vi.mock("@/lib/payments/amount-write-guard", () => ({
  assertOrderAmountWritesOpen: mocks.assertOrderAmountWritesOpen,
}));
vi.mock("@/lib/zoho/salutation-sync", () => ({
  syncZohoSalutation: vi.fn(),
  queueZohoSalutationSync: vi.fn(),
}));
vi.mock("@/lib/calendar/google", () => ({ deleteEvent: vi.fn(), isCalendarConfigured: () => false }));
vi.mock("@/lib/calendar/sync", () => ({ syncAppointment: vi.fn() }));
vi.mock("@/lib/calendar/fulfilment-sync", () => ({ syncFulfilmentArrangement: vi.fn() }));
vi.mock("@/lib/customers/identity", () => ({
  findCollision: vi.fn(async () => null),
  lockIdentityKeys: vi.fn(async () => {}),
  identityWriteError: (error: unknown) => error,
  setCustomerContact: vi.fn(async () => ({ collision: null, customerId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", changed: false, nameOrSalutationChanged: false })),
  CustomerIdentityError: class CustomerIdentityError extends Error {},
  mobileEditCollision: vi.fn(async () => null),
}));
vi.mock("@/lib/customers/confirm-link", () => ({ executeConfirmedCustomerLink: vi.fn(), linkDecision: vi.fn(async () => ({ canLink: true, refusal: null })) }));
vi.mock("@/lib/supabase/admin", () => ({ adminClient: vi.fn() }));
vi.mock("@/lib/db/window-addons", () => ({
  loadAddonCatalogue: async () => [],
  loadWindowAddonIds: async () => new Map(),
}));
vi.mock("@/lib/pricing/order-quote", () => ({ computeOrderQuote: vi.fn(), loadCurtainRates: vi.fn() }));

import { updateMeshOrder } from "./mesh-orders";
import { updateOrder } from "./orders";

const ORDER_ID = "11111111-1111-4111-8111-111111111111";
const CUSTOMER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OWNED_ROOM_ID = "22222222-2222-4222-8222-222222222222";
const FOREIGN_ROOM_ID = "33333333-3333-4333-8333-333333333333";
const OWNED_PANEL_ID = "44444444-4444-4444-8444-444444444444";
const FOREIGN_PANEL_ID = "55555555-5555-4555-8555-555555555555";
const OWNED_WINDOW_ID = "66666666-6666-4666-8666-666666666666";
const FOREIGN_WINDOW_ID = "77777777-7777-4777-8777-777777777777";

function resetFixtures(productLine: "mesh" | "curtain") {
  mocks.state.order = {
    id: ORDER_ID,
    customer_id: CUSTOMER_ID,
    consultant_id: "consultant-1",
    product_line: productLine,
    current_status: "order_recorded",
    is_draft: false,
    price_quoted_cents: 0,
    deposit_cents: 0,
    appointment_id: null,
    lead_id: null,
    curtain_package_id: null,
    curtain_package_name: null,
    curtain_package_type: null,
    curtain_package_tier: null,
    curtain_package_sale_sgd_cents: null,
    curtain_package_rules: null,
  };
  mocks.state.rooms = [{ id: OWNED_ROOM_ID }];
  mocks.state.meshPanels = [{ id: OWNED_PANEL_ID }];
  mocks.state.windows = [{ id: OWNED_WINDOW_ID }];
  mocks.state.writes = [];
  mocks.state.insertCounts = {};
}

function meshInput(roomId = OWNED_ROOM_ID, panelId = OWNED_PANEL_ID) {
  return {
    customer: { name: "Test Customer", mobile: "91234567" },
    order: { site_address: "12 Test Avenue, Singapore", is_draft: false },
    rooms: [
      {
        id: roomId,
        type: "Living Room",
        label: "Living",
        position: 0,
        panels: [
          {
            id: panelId,
            position: 0,
            width_cm: 120,
            height_cm: 140,
            draw: "Single Left",
          },
        ],
      },
      {
        type: "Living Room",
        label: "New room",
        position: 1,
        panels: [
          {
            position: 0,
            width_cm: 100,
            height_cm: 140,
            draw: "Single Right",
          },
        ],
      },
    ],
  };
}

function curtainInput(roomId = OWNED_ROOM_ID, windowId = OWNED_WINDOW_ID) {
  return {
    customer: { name: "Test Customer", mobile: "91234567" },
    order: { site_address: "12 Test Avenue, Singapore", is_draft: false },
    rooms: [
      {
        id: roomId,
        type: "Living Room",
        label: "Living",
        position: 0,
        windows: [
          {
            id: windowId,
            variant: "regular",
            position: 0,
            width_cm: 120,
            height_cm: 140,
          },
        ],
      },
      {
        type: "Living Room",
        label: "New room",
        position: 1,
        windows: [
          {
            variant: "regular",
            position: 0,
            width_cm: 100,
            height_cm: 140,
          },
        ],
      },
    ],
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetFixtures("mesh");
  mocks.transaction.mockReturnValue({
    execute: async (fn: (tx: typeof mocks.trx) => unknown) => fn(mocks.trx),
  });
  mocks.redirect.mockImplementation(() => {
    throw new Error("NEXT_REDIRECT");
  });
});

describe("updateMeshOrder ownership checks", () => {
  beforeEach(() => resetFixtures("mesh"));

  it("rejects a room id belonging to another order before any write", async () => {
    await expect(
      updateMeshOrder(ORDER_ID, meshInput(FOREIGN_ROOM_ID), true),
    ).rejects.toThrow("Room does not belong to this order");
    expect(mocks.state.writes).toEqual([]);
  });

  it("rejects a panel id belonging to another order before any write", async () => {
    await expect(
      updateMeshOrder(ORDER_ID, meshInput(OWNED_ROOM_ID, FOREIGN_PANEL_ID), true),
    ).rejects.toThrow("Panel does not belong to this order");
    expect(mocks.state.writes).toEqual([]);
  });

  it("stops before any write when the payment amount guard refuses", async () => {
    mocks.assertOrderAmountWritesOpen.mockRejectedValueOnce(new Error("payment in flight"));

    await expect(updateMeshOrder(ORDER_ID, meshInput(), true)).rejects.toThrow("payment in flight");
    expect(mocks.state.writes).toEqual([]);
  });

  it("saves owned room and panel ids plus new rows", async () => {
    const result = await updateMeshOrder(ORDER_ID, meshInput(), true);
    if ("refused" in result) throw new Error(result.error);

    expect(result.roomIds).toHaveLength(2);
    expect(result.roomIds[0]).toBe(OWNED_ROOM_ID);
    expect(mocks.assertOrderAmountWritesOpen).toHaveBeenCalledWith(mocks.trx, ORDER_ID, {
      priceQuotedCents: 0,
      depositCents: 0,
    });
    expect(mocks.state.writes).toEqual(expect.arrayContaining([
      { op: "update", table: "orders" },
      { op: "update", table: "rooms" },
      { op: "insert", table: "rooms" },
      { op: "update", table: "mesh_panels" },
      { op: "insert", table: "mesh_panels" },
    ]));
  });
});

describe("updateOrder ownership checks", () => {
  beforeEach(() => resetFixtures("curtain"));

  it("rejects a room id belonging to another order before any write", async () => {
    await expect(
      updateOrder(ORDER_ID, curtainInput(FOREIGN_ROOM_ID), true),
    ).rejects.toThrow("Room does not belong to this order");
    expect(mocks.state.writes).toEqual([]);
  });

  it("rejects a window id belonging to another order before any write", async () => {
    await expect(
      updateOrder(ORDER_ID, curtainInput(OWNED_ROOM_ID, FOREIGN_WINDOW_ID), true),
    ).rejects.toThrow("Window does not belong to this order");
    expect(mocks.state.writes).toEqual([]);
  });

  it("stops before any write when the payment amount guard refuses", async () => {
    mocks.assertOrderAmountWritesOpen.mockRejectedValueOnce(new Error("payment in flight"));

    await expect(updateOrder(ORDER_ID, curtainInput(), true)).rejects.toThrow("payment in flight");
    expect(mocks.state.writes).toEqual([]);
  });

  it("saves owned room and window ids plus new rows", async () => {
    const result = await updateOrder(ORDER_ID, curtainInput(), true);
    if ("refused" in result) throw new Error(result.error);

    expect(result.roomIds).toHaveLength(2);
    expect(result.roomIds[0]).toBe(OWNED_ROOM_ID);
    expect(result.windowIds).toHaveLength(2);
    expect(result.windowIds[0][0]).toBe(OWNED_WINDOW_ID);
    expect(mocks.assertOrderAmountWritesOpen).toHaveBeenCalledWith(mocks.trx, ORDER_ID, {
      priceQuotedCents: 0,
      depositCents: 0,
    });
    expect(mocks.state.writes).toEqual(expect.arrayContaining([
      { op: "update", table: "orders" },
      { op: "update", table: "rooms" },
      { op: "insert", table: "rooms" },
      { op: "update", table: "windows" },
      { op: "insert", table: "windows" },
    ]));
  });
});
