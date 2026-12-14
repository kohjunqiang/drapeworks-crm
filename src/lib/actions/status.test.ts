import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  loadCommercialSnapshot: vi.fn(),
  requireRole: vi.fn(),
  revalidatePath: vi.fn(),
  load: vi.fn(),
  ensureZohoInvoiceForOrder: vi.fn(),
  requireSession: vi.fn(),
  prepareInvoiceDepositReview: vi.fn(),
  // The order row the Phase 18 deposit gate reads before any Zoho call.
  depositOrder: undefined as Record<string, unknown> | undefined,
}));
vi.mock("@/lib/quotations/commercial-store", () => ({ loadCommercialSnapshot: mocks.loadCommercialSnapshot }));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidatePath }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: mocks.requireRole, requireSession: mocks.requireSession }));
vi.mock("@/lib/db/kysely", () => ({ db: {
  transaction: mocks.transaction,
  selectFrom: () => {
    const chain: Record<string, unknown> = {};
    chain.select = () => chain;
    chain.where = () => chain;
    chain.executeTakeFirst = async () => mocks.depositOrder;
    return chain;
  },
} }));
vi.mock("@/lib/invoices/service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/invoices/service")>()),
  prepareInvoiceDepositReview: mocks.prepareInvoiceDepositReview,
}));
vi.mock("@/lib/actions/quotations", () => ({ ensureZohoInvoiceForOrder: mocks.ensureZohoInvoiceForOrder }));
vi.mock("@/lib/logistics/load", () => ({ loadOrderShipmentState: mocks.load }));

import { addStatusNote, advanceOrderStatus, advanceOrderStatusUi, revertOrderStatus } from "./status";

const orderId = "a31fd642-0fe2-4066-9762-880b0e023471";

type RawShipmentRow = {
  not_needed: boolean;
  overseas_freight_number: string | null;
  arrived_checked_at: Date | null;
};

function setupOrder(
  currentStatus = "installation_completed",
  opts: { shipments?: RawShipmentRow[]; booking?: boolean; quotation?: Record<string, unknown> | null; total?: number; deposit?: number; paymentLedger?: { payment_state: string | null; claim_token: string | null; claim_kind: string | null }; declinedAt?: Date | null } = {},
) {
  const state = { status: currentStatus };
  const values = vi.fn();
  const lockedTables: string[] = [];
  const shipmentWrites: {
    value: Record<string, unknown>;
    set: Record<string, unknown>;
  }[] = [];
  const trx = {
    selectFrom: (table: string) => {
      const chain: Record<string, unknown> = {
        select: () => chain,
        where: () => chain,
        forUpdate: () => {
          lockedTables.push(table);
          return chain;
        },
        executeTakeFirst: async () => undefined,
        execute: async () => [],
      };
      if (table === "orders") {
        chain.executeTakeFirst = async () => ({
          current_status: state.status,
          price_quoted_cents: opts.total ?? 473000, deposit_cents: opts.deposit ?? 236500,
          is_draft: false,
          declined_at: opts.declinedAt ?? null,
          stage: opts.declinedAt ? "declined" : ["order_recorded", "quotation_sent"].includes(state.status) ? "quote" : "order",
          appointment_id: null,
          lead_id: null,
        });
      } else if (table === "order_invoice_ledger") {
        chain.executeTakeFirst = async () => opts.paymentLedger ?? undefined;
      } else if (table === "order_quotations") {
        chain.executeTakeFirst = async () => opts.quotation ?? undefined;
      } else if (table === "order_shipments") {
        chain.execute = async () => opts.shipments ?? [];
      } else if (table === "fulfilment_arrangements") {
        chain.executeTakeFirst = async () =>
          opts.booking ? { id: "arr-1" } : undefined;
      }
      return chain;
    },
    insertInto: vi.fn((table: string) => ({
      values: (value: { status?: string } & Record<string, unknown>) => {
        values(value);
        if (table === "order_status_events" && value.status) {
          state.status = value.status;
        }
        return {
          execute: async () => [],
          onConflict: (
            callback: (conflict: {
              columns: () => {
                doUpdateSet: (set: Record<string, unknown>) => unknown;
              };
            }) => unknown,
          ) => {
            callback({
              columns: () => ({
                doUpdateSet: (set: Record<string, unknown>) => {
                  shipmentWrites.push({ value, set });
                  return {};
                },
              }),
            });
            return { execute: async () => [] };
          },
        };
      },
    })),
  };
  mocks.transaction.mockReturnValue({ execute: async (callback: (tx: typeof trx) => unknown) => callback(trx) });
  return { values, shipmentWrites, state, trx, lockedTables };
}

