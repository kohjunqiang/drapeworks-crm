import { beforeEach, describe, expect, it, vi } from "vitest";

// E-S2: submitting a draft (is_draft true → false) through the edit actions
// runs the entry decision and restamps the job into the lead's current cycle
// (finaliseDraftJobLead) BEFORE the is_draft write; a refusal comes back as a
// result the form shows, with nothing written. Synthetic fixtures only.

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
    finaliseDraftJobLead: vi.fn(),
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
vi.mock("@/lib/orders/entry", async () => ({
  ...(await vi.importActual<typeof import("@/lib/orders/entry-error")>("@/lib/orders/entry-error")),
  finaliseDraftJobLead: mocks.finaliseDraftJobLead,
  findSubmittedJob: vi.fn(async () => null),
  resolveJobLead: vi.fn(),
  loadJobRoomIds: vi.fn(),
  isSubmissionKeyConflict: vi.fn(() => false),
}));

import { EntryRefusalError } from "@/lib/orders/entry-error";

import { updateMeshOrder } from "./mesh-orders";
import { updateOrder } from "./orders";

const ORDER_ID = "11111111-1111-4111-8111-111111111111";
const CUSTOMER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ROOM_ID = "22222222-2222-4222-8222-222222222222";
const PANEL_ID = "44444444-4444-4444-8444-444444444444";
const WINDOW_ID = "66666666-6666-4666-8666-666666666666";

function resetFixtures(productLine: "mesh" | "curtain", isDraft: boolean) {
  mocks.state.order = {
    id: ORDER_ID,
    customer_id: CUSTOMER_ID,
    consultant_id: "consultant-1",
    product_line: productLine,
    current_status: "quotation_sent",
    is_draft: isDraft,
    appointment_id: null,
    lead_id: "lead-1",
    declined_at: null,
    curtain_package_id: null,
    curtain_package_name: null,
    curtain_package_type: null,
    curtain_package_tier: null,
    curtain_package_sale_sgd_cents: null,
    curtain_package_rules: null,
  };
  mocks.state.rooms = [{ id: ROOM_ID }];
  mocks.state.meshPanels = [{ id: PANEL_ID }];
  mocks.state.windows = [{ id: WINDOW_ID }];
  mocks.state.writes = [];
  mocks.state.insertCounts = {};
}

const customer = { name: "Fixture Customer", mobile: "80000000" };
function curtainInput(isDraft: boolean, extra: Record<string, unknown> = {}) {
  return {
    customer,
    order: { site_address: "1 Fixture Way, Singapore 000001", is_draft: isDraft },
    rooms: [{ id: ROOM_ID, type: "Living Room", label: "Living", position: 0,
      windows: [{ id: WINDOW_ID, variant: "regular", position: 0, width_cm: 120, height_cm: 140 }] }],
    ...extra,
  };
}
function meshInput(isDraft: boolean, extra: Record<string, unknown> = {}) {
  return {
    customer,
    order: { site_address: "1 Fixture Way, Singapore 000001", is_draft: isDraft },
    rooms: [{ id: ROOM_ID, type: "Living Room", label: "Living", position: 0,
      panels: [{ id: PANEL_ID, position: 0, width_cm: 120, height_cm: 140, draw: "Single Left" }] }],
    ...extra,
  };
}

const actions = [
  { name: "updateOrder", line: "curtain" as const, run: updateOrder, input: curtainInput },
  { name: "updateMeshOrder", line: "mesh" as const, run: updateMeshOrder, input: meshInput },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.transaction.mockReturnValue({
    execute: async (fn: (tx: typeof mocks.trx) => unknown) => fn(mocks.trx),
  });
  mocks.redirect.mockImplementation(() => {
    throw new Error("NEXT_REDIRECT");
  });
  mocks.finaliseDraftJobLead.mockImplementation(async () => {
    mocks.state.writes.push({ op: "update", table: "orders" });
    return "lead-1";
  });
});

describe.each(actions)("$name submitting a draft (E-S2)", ({ line, run, input }) => {
  it("runs the entry decision for the lead's current enquiry before the is_draft write", async () => {
    resetFixtures(line, true);
    const result = await run(ORDER_ID, input(false, { enquiry_choice: "add", confirm_same_line: true }), true);
    if ("refused" in result) throw new Error(result.error);
    expect(mocks.finaliseDraftJobLead).toHaveBeenCalledTimes(1);
    expect(mocks.finaliseDraftJobLead).toHaveBeenCalledWith(expect.anything(), ORDER_ID, expect.objectContaining({
      customerId: CUSTOMER_ID, leadId: "lead-1", userId: "consultant-1", productLine: line,
      enquiryChoice: "add", confirmSameLine: true,
    }));
    // The restamp is the first orders write; the is_draft write follows it.
    const orderWrites = mocks.state.writes.filter((write) => write.table === "orders");
    expect(orderWrites.length).toBeGreaterThanOrEqual(2);
    expect(mocks.state.writes[0]).toEqual({ op: "update", table: "orders" });
  });

  it("returns the refusal (closed lead → Reopen) and writes nothing else", async () => {
    resetFixtures(line, true);
    mocks.finaliseDraftJobLead.mockRejectedValue(new EntryRefusalError("Fixture's lead MN-1 is closed (Lost). Reopen it to start a new enquiry.", {
      kind: "reopen", leadId: "lead-1", leadRef: "MN-1", customerName: "Fixture Customer", stage: "Lost",
    }));
    expect(await run(ORDER_ID, input(false), true)).toEqual({
      refused: true,
      error: "Fixture's lead MN-1 is closed (Lost). Reopen it to start a new enquiry.",
      collision: null,
      entry: { kind: "reopen", leadId: "lead-1", leadRef: "MN-1", customerName: "Fixture Customer", stage: "Lost" },
    });
    expect(mocks.state.writes).toEqual([]);
  });

  it("leaves a draft saved as a draft alone", async () => {
    resetFixtures(line, true);
    await run(ORDER_ID, input(true), true);
    expect(mocks.finaliseDraftJobLead).not.toHaveBeenCalled();
  });

  it("leaves an already-submitted quote's enquiry alone", async () => {
    resetFixtures(line, false);
    await run(ORDER_ID, input(false), true);
    expect(mocks.finaliseDraftJobLead).not.toHaveBeenCalled();
  });
});
