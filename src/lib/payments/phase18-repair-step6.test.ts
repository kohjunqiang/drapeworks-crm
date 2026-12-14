import { describe, expect, it } from "vitest";

import {
  CHECKBOX_BALANCE_NOTE,
  CHECKBOX_NOTE,
  classifyStep6Order,
  CRM_DEPOSIT_NOTE,
  describeStep6Row,
  formatDayMonthYear,
  formatSgd,
  resolveDepositDate,
  SETTLEMENT_NOTE,
  summarizeStep6,
  ZOHO_DEPOSIT_NOTE,
  type Step6Context,
  type Step6ExistingPayment,
  type Step6OrderFacts,
} from "../../../scripts/phase18-repair-step6";

// Instants chosen so the Singapore date differs from the UTC date: 20:00 UTC
// is 04:00 the next day in Singapore.
const DEPOSIT_AT = new Date("2026-03-01T20:00:00Z"); // SG 2026-03-02
const LATEST_DEPOSIT_AT = new Date("2026-04-10T20:00:00Z"); // SG 2026-04-11
const LEDGER_AT = new Date("2026-05-05T03:00:00Z"); // SG 2026-05-05
const CREATED_AT = new Date("2026-01-15T17:30:00Z"); // SG 2026-01-16
const UPDATED_AT = new Date("2026-07-01T02:00:00Z"); // SG 2026-07-01
const COMPLETED_AT = new Date("2026-06-20T18:00:00Z"); // SG 2026-06-21

const EMPTY: Step6Context = { takenReferences: new Set(), takenZohoPaymentIds: new Set() };

function order(overrides: Partial<Step6OrderFacts> = {}): Step6OrderFacts {
  return {
    orderId: "00000000-0000-4000-8000-000000000001",
    displayId: "DW-TEST-0001",
    status: "deposit_received",
    quotedCents: 300_000,
    depositCents: 100_000,
    invoicedCents: null,
    ledgerPaymentId: null,
    ledgerPaymentNumber: null,
    ledgerPaymentState: null,
    ledgerUpdatedAt: null,
    depositStintAt: DEPOSIT_AT,
    depositLatestAt: LATEST_DEPOSIT_AT,
    orderCreatedAt: CREATED_AT,
    orderUpdatedAt: UPDATED_AT,
    completedAt: null,
    completedNoteFirstLine: null,
    payments: [],
    ...overrides,
  };
}

const zohoLedger = {
  ledgerPaymentId: "zoho-pay-1",
  ledgerPaymentNumber: "PAY-00042",
  ledgerPaymentState: "linked",
  ledgerUpdatedAt: LEDGER_AT,
};

const completedWithCheckbox = {
  status: "completed",
  completedAt: COMPLETED_AT,
  completedNoteFirstLine: CHECKBOX_NOTE,
};

const completedWithoutNote = {
  status: "completed",
  completedAt: COMPLETED_AT,
  completedNoteFirstLine: "Installed and handed over.",
};

function payment(overrides: Partial<Step6ExistingPayment>): Step6ExistingPayment {
  return { kind: "deposit", source: "crm_recorded", state: "linked", amountCents: 100_000, voided: false, ...overrides };
}

