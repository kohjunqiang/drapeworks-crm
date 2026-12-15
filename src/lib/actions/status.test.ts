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
  assertInvoiceDepositReview: vi.fn(),
  sqlStatements: [] as { text: string; values: unknown[]; executor: unknown }[],
  sqlRows: vi.fn(),
  loadIsLegacyOrder: vi.fn(),
  loadOrderMoney: vi.fn(),
  // The order row the Phase 18 deposit gate reads before any Zoho call.
  depositOrder: undefined as Record<string, unknown> | undefined,
}));
vi.mock("@/lib/quotations/commercial-store", () => ({ loadCommercialSnapshot: mocks.loadCommercialSnapshot }));
vi.mock("server-only", () => ({}));
vi.mock("kysely", async (importOriginal) => {
  const actual = await importOriginal<typeof import("kysely")>();
  return {
    ...actual,
    sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({
      execute: async (executor: unknown) => {
        const text = strings.join("?");
        mocks.sqlStatements.push({ text, values, executor });
        return { rows: mocks.sqlRows(text, values) ?? [] };
      },
    }),
  };
});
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
vi.mock("@/lib/invoices/service", () => ({
  prepareInvoiceDepositReview: mocks.prepareInvoiceDepositReview,
  assertInvoiceDepositReview: mocks.assertInvoiceDepositReview,
}));
vi.mock("@/lib/payments/legacy", () => ({ loadIsLegacyOrder: mocks.loadIsLegacyOrder }));
vi.mock("@/lib/payments/money", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/payments/money")>()),
  loadOrderMoney: mocks.loadOrderMoney,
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
  opts: { shipments?: RawShipmentRow[]; booking?: boolean; quotation?: Record<string, unknown> | null; total?: number; deposit?: number; paymentLedger?: { payment_state: string | null; claim_token: string | null; claim_kind: string | null }; declinedAt?: Date | null; insertError?: unknown; insertErrorStatus?: string; productLine?: "curtain" | "blind" | "mesh"; meshPoEnabled?: boolean; leadId?: string | null; leadCycle?: number | null; currentLeadCycle?: number } = {},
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
          product_line: opts.productLine ?? "curtain",
          mesh_po_enabled: opts.meshPoEnabled ?? false,
          appointment_id: null,
          lead_id: opts.leadId ?? null,
          lead_cycle: opts.leadId ? (opts.leadCycle ?? 1) : null,
        });
      } else if (table === "leads") {
        chain.executeTakeFirst = async () =>
          opts.currentLeadCycle == null ? undefined : { cycle: opts.currentLeadCycle };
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
          execute: async () => {
            if (
              table === "order_status_events"
              && opts.insertError
              && value.status === (opts.insertErrorStatus ?? "completed")
            ) {
              throw opts.insertError;
            }
            return [];
          },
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
  mocks.sqlStatements.length = 0;
  mocks.depositOrder = undefined;
  mocks.assertInvoiceDepositReview.mockResolvedValue(undefined);
  mocks.loadCommercialSnapshot.mockResolvedValue({ state: "synced", synced_fingerprint: "commercial-fingerprint", invoice_id: "inv-1" });
  mocks.requireRole.mockResolvedValue({ user: { id: "ops-user" }, profile: { role: "ops" } });
  mocks.sqlRows.mockReturnValue([]);
  mocks.loadIsLegacyOrder.mockResolvedValue(false);
  mocks.loadOrderMoney.mockResolvedValue({ inFlight: false, outstandingCents: 0 });
});

