import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));
vi.mock("@/lib/actions/order-payments", () => ({
  recordBalancePayment: vi.fn(),
  recheckPayment: vi.fn(),
  listUnknownZohoPayments: vi.fn(),
  adoptZohoPayment: vi.fn(),
  voidPayment: vi.fn(),
  recordSettlement: vi.fn(),
  restoreVoidedPayment: vi.fn(),
}));

import {
  adoptConfirmText,
  adoptKindOptions,
  adoptOverOutstandingReason,
  adoptSupersedeNote,
  CheckZohoDialog,
} from "./check-zoho-dialog";
import {
  canUndoVoid,
  parsePaymentAmountCents,
  paymentReasonError,
  todaySingapore,
} from "./payment-form-utils";
import {
  balanceAmountError,
  balanceReceivedOnError,
  balanceSubmitOutcome,
  RecordBalanceDialog,
} from "./record-balance-dialog";
import { VoidPaymentDialog, voidWarning } from "./void-payment-dialog";

describe("parsePaymentAmountCents", () => {
  it("parses dollars and cents into integer cents", () => {
    expect(parsePaymentAmountCents("1365")).toBe(136500);
    expect(parsePaymentAmountCents("1365.50")).toBe(136550);
    expect(parsePaymentAmountCents("0.05")).toBe(5);
    expect(parsePaymentAmountCents(" 12.5 ")).toBe(1250);
  });

  it("rejects non-numbers, negatives and three decimal places", () => {
    expect(parsePaymentAmountCents("")).toBeNull();
    expect(parsePaymentAmountCents("abc")).toBeNull();
    expect(parsePaymentAmountCents("-10")).toBeNull();
    expect(parsePaymentAmountCents("10.999")).toBeNull();
    expect(parsePaymentAmountCents("1,000")).toBeNull();
  });
});

describe("balanceAmountError", () => {
  it("requires a positive amount within the outstanding figure", () => {
    expect(balanceAmountError(null, 136500)).toContain("above S$0");
    expect(balanceAmountError(0, 136500)).toContain("above S$0");
    expect(balanceAmountError(136501, 136500)).toBe(
      "That is more than the S$1,365 still owed. Record S$1,365 and handle the extra in Zoho Books.",
    );
    expect(balanceAmountError(136500, 136500)).toBeNull();
    expect(balanceAmountError(1, 136500)).toBeNull();
  });
});

describe("balanceReceivedOnError", () => {
  const today = "2026-12-15";

  it("accepts today and earlier dates, refuses future and invalid dates", () => {
    expect(balanceReceivedOnError(today, today)).toBeNull();
    expect(balanceReceivedOnError("2026-12-01", today)).toBeNull();
    expect(balanceReceivedOnError("2026-12-16", today)).toContain("after today");
    expect(balanceReceivedOnError("not-a-date", today)).toContain("valid date");
    expect(balanceReceivedOnError("", today)).toContain("valid date");
  });
});

describe("balanceSubmitOutcome", () => {
  it("keeps a refusal inline so the dialog stays open with the values kept", () => {
    const outcome = balanceSubmitOutcome({ ok: false, error: "Zoho Books is unavailable. Nothing was recorded.", state: "released" });
    expect(outcome).toEqual({ action: "inline", message: "Zoho Books is unavailable. Nothing was recorded." });
  });

  it("closes with a warning when the Zoho result is uncertain", () => {
    const outcome = balanceSubmitOutcome({ ok: false, error: "uncertain copy", state: "uncertain" });
    expect(outcome).toEqual({ action: "uncertain", message: "uncertain copy" });
  });

  it("closes with a success toast on success, carrying the reference", () => {
    const outcome = balanceSubmitOutcome({
      ok: true,
      orderId: "order-1",
      paymentId: "payment-1",
      reference: "CRM-DW-2026-0102-BAL-1",
      source: "zoho",
    });
    expect(outcome).toEqual({ action: "success", reference: "CRM-DW-2026-0102-BAL-1" });
  });
});