describe("classifyStep6Order — deposits (rules 1–3)", () => {
  it("copies a linked Zoho ledger payment as a zoho deposit dated at the start of the deposit stint (SG date)", () => {
    const plan = classifyStep6Order(order(zohoLedger), EMPTY);
    expect(plan.inserts).toEqual([{
      orderId: "00000000-0000-4000-8000-000000000001",
      displayId: "DW-TEST-0001",
      kind: "deposit",
      source: "zoho",
      amountCents: 100_000,
      receivedOn: "2026-03-02",
      reference: "CRM-DW-TEST-0001-DEPOSIT",
      zohoPaymentId: "zoho-pay-1",
      zohoPaymentNumber: "PAY-00042",
      note: ZOHO_DEPOSIT_NOTE,
    }]);
    expect(plan.row).toBeNull();
    expect(plan.info).toEqual([]);
  });

  it("leaves the reference empty when another row already holds it", () => {
    const plan = classifyStep6Order(order(zohoLedger), {
      takenReferences: new Set(["CRM-DW-TEST-0001-DEPOSIT"]),
      takenZohoPaymentIds: new Set(),
    });
    expect(plan.inserts[0]).toMatchObject({ source: "zoho", reference: null });
  });

  it("does not copy a Zoho payment already recorded on another row, and says so", () => {
    const plan = classifyStep6Order(order(zohoLedger), {
      takenReferences: new Set(),
      takenZohoPaymentIds: new Set(["zoho-pay-1"]),
    });
    expect(plan.inserts).toEqual([]);
    expect(plan.info).toEqual([expect.stringMatching(/^DW-TEST-0001: manual: .*PAY-00042/)]);
  });

  it("records a CRM-only deposit without a reference when there is no ledger payment", () => {
    const plan = classifyStep6Order(order(), EMPTY);
    expect(plan.inserts).toEqual([expect.objectContaining({
      kind: "deposit",
      source: "crm_recorded",
      amountCents: 100_000,
      receivedOn: "2026-03-02",
      reference: null,
      zohoPaymentId: null,
      note: CRM_DEPOSIT_NOTE,
    })]);
  });

  it("lists an S$0 deposit as information only", () => {
    const plan = classifyStep6Order(order({ depositCents: 0 }), EMPTY);
    expect(plan.inserts).toEqual([]);
    expect(plan.row).toBeNull();
    expect(plan.zeroDeposit).toBe(true);
    expect(plan.info).toEqual(["DW-TEST-0001: no deposit recorded (S$0), nothing to copy"]);
  });

  it("does not guess while the ledger payment is still being confirmed", () => {
    const plan = classifyStep6Order(order({ ledgerPaymentState: "pending", ledgerUpdatedAt: LEDGER_AT }), EMPTY);
    expect(plan.inserts).toEqual([]);
    expect(plan.info).toEqual([expect.stringMatching(/^DW-TEST-0001: manual: .*\(pending\)/)]);
  });
});

describe("idempotency: any deposit row, voided included, blocks a new one", () => {
  it("plans nothing for an order whose deposit row an admin voided", () => {
    const plan = classifyStep6Order(order({ payments: [payment({ voided: true })] }), EMPTY);
    expect(plan.inserts).toEqual([]);
    expect(plan.row).toBeNull();
    expect(plan.info).toEqual([]);
    expect(plan.depositAlreadyRecorded).toBe(true);
  });

  it("plans nothing for a released deposit row either", () => {
    const plan = classifyStep6Order(order({ ...zohoLedger, payments: [payment({ source: "zoho", state: "released" })] }), EMPTY);
    expect(plan.inserts).toEqual([]);
  });

  it("does not recreate a checkbox balance an admin voided", () => {
    const plan = classifyStep6Order(order({
      ...completedWithCheckbox,
      payments: [
        payment({}),
        payment({ kind: "balance", source: "legacy_checkbox", amountCents: 200_000, voided: true }),
      ],
    }), EMPTY);
    expect(plan.inserts).toEqual([]);
    expect(plan.row).toBeNull();
    expect(plan.checkboxAlreadyRecorded).toBe(true);
  });

  it("keeps a decision row's fingerprint stable once its deposit has been written", () => {
    const before = classifyStep6Order(order(completedWithoutNote), EMPTY);
    const after = classifyStep6Order(order({ ...completedWithoutNote, payments: [payment({})] }), EMPTY);
    expect(before.inserts).toHaveLength(1);
    expect(after.inserts).toEqual([]);
    expect(after.row?.fingerprint).toBe(before.row?.fingerprint);
    expect(after.row?.outstandingCents).toBe(200_000);
  });

  it("re-running after execute plans zero changes", () => {
    const executed = [
      order({ ...completedWithCheckbox, payments: [payment({}), payment({ kind: "balance", source: "legacy_checkbox", amountCents: 200_000 })] }),
      order({ displayId: "DW-TEST-0002", orderId: "00000000-0000-4000-8000-000000000002", ...zohoLedger, payments: [payment({ source: "zoho" })] }),
    ];
    const plan = summarizeStep6(executed.map((facts) => classifyStep6Order(facts, EMPTY)));
    expect(plan.changes).toBe(0);
    expect(plan.header).toContain("Planned changes: 0");
  });
});