const arrivedShipment: RawShipmentRow = {
  not_needed: false,
  overseas_freight_number: "FR-1",
  arrived_checked_at: new Date("2026-09-15T00:00:00Z"),
};

const arrivedShipmentState = {
  categories: ["standard_tracks"],
  shipments: [{
    category: "standard_tracks",
    notNeeded: false,
    localDeliveryNumber: null,
    overseasFreightNumber: "FR-1",
    overseasFreightAssignedAt: null,
    arrivedCheckedAt: new Date("2026-09-15T00:00:00Z"),
    arrivalNote: null,
    legacyLocalDeliveryNumber: null,
    legacyOverseasFreightNumber: null,
    source: "derived",
    updatedAt: new Date("2026-09-15T00:00:00Z"),
  }],
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadCommercialSnapshot.mockResolvedValue({ state: "synced", synced_fingerprint: "commercial-fingerprint", invoice_id: "inv-1" });
  mocks.requireRole.mockResolvedValue({ user: { id: "ops-user" }, profile: { role: "ops" } });
});

describe("order completion payment confirmation", () => {
  it("marks installation completed without requesting payment confirmation", async () => {
    const { values } = setupOrder("fulfilment");
    await advanceOrderStatus({ orderId, expectedStatus: "fulfilment" });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ status: "installation_completed", note: null }));
  });

  it.each([undefined, false, "true", 1])("rejects completion with confirmation %s", async (confirmation) => {
    const { trx } = setupOrder();
    await expect(advanceOrderStatus({ orderId, expectedStatus: "installation_completed", balanceReceivedConfirmed: confirmation })).rejects.toThrow();
    expect(trx.insertInto).not.toHaveBeenCalled();
  });

  it("records explicit receipt confirmation and the operator in the completion event", async () => {
    const { values } = setupOrder();
    await advanceOrderStatus({ orderId, expectedStatus: "installation_completed", balanceReceivedConfirmed: true, note: " Paid by PayNow " });
    expect(values).toHaveBeenCalledWith({
      order_id: orderId,
      status: "completed",
      note: "Confirmed remaining balance received in full.\n\nPaid by PayNow",
      created_by: "ops-user",
    });
    expect(mocks.revalidatePath).toHaveBeenCalledWith(`/orders/${orderId}`);
  });

  it("preserves confirmation when no optional note was supplied", async () => {
    const { values } = setupOrder();
    await advanceOrderStatus({ orderId, expectedStatus: "installation_completed", balanceReceivedConfirmed: true });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ note: "Confirmed remaining balance received in full." }));
  });

  it("still rejects stale submissions even with receipt confirmation", async () => {
    const { trx } = setupOrder("completed");
    await expect(advanceOrderStatus({ orderId, expectedStatus: "installation_completed", balanceReceivedConfirmed: true })).rejects.toThrow("already changed");
    expect(trx.insertInto).not.toHaveBeenCalled();
  });

  it("does not require final payment at earlier stages", async () => {
    const { values } = setupOrder("deposit_received");
    await advanceOrderStatus({ orderId, expectedStatus: "deposit_received" });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ status: "po_ready", note: null }));
  });
});

describe("deposit payment in-flight guard", () => {
  it.each([
    ["a held payment claim", { payment_state: "idle", claim_token: "claim-1", claim_kind: "payment" }],
    ["a pending payment", { payment_state: "pending", claim_token: null, claim_kind: null }],
    ["an uncertain payment", { payment_state: "uncertain", claim_token: null, claim_kind: null }],
  ])("rejects advancing out of deposit_received with %s", async (_label, paymentLedger) => {
    const { trx, lockedTables } = setupOrder("deposit_received", { paymentLedger });

    await expect(advanceOrderStatus({ orderId, expectedStatus: "deposit_received" })).rejects.toThrow("Open the invoice workspace and reconcile the payment first.");
    expect(trx.insertInto).not.toHaveBeenCalled();
    expect(lockedTables).toEqual(["orders", "order_invoice_ledger"]);
  });

  it.each([
    ["an idle payment", { payment_state: "idle", claim_token: null, claim_kind: null }],
    ["a linked payment", { payment_state: "linked", claim_token: null, claim_kind: null }],
    ["an invoice-only claim", { payment_state: "idle", claim_token: "claim-1", claim_kind: "create" }],
  ])("advances out of deposit_received with %s", async (_label, paymentLedger) => {
    const { values } = setupOrder("deposit_received", { paymentLedger });

    await advanceOrderStatus({ orderId, expectedStatus: "deposit_received" });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ status: "po_ready" }));
  });
});