describe("adoptKindOptions (C10)", () => {
  it("offers Balance and Other by default, with Balance first", () => {
    const options = adoptKindOptions({ depositCents: 100000, hasLiveZohoDeposit: true });
    expect(options.map((option) => option.value)).toEqual(["balance", "other"]);
  });

  it("offers Deposit only when the order has a positive deposit and no live Zoho deposit row", () => {
    expect(adoptKindOptions({ depositCents: 100000, hasLiveZohoDeposit: false }).map((option) => option.value))
      .toEqual(["balance", "other", "deposit"]);
    expect(adoptKindOptions({ depositCents: 0, hasLiveZohoDeposit: false }).map((option) => option.value))
      .not.toContain("deposit");
    expect(adoptKindOptions({ depositCents: 100000, hasLiveZohoDeposit: true }).map((option) => option.value))
      .not.toContain("deposit");
  });
});

describe("adopt confirm flow", () => {
  it("confirms inline with the payment number, amount and the no-Zoho-write note", () => {
    expect(adoptConfirmText("PAY-31", 136500)).toBe("Adopt PAY-31 for S$1,365? Nothing is written to Zoho.");
  });

  it("notes when adopting Balance replaces the legacy checkbox entry", () => {
    expect(adoptSupersedeNote("balance", { legacyCheckboxCents: 136500, hasCrmDeposit: false }))
      .toBe("Replaces the S$1,365 entry ticked as received at completion.");
    expect(adoptSupersedeNote("balance", { legacyCheckboxCents: 0, hasCrmDeposit: false })).toBeNull();
  });

  it("notes when adopting Deposit replaces the CRM-recorded deposit", () => {
    expect(adoptSupersedeNote("deposit", { legacyCheckboxCents: 0, hasCrmDeposit: true }))
      .toBe("Replaces the deposit recorded in the CRM.");
    expect(adoptSupersedeNote("other", { legacyCheckboxCents: 0, hasCrmDeposit: true })).toBeNull();
  });

  it("disables with a reason when the payment is over the outstanding figure", () => {
    expect(adoptOverOutstandingReason("balance", 200000, 136500, 0)).toContain("more than the S$1,365 still owed");
    expect(adoptOverOutstandingReason("other", 200000, 136500, 0)).toContain("more than");
    expect(adoptOverOutstandingReason("balance", 136500, 136500, 0)).toBeNull();
  });

  it("gives the superseded checkbox row's amount back before judging a Balance adopt", () => {
    expect(adoptOverOutstandingReason("balance", 150000, 136500, 13500)).toBeNull();
    expect(adoptOverOutstandingReason("other", 150000, 136500, 13500)).toContain("more than");
  });

  it("never caps a Deposit adopt", () => {
    expect(adoptOverOutstandingReason("deposit", 99999900, 100, 0)).toBeNull();
  });
});

describe("paymentReasonError", () => {
  it("requires a reason of 3-500 characters", () => {
    expect(paymentReasonError("")).toBe("Enter a reason");
    expect(paymentReasonError("   ")).toBe("Enter a reason");
    expect(paymentReasonError("ab")).toContain("at least 3 characters");
    expect(paymentReasonError("abc")).toBeNull();
    expect(paymentReasonError("  abc  ")).toBeNull();
    expect(paymentReasonError("x".repeat(501))).toContain("under 500 characters");
    expect(paymentReasonError("x".repeat(500))).toBeNull();
  });
});