describe("classifyStep6Order — completed orders (rules 4–6)", () => {
  it("records the old checkbox balance as basis minus the deposit, dated at the completed boundary", () => {
    const plan = classifyStep6Order(order(completedWithCheckbox), EMPTY);
    expect(plan.inserts).toHaveLength(2);
    expect(plan.inserts[1]).toEqual(expect.objectContaining({
      kind: "balance",
      source: "legacy_checkbox",
      amountCents: 200_000,
      receivedOn: "2026-06-21",
      reference: null,
      note: CHECKBOX_BALANCE_NOTE,
    }));
    expect(plan.row).toBeNull();
  });

  it("uses the linked invoice total as the basis", () => {
    const plan = classifyStep6Order(order({ ...completedWithCheckbox, invoicedCents: 320_000 }), EMPTY);
    expect(plan.inserts[1]).toMatchObject({ source: "legacy_checkbox", amountCents: 220_000 });
  });

  it("an S$0 deposit completed with the checkbox records the whole basis as the balance", () => {
    const plan = classifyStep6Order(order({ ...completedWithCheckbox, depositCents: 0 }), EMPTY);
    expect(plan.inserts).toEqual([expect.objectContaining({ kind: "balance", source: "legacy_checkbox", amountCents: 300_000 })]);
    expect(plan.info).toEqual(["DW-TEST-0001: no deposit recorded (S$0), nothing to copy"]);
  });

  it("writes nothing when the checkbox order is already fully paid", () => {
    const plan = classifyStep6Order(order({
      ...completedWithCheckbox,
      payments: [payment({}), payment({ kind: "balance", source: "zoho", amountCents: 200_000 })],
    }), EMPTY);
    expect(plan.inserts).toEqual([]);
    expect(plan.row).toBeNull();
  });

  it("turns a completed order without the note into a leave-outstanding decision row", () => {
    const plan = classifyStep6Order(order(completedWithoutNote), EMPTY);
    expect(plan.inserts).toEqual([expect.objectContaining({ kind: "deposit", source: "crm_recorded" })]);
    expect(plan.row).toMatchObject({
      rowId: "step6:00000000-0000-4000-8000-000000000001",
      recommendation: "leave-outstanding",
      outstandingCents: 200_000,
      description: "DW-TEST-0001 completed 21 Jun 2026, no balance confirmation, outstanding S$2,000 → leave outstanding (shows in the admin Outstanding list) / record settlement",
      settle: {
        kind: "balance",
        source: "admin_settlement",
        amountCents: 200_000,
        receivedOn: "2026-06-21",
        note: SETTLEMENT_NOTE,
      },
    });
    expect(plan.row?.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });

  it("changes the fingerprint when the price changes", () => {
    const before = classifyStep6Order(order(completedWithoutNote), EMPTY);
    const after = classifyStep6Order(order({ ...completedWithoutNote, quotedCents: 310_000 }), EMPTY);
    expect(after.row?.fingerprint).not.toBe(before.row?.fingerprint);
  });

  it("lists no decision when a completed order without the note owes nothing", () => {
    const plan = classifyStep6Order(order({ ...completedWithoutNote, depositCents: 300_000 }), EMPTY);
    expect(plan.row).toBeNull();
  });

  it("flags a deposit above the order total as manual and records no balance", () => {
    const plan = classifyStep6Order(order({ ...completedWithCheckbox, invoicedCents: 80_000 }), EMPTY);
    expect(plan.inserts).toEqual([expect.objectContaining({ kind: "deposit" })]);
    expect(plan.row).toBeNull();
    expect(plan.info).toEqual(["DW-TEST-0001: manual: deposit above the order total (deposit S$1,000, total S$800); no balance recorded"]);
  });

  it("never writes a balance for an order that is not completed", () => {
    const plan = classifyStep6Order(order({ status: "fulfilment", completedNoteFirstLine: null }), EMPTY);
    expect(plan.inserts.map((insert) => insert.kind)).toEqual(["deposit"]);
    expect(plan.row).toBeNull();
  });

  it("names an installation-completed order that still owes money", () => {
    const plan = classifyStep6Order(order({ status: "installation_completed" }), EMPTY);
    expect(plan.info).toEqual([expect.stringMatching(/^DW-TEST-0001: installation completed, S\$2,000 outstanding/)]);
  });
});

describe("resolveDepositDate", () => {
  it("falls back from the stint start to the latest deposit event, the ledger, then the order's creation", () => {
    expect(resolveDepositDate(order())).toEqual({ date: "2026-03-02", source: "stint" });
    expect(resolveDepositDate(order({ depositStintAt: null }))).toEqual({ date: "2026-04-11", source: "latest-event" });
    expect(resolveDepositDate(order({ depositStintAt: null, depositLatestAt: null, ledgerUpdatedAt: LEDGER_AT })))
      .toEqual({ date: "2026-05-05", source: "ledger" });
    expect(resolveDepositDate(order({ depositStintAt: null, depositLatestAt: null })))
      .toEqual({ date: "2026-01-16", source: "order-created" });
  });
});

describe("report wording", () => {
  it("formats S$ amounts and dates in plain words", () => {
    expect(formatSgd(240_000)).toBe("S$2,400");
    expect(formatSgd(240_050)).toBe("S$2,400.50");
    expect(formatSgd(5)).toBe("S$0.05");
    expect(formatSgd(123_456_789)).toBe("S$1,234,567.89");
    expect(formatDayMonthYear("2026-12-03")).toBe("3 Dec 2026");
  });

  it("describes a row with no completion date on record", () => {
    expect(describeStep6Row({ displayId: "DW-TEST-0009", completedOn: null, outstandingCents: 1_000 }))
      .toBe("DW-TEST-0009 completed (date not on record), no balance confirmation, outstanding S$10 → leave outstanding (shows in the admin Outstanding list) / record settlement");
  });

  it("opens the report with a plain summary using display ids only", () => {
    const facts = [
      order({ ...zohoLedger }),
      order({ orderId: "00000000-0000-4000-8000-000000000002", displayId: "DW-TEST-0002" }),
      order({ orderId: "00000000-0000-4000-8000-000000000003", displayId: "DW-TEST-0003", depositCents: 0 }),
      order({ orderId: "00000000-0000-4000-8000-000000000004", displayId: "DW-TEST-0004", ...completedWithCheckbox }),
      order({ orderId: "00000000-0000-4000-8000-000000000005", displayId: "DW-TEST-0005", ...completedWithoutNote }),
      order({ orderId: "00000000-0000-4000-8000-000000000006", displayId: "DW-TEST-0006", payments: [payment({ voided: true })] }),
    ];
    const plan = summarizeStep6(facts.map((fact) => classifyStep6Order(fact, EMPTY)));
    expect(plan.header.slice(0, 5)).toEqual([
      "Deposits copied from Zoho records: 1",
      "Deposits recorded in the CRM only: 3 (orders whose deposit is S$0 are counted separately below, not here)",
      "Orders with no deposit (S$0), nothing to copy: 1 (DW-TEST-0003)",
      "Completed orders with the balance ticked at completion (old checkbox): 1",
      "Completed orders with no balance confirmation: 1 (DW-TEST-0005)",
    ]);
    expect(plan.header).toContain("Already on record, left as is: 1 deposits, 0 checkbox balances");
    expect(plan.header).toContain("Planned changes: 5");
    expect(plan.changes).toBe(5);
    expect(plan.rows.map((row) => row.displayId)).toEqual(["DW-TEST-0005"]);
  });
});