describe("arrival catch-up during a manual advance", () => {
  it("walks the remaining milestones when the manifest already arrived", async () => {
    mocks.load.mockResolvedValue(arrivedShipmentState);
    const { values } = setupOrder("sent_to_vendor", { shipments: [arrivedShipment] });
    await advanceOrderStatus({ orderId, expectedStatus: "sent_to_vendor" });
    const statuses = values.mock.calls.map(([value]) => (value as { status?: string }).status);
    expect(statuses).toEqual(["sent_logistic", "shipping_sg", "delivered_checked"]);
    expect(values).toHaveBeenLastCalledWith(expect.objectContaining({
      status: "delivered_checked",
      note: "Auto-reconciled: every required shipment arrived and checked.",
      created_by: "ops-user",
    }));
  });

  it("continues to fulfilment when an installation booking is active", async () => {
    mocks.load.mockResolvedValue(arrivedShipmentState);
    const { values } = setupOrder("sent_to_vendor", { shipments: [arrivedShipment], booking: true });
    await advanceOrderStatus({ orderId, expectedStatus: "sent_to_vendor" });
    const statuses = values.mock.calls.map(([value]) => (value as { status?: string }).status);
    expect(statuses).toEqual(["sent_logistic", "shipping_sg", "delivered_checked", "fulfilment"]);
  });

  it("advances one step then catches up to shipping_sg once every shipment has freight", async () => {
    mocks.load.mockResolvedValue(arrivedShipmentState);
    const { values } = setupOrder("sent_to_vendor", {
      shipments: [{ ...arrivedShipment, arrived_checked_at: null }],
    });
    await advanceOrderStatus({ orderId, expectedStatus: "sent_to_vendor" });
    const statuses = values.mock.calls.map(([value]) => (value as { status?: string }).status);
    expect(statuses).toEqual(["sent_logistic", "shipping_sg"]);
    expect(values).toHaveBeenLastCalledWith(expect.objectContaining({
      status: "shipping_sg",
      note: "Auto-reconciled: every required shipment has an overseas freight number.",
      created_by: "ops-user",
    }));
  });
});