describe("order completion payment gate", () => {
  it("marks installation completed without a payment gate", async () => {
    const { values } = setupOrder("fulfilment");
    await advanceOrderStatus({ orderId, expectedStatus: "fulfilment" });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ status: "installation_completed", note: null }));
  });

  it.each([true, false])("ignores the old confirmation checkbox (%s) on a non-legacy order", async (confirmation) => {
    const { values } = setupOrder();
    await advanceOrderStatus({ orderId, expectedStatus: "installation_completed", balanceReceivedConfirmed: confirmation, note: " Paid by PayNow " });
    expect(values).toHaveBeenCalledWith({
      order_id: orderId,
      status: "completed",
      note: "Paid by PayNow",
      created_by: "ops-user",
    });
  });

  it("does not write the old magic note when no operator note was supplied", async () => {
    const { values } = setupOrder();
    await advanceOrderStatus({ orderId, expectedStatus: "installation_completed" });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ status: "completed", note: null }));
    expect(mocks.revalidatePath).toHaveBeenCalledWith(`/orders/${orderId}`);
  });

  it("refuses completion with outstanding money using the ops wording", async () => {
    mocks.loadOrderMoney.mockResolvedValue({ inFlight: false, outstandingCents: 123_400 });
    const { trx } = setupOrder();
    await expect(advanceOrderStatus({ orderId, expectedStatus: "installation_completed" }))
      .rejects.toThrow("S$1,234 outstanding — an admin must record the balance before completion.");
    expect(trx.insertInto).not.toHaveBeenCalled();
  });

  it("refuses completion with outstanding money using the admin wording", async () => {
    mocks.requireRole.mockResolvedValue({ user: { id: "admin-user" }, profile: { role: "admin" } });
    mocks.loadOrderMoney.mockResolvedValue({ inFlight: false, outstandingCents: 123_400 });
    const { trx } = setupOrder();
    await expect(advanceOrderStatus({ orderId, expectedStatus: "installation_completed" }))
      .rejects.toThrow("S$1,234 outstanding. Record the balance or a settlement first.");
    expect(trx.insertInto).not.toHaveBeenCalled();
  });

  it.each([
    ["ops", "ops-user", "S$1,234 outstanding — an admin must record the balance before completion."],
    ["admin", "admin-user", "S$1,234 outstanding. Record the balance or a settlement first."],
  ])("returns the %s completion wording when the database guard refuses", async (role, userId, expected) => {
    mocks.requireRole.mockResolvedValue({ user: { id: userId }, profile: { role } });
    const insertError = Object.assign(
      new Error("payment_outstanding: outstanding_cents=123400, payment_in_flight=false"),
      { code: "P18CP" },
    );
    setupOrder("installation_completed", { insertError });

    await expect(advanceOrderStatusUi({ orderId, expectedStatus: "installation_completed" }))
      .resolves.toEqual({ ok: false, error: expected });
  });

  it("returns the in-flight wording when the database guard reports an unconfirmed payment", async () => {
    const insertError = Object.assign(
      new Error("payment_outstanding: outstanding_cents=0, payment_in_flight=true"),
      { code: "P18CP" },
    );
    setupOrder("installation_completed", { insertError });

    await expect(advanceOrderStatusUi({ orderId, expectedStatus: "installation_completed" }))
      .resolves.toEqual({
        ok: false,
        error: "A payment is still being confirmed with Zoho. An admin must finish it before this order can be completed.",
      });
  });

  it("refuses completion while a payment is in flight", async () => {
    mocks.loadOrderMoney.mockResolvedValue({ inFlight: true, outstandingCents: 0 });
    const { trx } = setupOrder();
    await expect(advanceOrderStatus({ orderId, expectedStatus: "installation_completed" }))
      .rejects.toThrow("A payment is still being confirmed with Zoho. An admin must finish it before this order can be completed.");
    expect(trx.insertInto).not.toHaveBeenCalled();
  });

  it("refuses completion when the invoice total differs even after payments cover it", async () => {
    mocks.loadOrderMoney.mockResolvedValue({
      inFlight: false,
      outstandingCents: 0,
      invoiceMismatch: true,
      invoicedCents: 500000,
      quotedCents: 473000,
      basisCents: 500000,
    });
    const { trx } = setupOrder();
    await expect(advanceOrderStatus({ orderId, expectedStatus: "installation_completed" }))
      .rejects.toThrow("The Zoho invoice is S$5,000 but the order price is S$4,730. Reconcile them before completing this order.");
    expect(trx.insertInto).not.toHaveBeenCalled();
  });

  it("returns the reconciliation wording when the database guard reports a mismatched invoice", async () => {
    const insertError = Object.assign(
      new Error("invoice_total_mismatch: invoiced_cents=500000, quoted_cents=473000"),
      { code: "P18CP" },
    );
    setupOrder("installation_completed", { insertError });

    await expect(advanceOrderStatusUi({ orderId, expectedStatus: "installation_completed" }))
      .resolves.toEqual({
        ok: false,
        error: "The Zoho invoice is S$5,000 but the order price is S$4,730. Reconcile them before completing this order.",
      });
  });

  it("completes a reconciled overpaid order", async () => {
    mocks.loadOrderMoney.mockResolvedValue({ inFlight: false, outstandingCents: -2500, invoiceMismatch: false });
    const { values } = setupOrder();
    await advanceOrderStatus({ orderId, expectedStatus: "installation_completed" });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ status: "completed" }));
  });

  it("fails closed when completion money cannot be loaded", async () => {
    mocks.loadOrderMoney.mockResolvedValue(null);
    const { trx } = setupOrder();
    await expect(advanceOrderStatus({ orderId, expectedStatus: "installation_completed" }))
      .rejects.toThrow("Order payment details are unavailable. Refresh.");
    expect(trx.insertInto).not.toHaveBeenCalled();
  });

  it("legacy orders still require the checkbox and are not gated on outstanding money", async () => {
    mocks.loadIsLegacyOrder.mockResolvedValue(true);
    mocks.loadOrderMoney.mockResolvedValue({ inFlight: false, outstandingCents: 123_400 });
    const { trx } = setupOrder();
    await expect(advanceOrderStatus({ orderId, expectedStatus: "installation_completed" }))
      .rejects.toThrow("Confirm that the remaining balance has been received before completing this order.");
    expect(mocks.loadOrderMoney).not.toHaveBeenCalled();
    expect(trx.insertInto).not.toHaveBeenCalled();
  });

  it("legacy orders keep the confirmation note when the checkbox is ticked", async () => {
    mocks.loadIsLegacyOrder.mockResolvedValue(true);
    mocks.loadOrderMoney.mockResolvedValue({ inFlight: false, outstandingCents: 123_400 });
    const { values } = setupOrder();
    await advanceOrderStatus({ orderId, expectedStatus: "installation_completed", balanceReceivedConfirmed: true, note: " Paid by PayNow " });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({
      status: "completed",
      note: "Confirmed remaining balance received in full.\n\nPaid by PayNow",
    }));
  });

  it("still rejects stale submissions", async () => {
    const { trx } = setupOrder("completed");
    await expect(advanceOrderStatus({ orderId, expectedStatus: "installation_completed" })).rejects.toThrow("already changed");
    expect(trx.insertInto).not.toHaveBeenCalled();
  });

  it("does not require final payment at earlier stages", async () => {
    const { values } = setupOrder("deposit_received");
    await advanceOrderStatus({ orderId, expectedStatus: "deposit_received" });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ status: "po_ready", note: null }));
  });
});

