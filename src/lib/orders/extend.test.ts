import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { canExtendQuote, canManageQuote, extendHref, orderWorkspacePanels } from "./extend";

// Phase 18 D5 / PM S5: Extend on a sent quote, for the owning consultant or
// an admin, never once a Zoho invoice is linked or being recorded.

const sent = { consultant_id: "c1", stage: "quote", is_draft: false, current_status: "quotation_sent" };

describe("canExtendQuote", () => {
  it("offers Extend to the owning consultant and to admins", () => {
    expect(canExtendQuote("consultant", "c1", sent, null)).toBe(true);
    expect(canExtendQuote("admin", "someone", sent, { invoiced: false, inFlight: false })).toBe(true);
  });

  it("hides it from other consultants and ops", () => {
    expect(canExtendQuote("consultant", "c2", sent, null)).toBe(false);
    expect(canExtendQuote("ops", "c1", sent, null)).toBe(false);
    expect(canManageQuote("ops", "c1", sent)).toBe(false);
  });

  it("hides it when an invoice is linked or in flight", () => {
    expect(canExtendQuote("admin", "a", sent, { invoiced: true, inFlight: false })).toBe(false);
    expect(canExtendQuote("admin", "a", sent, { invoiced: false, inFlight: true })).toBe(false);
  });

  it("only applies to submitted, sent quotes", () => {
    expect(canExtendQuote("admin", "a", { ...sent, current_status: "order_recorded" }, null)).toBe(false);
    expect(canExtendQuote("admin", "a", { ...sent, stage: "declined" }, null)).toBe(false);
    expect(canExtendQuote("admin", "a", { ...sent, stage: "order" }, null)).toBe(false);
    expect(canExtendQuote("admin", "a", { ...sent, is_draft: true }, null)).toBe(false);
  });

  it("links to the quotation's expiry field", () => {
    expect(extendHref("o1")).toBe("/orders/o1?focus=expiry");
  });
});

// X1: /orders/<id>?focus=expiry on an Extend-eligible sent quote. A sent quote
// is in the invoice stage (deposit recording, no expiry edit), so the page must
// also show the quotation workspace with Valid until focused.
describe("orderWorkspacePanels (order page)", () => {
  const base = { isDraft: false, role: "consultant", userId: "c1", job: sent, flags: null };

  it("shows the quotation expiry edit above the invoice workspace for the Extend link", () => {
    expect(orderWorkspacePanels({ ...base, invoiceStage: true, focusExpiry: true }))
      .toEqual({ quotation: true, invoice: true, focusExpiry: true });
    expect(orderWorkspacePanels({ ...base, role: "admin", userId: "a", invoiceStage: true, focusExpiry: true, flags: { invoiced: false, inFlight: false } }))
      .toEqual({ quotation: true, invoice: true, focusExpiry: true });
  });

  it("keeps only the invoice workspace without the link, or when Extend is not offered", () => {
    expect(orderWorkspacePanels({ ...base, invoiceStage: true, focusExpiry: false }))
      .toEqual({ quotation: false, invoice: true, focusExpiry: false });
    expect(orderWorkspacePanels({ ...base, userId: "c2", invoiceStage: true, focusExpiry: true }))
      .toEqual({ quotation: false, invoice: true, focusExpiry: false });
    expect(orderWorkspacePanels({ ...base, invoiceStage: true, focusExpiry: true, flags: { invoiced: true, inFlight: false } }))
      .toEqual({ quotation: false, invoice: true, focusExpiry: false });
    expect(orderWorkspacePanels({ ...base, invoiceStage: true, focusExpiry: true, job: { ...sent, stage: "declined" } }))
      .toEqual({ quotation: false, invoice: true, focusExpiry: false });
  });

  it("keeps the quotation workspace alone before the invoice stage and nothing for a draft", () => {
    expect(orderWorkspacePanels({ ...base, invoiceStage: false, focusExpiry: true, job: { ...sent, current_status: "order_recorded" } }))
      .toEqual({ quotation: true, invoice: false, focusExpiry: true });
    expect(orderWorkspacePanels({ ...base, isDraft: true, invoiceStage: false, focusExpiry: true }))
      .toEqual({ quotation: false, invoice: false, focusExpiry: false });
  });
});