describe("tracking numbers on arrived shipments during a manual advance", () => {
  const arrivedCurtains = {
    category: "curtains",
    notNeeded: false,
    localDeliveryNumber: "LD-1",
    overseasFreightNumber: "FR-9",
    overseasFreightAssignedAt: new Date("2026-09-10T00:00:00Z"),
    arrivedCheckedAt: new Date("2026-09-15T00:00:00Z"),
    arrivalNote: null,
    legacyLocalDeliveryNumber: null,
    legacyOverseasFreightNumber: null,
    source: "derived",
    updatedAt: new Date("2026-09-15T00:00:00Z"),
  };
  const pendingTracks = {
    category: "standard_tracks",
    notNeeded: false,
    localDeliveryNumber: null,
    overseasFreightNumber: null,
    overseasFreightAssignedAt: null,
    arrivedCheckedAt: null,
    arrivalNote: null,
    legacyLocalDeliveryNumber: null,
    legacyOverseasFreightNumber: null,
    source: "derived",
    updatedAt: new Date("2026-09-15T00:00:00Z"),
  };
  const manifest = {
    categories: ["curtains", "standard_tracks"],
    shipments: [arrivedCurtains, pendingTracks],
  };
  const rawRows: RawShipmentRow[] = [
    {
      not_needed: false,
      overseas_freight_number: "FR-9",
      arrived_checked_at: new Date("2026-09-15T00:00:00Z"),
    },
    {
      not_needed: false,
      overseas_freight_number: null,
      arrived_checked_at: null,
    },
  ];
  const staleSubmit = (freight: string | undefined) => ({
    orderId,
    expectedStatus: "sent_logistic",
    shipmentNumbers: [
      {
        category: "curtains",
        localDeliveryNumber: "LD-1",
        overseasFreightNumber: freight,
      },
      { category: "standard_tracks", overseasFreightNumber: "FR-77" },
    ],
  });

  it.each([undefined, "FR-10"])(
    "rejects a stale freight rewrite (%s) on the arrived component and writes nothing",
    async (freight) => {
      mocks.load.mockResolvedValue(manifest);
      const { values, shipmentWrites, state } = setupOrder("sent_logistic", {
        shipments: rawRows,
      });
      await expect(advanceOrderStatus(staleSubmit(freight))).rejects.toThrow(
        /already arrived and checked.*reopen/,
      );
      expect(state.status).toBe("sent_logistic");
      expect(shipmentWrites).toEqual([]);
      expect(values).not.toHaveBeenCalled();
    },
  );

  it("rejects the advance while a required shipment still lacks a freight number", async () => {
    mocks.load.mockResolvedValue(manifest);
    const { values, shipmentWrites, state } = setupOrder("sent_logistic", {
      shipments: rawRows,
    });
    await expect(
      advanceOrderStatus({
        orderId,
        expectedStatus: "sent_logistic",
        shipmentNumbers: [
          {
            category: "curtains",
            localDeliveryNumber: "LD-1",
            overseasFreightNumber: "FR-9",
          },
          { category: "standard_tracks" },
        ],
      }),
    ).rejects.toThrow("Enter an overseas freight number for every shipment.");
    expect(state.status).toBe("sent_logistic");
    expect(shipmentWrites).toEqual([]);
    expect(values).not.toHaveBeenCalled();
  });

  it("advances when the freight-less shipment is marked not needed", async () => {
    const notNeededTracks = { ...pendingTracks, notNeeded: true };
    mocks.load.mockResolvedValue({
      categories: ["curtains", "standard_tracks"],
      shipments: [arrivedCurtains, notNeededTracks],
    });
    const { values, shipmentWrites } = setupOrder("sent_logistic", {
      shipments: [
        rawRows[0],
        { ...rawRows[1], not_needed: true },
      ],
    });
    await advanceOrderStatus({
      orderId,
      expectedStatus: "sent_logistic",
      shipmentNumbers: [
        {
          category: "curtains",
          localDeliveryNumber: "LD-1",
          overseasFreightNumber: "FR-9",
        },
        { category: "standard_tracks" },
      ],
    });
    expect(shipmentWrites).toEqual([]);
    const statuses = values.mock.calls
      .map(([value]) => (value as { status?: string }).status)
      .filter(Boolean);
    expect(statuses[0]).toBe("shipping_sg");
  });

  it("accepts the unchanged freight number and still writes the pending component", async () => {
    mocks.load.mockResolvedValue(manifest);
    const { values, shipmentWrites } = setupOrder("sent_logistic", {
      shipments: rawRows,
    });
    await advanceOrderStatus(staleSubmit("FR-9"));
    expect(shipmentWrites.map((write) => write.value.category)).toEqual([
      "standard_tracks",
    ]);
    expect(shipmentWrites[0].set.overseas_freight_number).toBe("FR-77");
    const statuses = values.mock.calls
      .map(([value]) => (value as { status?: string }).status)
      .filter(Boolean);
    expect(statuses).toEqual(["shipping_sg"]);
  });

  it("guards the local handoff at sent_to_vendor the same way", async () => {
    mocks.load.mockResolvedValue(manifest);
    const { values, shipmentWrites, state } = setupOrder("sent_to_vendor", {
      shipments: rawRows,
    });
    await expect(
      advanceOrderStatus({
        orderId,
        expectedStatus: "sent_to_vendor",
        shipmentNumbers: [
          { category: "curtains", localDeliveryNumber: "LD-2" },
          { category: "standard_tracks" },
        ],
      }),
    ).rejects.toThrow(/already arrived and checked.*reopen/);
    expect(state.status).toBe("sent_to_vendor");
    expect(shipmentWrites).toEqual([]);
    expect(values).not.toHaveBeenCalled();
  });

  it("advances the local handoff when the arrived numbers are unchanged", async () => {
    mocks.load.mockResolvedValue(manifest);
    const { values, shipmentWrites } = setupOrder("sent_to_vendor", {
      shipments: rawRows,
    });
    await advanceOrderStatus({
      orderId,
      expectedStatus: "sent_to_vendor",
      shipmentNumbers: [
        { category: "curtains", localDeliveryNumber: "LD-1" },
        { category: "standard_tracks" },
      ],
    });
    expect(shipmentWrites).toEqual([]);
    const statuses = values.mock.calls
      .map(([value]) => (value as { status?: string }).status)
      .filter(Boolean);
    expect(statuses).toEqual(["sent_logistic"]);
  });
});

