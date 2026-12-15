import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  redirect: vi.fn(),
  loadActiveMeshSystemBands: vi.fn(),
  loadMeshDrawRules: vi.fn(),
  completeAppointmentForOrder: vi.fn(),
  queueZohoSalutationSync: vi.fn(),
  syncZohoSalutation: vi.fn(),
  stampQuoteBaseline: vi.fn(),
  finaliseDraftJobLead: vi.fn(),
  assertOrderAmountWritesOpen: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/lib/auth/require-role", () => ({
  requireRole: async () => ({
    user: { id: "operator" },
    profile: { role: "admin" },
  }),
}));
vi.mock("@/lib/db/kysely", () => ({ db: { transaction: mocks.transaction } }));
vi.mock("@/lib/db/mesh-catalogue", () => ({
  loadActiveMeshSystemBands: mocks.loadActiveMeshSystemBands,
  loadMeshDrawRules: mocks.loadMeshDrawRules,
}));
vi.mock("@/lib/actions/order-customer", () => ({
  resolveOrderCustomer: async () => ({
    customerId: "customer",
    appointmentId: null,
    leadId: null,
    resyncAppointmentIds: [],
  }),
  applyCustomerContactEdit: vi.fn(async (_trx: unknown, input: { customerId: string }) => ({
    customerId: input.customerId, nameOrSalutationChanged: false, resyncAppointmentIds: [],
  })),
  completeAppointmentForOrder: mocks.completeAppointmentForOrder,
  updateOrderCustomerIdentity: vi.fn(),
}));
vi.mock("@/lib/actions/order-shared", () => ({
  SEQ_PLACEHOLDERS: {},
  orderMetaColumns: () => ({}),
  stampQuoteBaseline: mocks.stampQuoteBaseline,
  cloneTemplateRoomPhotos: vi.fn(),
  sweepPhotoStorage: vi.fn(),
  collectOrphanPhotoPaths: vi.fn(async () => []),
  deleteDroppedRooms: vi.fn(async () => undefined),
}));
vi.mock("@/lib/payments/amount-write-guard", () => ({
  assertOrderAmountWritesOpen: mocks.assertOrderAmountWritesOpen,
}));
vi.mock("@/lib/zoho/salutation-sync", () => ({
  queueZohoSalutationSync: mocks.queueZohoSalutationSync,
  syncZohoSalutation: mocks.syncZohoSalutation,
}));
vi.mock("@/lib/customers/identity", () => ({
  findCollision: vi.fn(async () => null),
  lockIdentityKeys: vi.fn(async () => {}),
  identityWriteError: (error: unknown) => error,
  setCustomerContact: vi.fn(async () => ({ collision: null, customerId: "customer", changed: false, nameOrSalutationChanged: false })),
  CustomerIdentityError: class CustomerIdentityError extends Error {},
  mobileEditCollision: vi.fn(async () => null),
}));
vi.mock("@/lib/customers/confirm-link", () => ({ executeConfirmedCustomerLink: vi.fn(), linkDecision: vi.fn(async () => ({ canLink: true, refusal: null })) }));
vi.mock("@/lib/calendar/sync", () => ({ syncAppointment: vi.fn() }));
// E-S2: submitting a draft joins the lead's current enquiry; that routing is
// covered by order-draft-submit.test.ts, so it is stubbed here.
vi.mock("@/lib/orders/entry", async () => ({
  ...(await vi.importActual<typeof import("@/lib/orders/entry")>("@/lib/orders/entry")),
  finaliseDraftJobLead: mocks.finaliseDraftJobLead,
}));

import { createMeshOrder, createMeshOrderDraft, updateMeshOrder } from "./mesh-orders";

const ORDER_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ROOM_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PANEL_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const AIR_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const MAX_ID = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const COLOUR_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

const BANDS = [
  { maxWidthCm: 380, singleSystem: "System 80", doubleSystem: "System 68" },
  { maxWidthCm: 760, singleSystem: null, doubleSystem: "System 80" },
];

const RULES = {
  [AIR_ID]: {
    name: "AirGuard",
    doubleDrawDynamicEnabled: false,
    doubleDrawMinSurchargeBps: 1000,
    doubleDrawMarginStepBps: 100,
    singleDrawMaxCm: 150,
    doubleDrawMaxCm: 300,
    overLimitAction: "block" as const,
    allowsSlidingDoor: false,
    allowsLShape: false,
  },
  [MAX_ID]: {
    name: "MaxGuard",
    doubleDrawDynamicEnabled: true,
    doubleDrawMinSurchargeBps: 1000,
    doubleDrawMarginStepBps: 100,
    singleDrawMaxCm: 300,
    doubleDrawMaxCm: 600,
    overLimitAction: "warn" as const,
    allowsSlidingDoor: true,
    allowsLShape: true,
  },
};