describe("canUndoVoid", () => {
  const restorable = {
    voided_at: new Date(),
    state: "linked",
    kind: "balance",
    amount_cents: 100000,
  };
  const context = {
    outstandingCents: 136500,
    anyPaymentInFlight: false,
    hasLiveDeposit: false,
  };

  it("allows a voided row that was linked when voided and can be restored", () => {
    expect(canUndoVoid({ payment: restorable, ...context })).toBe(true);
  });

  it("still requires the row to be voided while linked", () => {
    expect(canUndoVoid({ payment: { ...restorable, state: "uncertain" }, ...context })).toBe(false);
    expect(canUndoVoid({ payment: { ...restorable, state: "pending" }, ...context })).toBe(false);
    expect(canUndoVoid({ payment: { ...restorable, voided_at: null }, ...context })).toBe(false);
  });

  it("hides balance and other rows whose amount is over the outstanding figure", () => {
    expect(canUndoVoid({
      payment: { ...restorable, amount_cents: 136501 },
      ...context,
    })).toBe(false);
    expect(canUndoVoid({
      payment: { ...restorable, kind: "other", amount_cents: 136501 },
      ...context,
    })).toBe(false);
    expect(canUndoVoid({
      payment: { ...restorable, amount_cents: 136500 },
      ...context,
    })).toBe(true);
  });

  it("hides every undo while any row is in flight", () => {
    expect(canUndoVoid({
      payment: restorable,
      ...context,
      anyPaymentInFlight: true,
    })).toBe(false);
  });

  it("hides a deposit undo when a live deposit row exists", () => {
    expect(canUndoVoid({
      payment: { ...restorable, kind: "deposit" },
      ...context,
      hasLiveDeposit: true,
    })).toBe(false);
    expect(canUndoVoid({
      payment: { ...restorable, kind: "deposit" },
      ...context,
    })).toBe(true);
  });
});

describe("voidWarning", () => {
  it("warns that a linked Zoho payment must be reversed in Zoho Books", () => {
    expect(voidWarning({ state: "linked", zohoPaymentNumber: "PAY-10" }))
      .toBe("CRM only — reverse PAY-10 in Zoho Books yourself.");
  });

  it("warns that an in-flight payment was never confirmed", () => {
    expect(voidWarning({ state: "uncertain", zohoPaymentNumber: null }))
      .toBe("Never confirmed — check Zoho Books; adopt it afterwards if it exists.");
    expect(voidWarning({ state: "pending", zohoPaymentNumber: null }))
      .toContain("Never confirmed");
  });

  it("has no warning for a CRM-only row", () => {
    expect(voidWarning({ state: "linked", zohoPaymentNumber: null })).toBeNull();
  });
});

describe("dialog triggers", () => {
  it("renders the void trigger with the row's kind and amount in its aria-label", () => {
    const html = renderToStaticMarkup(
      <VoidPaymentDialog paymentId="p-1" kind="balance" amountCents={136500} state="linked" zohoPaymentNumber={null} />,
    );
    expect(html).toContain('aria-label="Void balance S$1,365"');
    expect(html).toContain(">Void</button>");
  });

  it("renders the record balance trigger as the primary action", () => {
    const html = renderToStaticMarkup(
      <RecordBalanceDialog orderId="order-1" outstandingCents={136500} invoiceNumber="INV-2365" />,
    );
    expect(html).toContain("Record balance");
    expect(html).toContain("bg-teal-600");
  });

  it("renders the check zoho trigger as the outline action", () => {
    const html = renderToStaticMarkup(
      <CheckZohoDialog
        orderId="order-1"
        invoiceNumber="INV-2365"
        outstandingCents={136500}
        depositCents={100000}
        hasLiveZohoDeposit
        hasCrmDeposit={false}
        legacyCheckboxCents={0}
      />,
    );
    expect(html).toContain("Check Zoho");
    expect(html).toContain("border-slate-300");
  });
});

describe("todaySingapore", () => {
  it("formats as YYYY-MM-DD in the Singapore timezone", () => {
    // 2026-12-15 16:30 UTC is already the 16th in Singapore (+8).
    expect(todaySingapore(new Date("2026-12-15T16:30:00Z"))).toBe("2026-12-16");
    expect(todaySingapore(new Date("2026-12-15T15:59:00Z"))).toBe("2026-12-15");
    expect(todaySingapore(new Date("2026-12-15T00:00:00Z"))).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
