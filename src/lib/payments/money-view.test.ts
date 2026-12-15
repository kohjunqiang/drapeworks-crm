import { describe, expect, it } from "vitest";

import {
  displayPaymentRows,
  outstandingPresentation,
  paymentSourceLabel,
  paymentStateChip,
} from "./money-view";

const payment = (overrides: Partial<{
  source: string;
  state: string;
  zoho_payment_number: string | null;
  note: string | null;
}>) => ({
  source: "crm_recorded",
  state: "linked",
  zoho_payment_number: null,
  note: null,
  ...overrides,
});

describe("paymentSourceLabel", () => {
  it("uses the approved source wording", () => {
    expect(paymentSourceLabel(payment({ source: "zoho", zoho_payment_number: "PAY-123" }), true)).toBe("Zoho payment PAY-123");
    expect(paymentSourceLabel(payment({ source: "crm_recorded" }), true)).toBe("Recorded in CRM");
    expect(paymentSourceLabel(payment({ source: "crm_recorded" }), false)).toBe("Recorded in CRM — no Zoho invoice");
    expect(paymentSourceLabel(payment({ source: "legacy_checkbox" }), false)).toBe("Ticked as received at completion (old checkbox)");
    expect(paymentSourceLabel(payment({ source: "admin_settlement", note: "Goodwill" }), false)).toBe("Settled by admin: Goodwill");
  });

  it("labels pending and uncertain rows as unconfirmed regardless of source", () => {
    expect(paymentSourceLabel(payment({ source: "zoho", state: "pending", zoho_payment_number: "PAY-123" }), true)).toBe("Not confirmed with Zoho yet");
    expect(paymentSourceLabel(payment({ source: "zoho", state: "uncertain" }), true)).toBe("Not confirmed with Zoho yet");
  });

  it("labels a CRM row as pending when the invoice operation is unfinished without an invoice", () => {
    expect(paymentSourceLabel(payment({ source: "crm_recorded" }), false, true)).toBe("Recorded in CRM — Zoho invoice pending");
    expect(paymentSourceLabel(payment({ source: "crm_recorded" }), false, false)).toBe("Recorded in CRM — no Zoho invoice");
    expect(paymentSourceLabel(payment({ source: "crm_recorded" }), true, true)).toBe("Recorded in CRM");
  });
});

describe("paymentStateChip", () => {
  it("maps recording and unconfirmed states to amber chips", () => {
    expect(paymentStateChip("pending", false)).toMatchObject({ label: "Recording…", className: expect.stringContaining("amber") });
    expect(paymentStateChip("uncertain", false)).toMatchObject({ label: "Unconfirmed", className: expect.stringContaining("amber") });
  });

  it("uses an explicit voided badge and no chip for linked rows", () => {
    expect(paymentStateChip("linked", true)).toMatchObject({ label: "Voided" });
    expect(paymentStateChip("linked", false)).toBeNull();
  });
});

describe("displayPaymentRows", () => {
  it("hides released claim rows while keeping live, in-flight and voided rows", () => {
    const rows = [
      { state: "linked" },
      { state: "pending" },
      { state: "uncertain" },
      { state: "released" },
    ];
    expect(displayPaymentRows(rows).map((row) => row.state)).toEqual(["linked", "pending", "uncertain"]);
  });
});

describe("outstandingPresentation", () => {
  it("marks installation-completed debt as blocking completion", () => {
    expect(outstandingPresentation({
      outstandingCents: 100,
      atOrAfterInstallation: true,
      completed: false,
      settled: false,
    })).toMatchObject({
      amountClassName: "text-red-700",
      chip: { label: "Blocks completion" },
    });
  });

  it("marks completed debt as unpaid after completion", () => {
    expect(outstandingPresentation({
      outstandingCents: 100,
      atOrAfterInstallation: true,
      completed: true,
      settled: false,
    }).chip?.label).toBe("Unpaid after completion");
  });

  it("does not red-flag debt before installation completion", () => {
    expect(outstandingPresentation({
      outstandingCents: 100,
      atOrAfterInstallation: false,
      completed: false,
      settled: false,
    })).toEqual({ amountClassName: "text-slate-900", chip: null });
  });

  it("distinguishes fully paid, settled and overpaid", () => {
    expect(outstandingPresentation({
      outstandingCents: 0,
      atOrAfterInstallation: true,
      completed: false,
      settled: false,
    }).chip?.label).toBe("Fully paid");
    expect(outstandingPresentation({
      outstandingCents: 0,
      atOrAfterInstallation: true,
      completed: false,
      settled: true,
    }).chip?.label).toBe("Settled");
    expect(outstandingPresentation({
      outstandingCents: -1250,
      atOrAfterInstallation: true,
      completed: false,
      settled: false,
    }).chip?.label).toBe("Overpaid S$12.50");
  });
});