type Write = {
  kind: "insert" | "update";
  table: string;
  values: unknown;
};

function setupTransaction({
  savedPanels = [] as Record<string, unknown>[],
  order = {
    id: ORDER_ID,
    customer_id: "customer",
    consultant_id: "operator",
    product_line: "mesh",
    current_status: "order_recorded",
    is_draft: true,
    appointment_id: null,
    lead_id: null,
  } as Record<string, unknown>,
} = {}) {
  const writes: Write[] = [];
  const trx = {
    selectFrom: (table: string) => {
      const chain: Record<string, unknown> = {
        select: () => chain,
        innerJoin: () => chain,
        where: () => chain,
        forUpdate: () => chain,
        executeTakeFirst: async () =>
          table === "orders" ? order : undefined,
        executeTakeFirstOrThrow: async () => {
          if (table !== "orders") throw new Error(`no ${table} row`);
          return order;
        },
        execute: async () =>
          table === "rooms"
            ? [{ id: ROOM_ID }]
            : table === "mesh_panels"
              ? savedPanels
              : [],
      };
      return chain;
    },
    insertInto: (table: string) => ({
      values: (values: unknown) => {
        writes.push({ kind: "insert", table, values });
        const chain: Record<string, unknown> = {
          returning: () => chain,
          execute: async () => [],
          executeTakeFirstOrThrow: async () => ({
            id:
              table === "rooms"
                ? ROOM_ID
                : table === "mesh_panels"
                  ? "new-panel"
                  : ORDER_ID,
          }),
        };
        return chain;
      },
    }),
    updateTable: (table: string) => ({
      set: (values: unknown) => {
        writes.push({ kind: "update", table, values });
        const chain: Record<string, unknown> = {
          where: () => chain,
          execute: async () => [],
        };
        return chain;
      },
    }),
    deleteFrom: () => {
      const chain: Record<string, unknown> = {
        where: () => chain,
        execute: async () => [],
      };
      return chain;
    },
  };
  mocks.transaction.mockReturnValue({
    execute: async (callback: (tx: typeof trx) => unknown) => callback(trx),
  });
  return { writes };
}

function panel(widthCm: number, over: Record<string, unknown> = {}) {
  return {
    id: PANEL_ID,
    position: 0,
    category_id: AIR_ID,
    colour_id: COLOUR_ID,
    width_cm: widthCm,
    height_cm: 100,
    has_window: true,
    draw: "Single Left",
    opening_type: "window",
    is_l_shape: false,
    ...over,
  };
}

function editInput(widthCm: number, isDraft: boolean) {
  return {
    customer: { name: "Test Customer", mobile: "9123 4567" },
    order: {
      site_address: isDraft ? "" : "12 Lynwood Grove, Singapore 358172",
      is_draft: isDraft,
    },
    rooms: [
      {
        id: ROOM_ID,
        type: "Living Room",
        label: "Living",
        position: 0,
        panels: [panel(widthCm)],
      },
    ],
  };
}

function createInputFor(panelRow: Record<string, unknown>) {
  return {
    customer: { name: "Test Customer", mobile: "9123 4567" },
    order: {
      site_address: "12 Lynwood Grove, Singapore 358172",
      is_draft: false,
    },
    rooms: [
      {
        type: "Living Room",
        label: "Living",
        position: 0,
        panels: [panelRow],
      },
    ],
  };
}

function savedPanel(widthCm: number, exempt: boolean) {
  return {
    id: PANEL_ID,
    position: 0,
    category_id: AIR_ID,
    width_cm: widthCm,
    draw: "Single Left",
    split_left_cm: null,
    split_right_cm: null,
    opening_type: "window",
    is_l_shape: false,
    draw_rules_exempt: exempt,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadActiveMeshSystemBands.mockResolvedValue(BANDS);
  mocks.loadMeshDrawRules.mockResolvedValue(RULES);
  mocks.redirect.mockImplementation(() => {
    throw new Error("NEXT_REDIRECT");
  });
  setupTransaction();
});

