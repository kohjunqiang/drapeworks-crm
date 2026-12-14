import { describe, expect, it } from "vitest";

import {
  declineConsequence,
  declineInvoiceReminder,
  declineLedgerRefusal,
  DECLINE_INVOICE_ADMIN_MESSAGE,
  DECLINE_INVOICE_VOID_REMINDER,
  DECLINE_LEDGER_PENDING_MESSAGE,
  planUndecline,
  UNDECLINE_CLOSED_LEAD_MESSAGE,
} from "./decline";

const ledger = (over: Record<string, unknown> = {}) => ({
  invoice_id: null, invoice_state: null, payment_state: null, claim_token: null, legacy_unresolved: false, ...over,
});
const job = (id: string, stage: string, current_status: string, day = 1) => ({
  id, display_id: `DW-2026-0${id}`, stage, current_status, created_at: new Date(`2026-12-0${day}T02:00:00Z`),
});

describe("declineLedgerRefusal (PM S6)", () => {
  it("allows any role when there is no ledger or an idle one", () => {
    expect(declineLedgerRefusal(null, "consultant")).toBeNull();
    expect(declineLedgerRefusal(ledger(), "consultant")).toBeNull();
  });

  it.each([
    { invoice_state: "pending" }, { invoice_state: "uncertain" },
    { payment_state: "pending" }, { payment_state: "uncertain" },
    { claim_token: "claim-1" }, { legacy_unresolved: true },
  ])("refuses every role while the ledger is in flight: %o", (over) => {
    expect(declineLedgerRefusal(ledger(over), "admin")).toBe(DECLINE_LEDGER_PENDING_MESSAGE);
    expect(declineLedgerRefusal(ledger(over), "consultant")).toBe(DECLINE_LEDGER_PENDING_MESSAGE);
  });

  it("sends a linked invoice to an admin", () => {
    const linked = ledger({ invoice_id: "inv-1", invoice_state: "linked" });
    expect(declineLedgerRefusal(linked, "consultant")).toBe(DECLINE_INVOICE_ADMIN_MESSAGE);
    expect(declineLedgerRefusal(linked, "admin")).toBeNull();
    expect(declineInvoiceReminder(linked)).toBe(DECLINE_INVOICE_VOID_REMINDER);
    expect(declineInvoiceReminder(ledger())).toBeNull();
  });
});

describe("declineConsequence (UI item 6)", () => {
  const quote = { id: "201", lead_cycle: 2 };
  const lead = (funnel_stage: string, cycle = 2) => ({ funnel_stage, cycle });

  it("names no lead for a lead-less quote", () => {
    expect(declineConsequence(quote, null, [])).toBe("No lead follows this quote.");
  });

  it("leaves the lead alone for a quote from an earlier enquiry", () => {
    expect(declineConsequence({ ...quote, lead_cycle: 1 }, lead("Qualify Lead"), []))
      .toBe("This quote is from an earlier enquiry — the lead stays Qualify Lead.");
  });

  it("marks the lead Lost when this was its only live job", () => {
    expect(declineConsequence(quote, lead("Decision Pending"), [job("201", "quote", "quotation_sent"), job("202", "declined", "quotation_sent")]))
      .toBe("The lead will be marked Lost.");
  });

  it("keeps a Lost or Not Qualified lead where it is", () => {
    expect(declineConsequence(quote, lead("Not Qualified"), [job("201", "quote", "quotation_sent")])).toBe("The lead stays Not Qualified.");
  });

  it("keeps the stage while another sent quote still holds it", () => {
    expect(declineConsequence(quote, lead("Collect Deposit"), [job("201", "quote", "quotation_sent", 2), job("203", "quote", "quotation_sent", 1)]))
      .toBe("The lead stays Collect Deposit — it still follows DW-2026-0203.");
  });

  it("moves the lead to the remaining job's band", () => {
    expect(declineConsequence(quote, lead("Decision Pending"), [job("201", "quote", "quotation_sent", 2), job("204", "quote", "order_recorded", 1)]))
      .toBe("The lead moves to Send Quotation — it follows DW-2026-0204.");
  });
});

describe("planUndecline", () => {
  it("re-follows a current-enquiry quote without moving its cycle", () => {
    expect(planUndecline({ id: "201", lead_cycle: 2 }, { funnel_stage: "Lost", cycle: 2 }))
      .toEqual({ ok: true, carryToCycle: null, consequence: "The lead will follow this quote again." });
  });

  it("carries an earlier-enquiry quote into an open lead's current enquiry", () => {
    expect(planUndecline({ id: "201", lead_cycle: 1 }, { funnel_stage: "Book Appointment", cycle: 3 }))
      .toMatchObject({ ok: true, carryToCycle: 3 });
  });

  it.each(["Won", "Lost", "Not Qualified"])("refuses an earlier-enquiry quote while the lead is %s", (stage) => {
    expect(planUndecline({ id: "201", lead_cycle: 1 }, { funnel_stage: stage, cycle: 2 }))
      .toEqual({ ok: false, error: UNDECLINE_CLOSED_LEAD_MESSAGE });
  });

  it("allows a lead-less quote", () => {
    expect(planUndecline({ id: "201", lead_cycle: null }, null)).toMatchObject({ ok: true, carryToCycle: null });
  });
});