describe("flagged mesh manufacture transitions", () => {
  const flaggedMesh = { productLine: "mesh" as const, meshPoEnabled: true };

  it.each(["deposit_received", "po_ready"] as const)(
    "rejects the generic advance out of %s under the order lock",
    async (expectedStatus) => {
      const { trx, lockedTables } = setupOrder(expectedStatus, flaggedMesh);

      await expect(advanceOrderStatus({ orderId, expectedStatus }))
        .rejects.toThrow(/manufacturing workspace/i);

      expect(lockedTables[0]).toBe("orders");
      expect(trx.insertInto).not.toHaveBeenCalled();
    },
  );

  it("returns the same refusal through the UI wrapper", async () => {
    setupOrder("po_ready", flaggedMesh);

    await expect(advanceOrderStatusUi({ orderId, expectedStatus: "po_ready" }))
      .resolves.toEqual({
        ok: false,
        error: expect.stringMatching(/manufacturing workspace/i),
      });
  });

  it("keeps the generic advance for an unflagged mesh order", async () => {
    const { values } = setupOrder("deposit_received", {
      productLine: "mesh",
      meshPoEnabled: false,
    });

    await advanceOrderStatus({ orderId, expectedStatus: "deposit_received" });

    expect(values).toHaveBeenCalledWith(expect.objectContaining({ status: "po_ready" }));
  });

  it("leaves a flagged mesh order's later transitions unchanged", async () => {
    const { values } = setupOrder("fulfilment", flaggedMesh);

    await advanceOrderStatus({ orderId, expectedStatus: "fulfilment" });

    expect(values).toHaveBeenCalledWith(expect.objectContaining({ status: "installation_completed" }));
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

describe("revert below deposit received payment guard", () => {
  beforeEach(() => {
    mocks.requireRole.mockResolvedValue({ user: { id: "admin-user" }, profile: { role: "admin" } });
  });

  it("locks the order first and refuses while any payment row is live", async () => {
    mocks.sqlRows.mockImplementation((text: string) => text.includes("select exists(") && text.includes("public.order_payments")
      ? [{ has_live_payment: true }]
      : []);
    const { values, lockedTables } = setupOrder("deposit_received");

    await expect(revertOrderStatus({ orderId, expectedStatus: "deposit_received", reason: "Deposit recorded twice" }))
      .resolves.toEqual({ ok: false, error: "Void the recorded payments before reverting below Deposit Received." });
    expect(lockedTables[0]).toBe("orders");
    expect(values).not.toHaveBeenCalled();
  });

  it("allows the revert when every payment row is voided or released", async () => {
    mocks.sqlRows.mockImplementation((text: string) => text.includes("select exists(") && text.includes("public.order_payments")
      ? [{ has_live_payment: false }]
      : []);
    const { values } = setupOrder("deposit_received");

    await expect(revertOrderStatus({ orderId, expectedStatus: "deposit_received", reason: "Deposit recorded twice" }))
      .resolves.toEqual({ ok: true });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({
      status: "quotation_sent",
      note: "[REVERTED] Deposit recorded twice",
    }));
  });

  it("returns a validation result instead of throwing for malformed input", async () => {
    await expect(revertOrderStatus({ orderId, expectedStatus: "deposit_received", reason: "" }))
      .resolves.toEqual({ ok: false, error: "Reason required" });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each([
    ["a pending ledger payment", { payment_id: null, payment_state: "pending", claim_token: null, claim_kind: null, legacy_unresolved: false }],
    ["an uncertain ledger payment", { payment_id: null, payment_state: "uncertain", claim_token: null, claim_kind: null, legacy_unresolved: false }],
    ["a ledger claim token", { payment_id: null, payment_state: "idle", claim_token: "claim-1", claim_kind: "payment", legacy_unresolved: false }],
    ["an unresolved legacy ledger operation", { payment_id: null, payment_state: "idle", claim_token: null, claim_kind: null, legacy_unresolved: true }],
  ])("non-legacy revert keeps the ledger in-flight guard for %s", async (_label, ledger) => {
    mocks.sqlRows.mockImplementation((text: string) => {
      if (text.includes("select payment_id, payment_state, claim_token, claim_kind, legacy_unresolved")) return [ledger];
      if (text.includes("select exists(") && text.includes("public.order_payments")) return [{ has_live_payment: false }];
      return [];
    });
    const { values } = setupOrder("deposit_received");

    await expect(revertOrderStatus({ orderId, expectedStatus: "deposit_received", reason: "Deposit recorded twice" }))
      .resolves.toEqual({ ok: false, error: "This order has a pending or recorded Zoho deposit payment and cannot be reverted from Deposit Received" });
    expect(values).not.toHaveBeenCalled();
  });

  it("non-legacy revert refuses when the ledger deposit row is voided", async () => {
    mocks.sqlRows.mockImplementation((text: string) => {
      if (text.includes("select payment_id, payment_state, claim_token, claim_kind, legacy_unresolved")) {
        return [{ payment_id: "zoho-deposit-1", payment_state: "linked", claim_token: null, claim_kind: null, legacy_unresolved: false }];
      }
      if (text.includes("select voided_at") && text.includes("public.order_payments")) return [{ voided_at: new Date() }];
      if (text.includes("select exists(") && text.includes("public.order_payments")) return [{ has_live_payment: false }];
      return [];
    });
    const { values } = setupOrder("deposit_received");

    await expect(revertOrderStatus({ orderId, expectedStatus: "deposit_received", reason: "Deposit recorded twice" }))
      .resolves.toEqual({ ok: false, error: "Reconcile the Zoho deposit before reverting." });
    expect(values).not.toHaveBeenCalled();
  });

  it("legacy orders keep the old Zoho deposit guard", async () => {
    mocks.loadIsLegacyOrder.mockResolvedValue(true);
    const { values } = setupOrder("deposit_received", {
      quotation: { payment_sync_state: "pending", zoho_payment_id: null },
    });

    await expect(revertOrderStatus({ orderId, expectedStatus: "deposit_received", reason: "Deposit recorded twice" }))
      .resolves.toEqual({
        ok: false,
        error: "This order has a pending or recorded Zoho deposit payment and cannot be reverted from Deposit Received",
      });
    expect(values).not.toHaveBeenCalled();
  });

  it("legacy orders are not gated on order_payments rows", async () => {
    mocks.loadIsLegacyOrder.mockResolvedValue(true);
    mocks.sqlRows.mockImplementation((text: string) => text.includes("select exists(") && text.includes("public.order_payments")
      ? [{ has_live_payment: true }]
      : []);
    const { values } = setupOrder("deposit_received");

    await expect(revertOrderStatus({ orderId, expectedStatus: "deposit_received", reason: "Legacy deposit correction" }))
      .resolves.toEqual({ ok: true });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ status: "quotation_sent" }));
  });
});

describe("historical enquiry revert guard", () => {
  const leadId = "c593c3e2-2a93-4a9b-b88a-bb2a0abb22b9";

  beforeEach(() => {
    mocks.requireRole.mockResolvedValue({ user: { id: "admin-user" }, profile: { role: "admin" } });
    mocks.sqlRows.mockImplementation((text: string) => text.includes("select exists(") && text.includes("public.order_payments")
      ? [{ has_live_payment: false }]
      : []);
  });

  it("refuses to revert a job from an earlier enquiry below deposit with a recovery path", async () => {
    const { values, lockedTables } = setupOrder("deposit_received", {
      leadId,
      leadCycle: 1,
      currentLeadCycle: 2,
    });

    await expect(revertOrderStatus({ orderId, expectedStatus: "deposit_received", reason: "Deposit recorded twice" }))
      .resolves.toEqual({
        ok: false,
        error: "This job belongs to an earlier enquiry. Reverting it below Deposit Received would hide the quote from the active enquiry. Keep it as the historical order; if it must be reverted, ask for help carrying it into the active enquiry first.",
      });
    expect(values).not.toHaveBeenCalled();
    expect(lockedTables[0]).toBe("orders");
    expect(lockedTables).toContain("leads");
  });

  it("returns the history reason first when the earlier enquiry still has a live deposit, never advising a void", async () => {
    mocks.sqlRows.mockImplementation((text: string) => text.includes("select exists(") && text.includes("public.order_payments")
      ? [{ has_live_payment: true }]
      : []);
    const { values } = setupOrder("deposit_received", {
      leadId,
      leadCycle: 1,
      currentLeadCycle: 2,
    });

    const result = await revertOrderStatus({ orderId, expectedStatus: "deposit_received", reason: "Deposit recorded twice" });

    expect(result).toEqual({
      ok: false,
      error: "This job belongs to an earlier enquiry. Reverting it below Deposit Received would hide the quote from the active enquiry. Keep it as the historical order; if it must be reverted, ask for help carrying it into the active enquiry first.",
    });
    if (!result.ok) expect(result.error).not.toContain("Void");
    // The live receipt is preserved: no status event and no payment write.
    expect(values).not.toHaveBeenCalled();
  });

  it("still refuses a legacy job from an earlier enquiry because the quote would strand", async () => {
    mocks.loadIsLegacyOrder.mockResolvedValue(true);
    const { values } = setupOrder("deposit_received", {
      leadId,
      leadCycle: 1,
      currentLeadCycle: 3,
    });

    await expect(revertOrderStatus({ orderId, expectedStatus: "deposit_received", reason: "Legacy deposit correction" }))
      .resolves.toMatchObject({ ok: false });
    expect(values).not.toHaveBeenCalled();
  });

  it("allows the revert when the job belongs to the active enquiry cycle", async () => {
    const { values } = setupOrder("deposit_received", {
      leadId,
      leadCycle: 2,
      currentLeadCycle: 2,
    });

    await expect(revertOrderStatus({ orderId, expectedStatus: "deposit_received", reason: "Deposit recorded twice" }))
      .resolves.toEqual({ ok: true });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ status: "quotation_sent" }));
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

describe("invoice-reviewed deposit payment row", () => {
  const input = { orderId, expectedStatus: "quotation_sent", invoiceReviewedDeposit: true, invoiceFingerprint: "fp-1" };

  beforeEach(() => {
    mocks.requireRole.mockResolvedValue({ user: { id: "admin-user" }, profile: { role: "admin" } });
    mocks.depositOrder = { current_status: "quotation_sent", declined_at: null, stage: "quote" };
    mocks.prepareInvoiceDepositReview.mockResolvedValue({ review: "context" });
  });

  it("inserts the CRM-recorded deposit in the same transaction after the status event", async () => {
    const { values, trx } = setupOrder("quotation_sent", { total: 473000, deposit: 236500 });

    await advanceOrderStatus(input);

    expect(values).toHaveBeenCalledWith(expect.objectContaining({ status: "deposit_received", created_by: "admin-user" }));
    const paymentInsert = mocks.sqlStatements.find((statement) => statement.text.includes("insert into public.order_payments"));
    expect(paymentInsert).toBeDefined();
    expect(paymentInsert?.executor).toBe(trx);
    expect(paymentInsert?.text).toContain("'crm_recorded'");
    expect(paymentInsert?.text).toContain("on conflict do nothing");
    expect(paymentInsert?.text).not.toContain("on conflict (");
    expect(paymentInsert?.values).toEqual([
      orderId,
      236500,
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      null,
      "admin-user",
    ]);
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
      .resolves.toEqual({ ok: false, error: "This quote is declined. An admin can un-decline it before it changes again." });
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