describe("mesh order draw-rule enforcement", () => {
  it("saves a draft containing a blocked panel, with no grandfather exemption", async () => {
    const { writes } = setupTransaction();
    const result = await createMeshOrderDraft(
      {
        customer: { name: "Test Customer" },
        order: {},
        rooms: [
          {
            type: "Living Room",
            label: "Living",
            position: 0,
            panels: [panel(151, { id: undefined })],
          },
        ],
      },
      true,
    );

    if ("refused" in result) throw new Error(result.error);
    expect(result.orderId).toBe(ORDER_ID);
    expect(mocks.loadMeshDrawRules).not.toHaveBeenCalled();
    const panelInsert = writes.find(
      (write) => write.kind === "insert" && write.table === "mesh_panels",
    );
    expect(panelInsert?.values).toMatchObject({
      width_cm: 151,
      draw_rules_exempt: false,
    });
  });

  it("saves a vendor-decides MaxGuard panel beyond the track-system bands", async () => {
    const { writes } = setupTransaction();

    await expect(
      createMeshOrder(
        createInputFor(panel(800, {
          id: undefined,
          category_id: MAX_ID,
          draw: "Double",
        })),
        true,
      ),
    ).resolves.toEqual({ orderId: ORDER_ID, roomIds: [ROOM_ID] });

    const panelInsert = writes.find(
      (write) => write.kind === "insert" && write.table === "mesh_panels",
    );
    expect(panelInsert?.values).toMatchObject({
      category_id: MAX_ID,
      width_cm: 800,
      draw_rules_exempt: false,
    });
  });

  it("blocks a template-copied grandfathered shape because the copy is a new non-exempt panel", async () => {
    const { writes } = setupTransaction();

    await expect(
      createMeshOrder(
        createInputFor(panel(239.6, { id: undefined })),
        true,
      ),
    ).rejects.toThrow("AirGuard single draw is max 1.5 m — this is 2.40 m.");
    expect(writes).toEqual([]);
  });

  it("refuses to submit a post-migration draft whose unchanged panel is not exempt", async () => {
    const { writes } = setupTransaction({
      savedPanels: [savedPanel(151, false)],
    });

    await expect(
      updateMeshOrder(ORDER_ID, editInput(151, false), true),
    ).rejects.toThrow("AirGuard single draw is max 1.5 m — this is 1.51 m.");
    expect(writes).toEqual([]);
  });

  it("rejects a blocked panel when payload draft=true is written over a saved non-draft order", async () => {
    const { writes } = setupTransaction({
      savedPanels: [savedPanel(151, false)],
      order: {
        id: ORDER_ID,
        customer_id: "customer",
        consultant_id: "operator",
        product_line: "mesh",
        current_status: "order_recorded",
        is_draft: false,
        appointment_id: null,
        lead_id: null,
      },
    });

    await expect(
      updateMeshOrder(ORDER_ID, editInput(151, true), true),
    ).rejects.toThrow("AirGuard single draw is max 1.5 m — this is 1.51 m.");
    expect(writes).toEqual([]);
  });

  it("re-saves an unchanged exempt grandfathered panel and preserves the exemption", async () => {
    const { writes } = setupTransaction({
      savedPanels: [savedPanel(239.6, true)],
    });

    await expect(
      updateMeshOrder(ORDER_ID, editInput(239.6, false), true),
    ).resolves.toEqual({ roomIds: [ROOM_ID] });
    expect(mocks.finaliseDraftJobLead).toHaveBeenCalledWith(expect.anything(), ORDER_ID, expect.objectContaining({ productLine: "mesh" }));

    const panelUpdate = writes.find(
      (write) => write.kind === "update" && write.table === "mesh_panels",
    );
    expect(panelUpdate?.values).toMatchObject({
      width_cm: 239.6,
      draw_rules_exempt: true,
    });
    expect(mocks.completeAppointmentForOrder).toHaveBeenCalled();
  });

  it("keeps the exemption when only the panel's window name changes", async () => {
    // The name is a display label, not a rule-shape field: naming or renaming
    // a grandfathered panel must not revoke its exemption and block the save.
    const { writes } = setupTransaction({
      savedPanels: [savedPanel(239.6, true)],
    });
    const base = editInput(239.6, false);
    const input = {
      ...base,
      rooms: [
        {
          ...base.rooms[0],
          panels: [{ ...base.rooms[0].panels[0], label: "Window 2 (bigger window)" }],
        },
      ],
    };

    await expect(
      updateMeshOrder(ORDER_ID, input, true),
    ).resolves.toEqual({ roomIds: [ROOM_ID] });

    const panelUpdate = writes.find(
      (write) => write.kind === "update" && write.table === "mesh_panels",
    );
    expect(panelUpdate?.values).toMatchObject({
      label: "Window 2 (bigger window)",
      width_cm: 239.6,
      draw_rules_exempt: true,
    });
  });

  it("revokes the exemption when even a grandfathered width changes, then blocks the submit", async () => {
    const { writes } = setupTransaction({
      savedPanels: [savedPanel(239.6, true)],
    });

    await expect(
      updateMeshOrder(ORDER_ID, editInput(240, false), true),
    ).rejects.toThrow("AirGuard single draw is max 1.5 m — this is 2.40 m.");
    expect(writes).toEqual([]);
  });

  it("keeps draft saves unblocked even after the exemption has been revoked", async () => {
    setupTransaction({
      savedPanels: [savedPanel(239.6, true)],
    });

    await expect(
      updateMeshOrder(ORDER_ID, editInput(240, true), true),
    ).resolves.toEqual({ roomIds: [ROOM_ID] });
  });
});