describe("retired generic deposit transition", () => {
  it("requires the invoice-owned verified flow and never touches estimates", async () => {
    const result=await advanceOrderStatusUi({orderId,expectedStatus:"quotation_sent"});
    expect(result).toEqual({ok:false,error:"Verify the current order invoice and deposit in the invoice workspace."});
    expect(mocks.ensureZohoInvoiceForOrder).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});

// Phase 18 §C / E1: ops never see a quote, and recording the deposit that
// turns a quote into an order is admin-only — checked before the invoice
// review reads Zoho.
describe("quote visibility and the admin-only deposit", () => {
  const depositInput = { orderId, expectedStatus: "quotation_sent", invoiceReviewedDeposit: true, invoiceFingerprint: "fp-1" };
  const quoteRow = (declined_at: Date | null = null) => ({ current_status: "quotation_sent", declined_at, stage: declined_at ? "declined" : "quote" });

  beforeEach(() => {
    mocks.prepareInvoiceDepositReview.mockRejectedValue(new Error("stop after the gate"));
  });

  it("refuses an ops deposit on a quote as not found, before any Zoho read", async () => {
    mocks.depositOrder = quoteRow();
    await expect(advanceOrderStatusUi(depositInput)).resolves.toEqual({ ok: false, error: "Order not found" });
    expect(mocks.prepareInvoiceDepositReview).not.toHaveBeenCalled();
    expect(mocks.ensureZohoInvoiceForOrder).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("refuses a deposit on a declined quote even for an admin", async () => {
    mocks.requireRole.mockResolvedValue({ user: { id: "admin-user" }, profile: { role: "admin" } });
    mocks.depositOrder = quoteRow(new Date("2026-12-10T00:00:00Z"));
    await expect(advanceOrderStatusUi(depositInput)).resolves.toEqual({
      ok: false, error: "This quote is declined. An admin can un-decline it before it changes again.",
    });
    expect(mocks.prepareInvoiceDepositReview).not.toHaveBeenCalled();
  });

  it("lets an admin through the gate to the invoice review", async () => {
    mocks.requireRole.mockResolvedValue({ user: { id: "admin-user" }, profile: { role: "admin" } });
    mocks.depositOrder = quoteRow();
    await expect(advanceOrderStatus(depositInput)).rejects.toThrow("stop after the gate");
    expect(mocks.prepareInvoiceDepositReview).toHaveBeenCalledOnce();
  });

  it("E-N3: refuses to revert a declined quote (Un-decline is the only way back)", async () => {
    mocks.requireRole.mockResolvedValue({ user: { id: "admin-user" }, profile: { role: "admin" } });
    const { values } = setupOrder("quotation_sent", { declinedAt: new Date("2026-12-10T00:00:00Z") });
    await expect(revertOrderStatus({ orderId, expectedStatus: "quotation_sent", reason: "Sent by mistake" }))
      .rejects.toThrow("This quote is declined. An admin can un-decline it before it changes again.");
    expect(values).not.toHaveBeenCalled();
  });

  it("hides a quote from ops when adding a status note", async () => {
    const { values } = setupOrder("quotation_sent");
    mocks.requireSession.mockResolvedValue({ user: { id: "ops-user" }, profile: { role: "ops" } });
    await expect(addStatusNote({ orderId, note: "Called the customer" })).rejects.toThrow("Order not found");
    expect(values).not.toHaveBeenCalled();
  });

  it("still lets ops note an Order", async () => {
    const { values } = setupOrder("deposit_received");
    mocks.requireSession.mockResolvedValue({ user: { id: "ops-user" }, profile: { role: "ops" } });
    await addStatusNote({ orderId, note: "Called the customer" });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ note: "Called the customer" }));
  });
});
