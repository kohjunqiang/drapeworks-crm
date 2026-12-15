import { describe, expect, it } from "vitest";

import { toCurrentQuote, type CurrentQuote } from "./current-quotes";
import type { FunnelEngineInput } from "./funnel-types";
import { queueQuoteExpiryAction, queueQuoteExpiryCandidate, type QueueQuoteExpiryCandidate } from "./queue-quote-expiry";

const today = "2026-12-14";
const lead = (overrides: Partial<FunnelEngineInput> = {}): FunnelEngineInput => ({
  funnel_stage: "Collect Deposit",
  last_outcome: null,
  next_action_date: null,
  unanswered_followups: 0,
  move_in_date: null,
  quotation_sent_at: null,
  quote_valid_days: 7,
  assigned_consultant_id: null,
  owner_id: null,
  ...overrides,
});
const quote = (overrides: Partial<CurrentQuote>): CurrentQuote => ({
  id: "o1",
  displayId: "DW-2026-0001",
  productLine: "curtain",
  consultantId: "consultant-1",
  status: "sent",
  sentAt: "2026-12-01",
  validUntil: "2026-12-08",
  totalCents: 100000,
  ...overrides,
});

describe("active queue quote expiry candidate", () => {
  it("uses the earliest expiring sent quote when several quotes are live", () => {
    const candidate = queueQuoteExpiryCandidate(lead(), [
      quote({ id: "oldest", displayId: "DW-2026-0001", sentAt: "2026-12-01", validUntil: "2026-12-09" }),
      quote({ id: "earliest-expiry", displayId: "DW-2026-0002", sentAt: "2026-12-03", validUntil: "2026-12-07" }),
      quote({ id: "draft", displayId: "DW-2026-0003", status: "draft", sentAt: null, validUntil: null }),
    ], 7, today);

    expect(candidate).toMatchObject({
      jobId: "earliest-expiry",
      displayId: "DW-2026-0002",
      validUntil: "2026-12-07",
      message: "Quote DW-2026-0002 expired — extend or mark declined",
    });
  });

  it("does not duplicate the aged-quote prompt when the same quote is earliest-expiring", () => {
    const candidate = queueQuoteExpiryCandidate(lead(), [
      quote({ id: "expired", displayId: "DW-2026-0002", sentAt: "2026-12-01", validUntil: "2026-12-08" }),
      quote({ id: "later", displayId: "DW-2026-0003", sentAt: "2026-12-04", validUntil: "2026-12-20" }),
    ], 7, today);

    expect(candidate?.message).toBe("Quote DW-2026-0002 expired — extend or mark declined");
    expect(candidate?.message).not.toContain("initial quote window");
  });

  it("raises for an eight-day-old sent quote with no explicit expiry", () => {
    const current = toCurrentQuote({
      id: "eight-day",
      display_id: "DW-2026-0008",
      product_line: "curtain",
      consultant_id: "consultant-1",
      current_status: "quotation_sent",
      created_at: new Date("2026-12-06T02:00:00Z"),
      sent_at: new Date("2026-12-06T02:00:00Z"),
      expiry_date: null,
      total_cents: 100000,
    }, 7, today);

    expect(current.validUntil).toBe("2026-12-13");
    expect(queueQuoteExpiryCandidate(lead(), [current], 7, today)).toMatchObject({
      jobId: "eight-day",
      displayId: "DW-2026-0008",
      validUntil: "2026-12-13",
    });
  });

  it("stays silent before expiry and for draft-only quotes", () => {
    expect(queueQuoteExpiryCandidate(lead(), [quote({ validUntil: today })], 7, today)).toBeNull();
    expect(queueQuoteExpiryCandidate(lead(), [quote({ status: "draft", sentAt: null, validUntil: null })], 7, today)).toBeNull();
  });
});

describe("active queue quote expiry permissions", () => {
  const candidate: QueueQuoteExpiryCandidate = {
    jobId: "expired",
    displayId: "DW-2026-0002",
    validUntil: "2026-12-08",
    consultantId: "consultant-1",
    message: "Quote DW-2026-0002 expired — extend or mark declined",
  };

  it("lets the owning consultant extend and decline like lead detail", () => {
    expect(queueQuoteExpiryAction(candidate, { role: "consultant", userId: "consultant-1" }, null, "Alicia")).toMatchObject({
      canExtend: true,
      canDecline: true,
      help: null,
    });
  });

  it("points another consultant at the owner or an admin instead of offering mutation", () => {
    expect(queueQuoteExpiryAction(candidate, { role: "consultant", userId: "consultant-2" }, null, "Alicia")).toMatchObject({
      canExtend: false,
      canDecline: false,
      help: "Ask Alicia or an admin to extend or decline it",
    });
  });

  it("keeps a linked invoice read-only for the owning consultant", () => {
    expect(queueQuoteExpiryAction(candidate, { role: "consultant", userId: "consultant-1" }, { invoiced: true, inFlight: false }, "Alicia")).toMatchObject({
      canExtend: false,
      canDecline: false,
      help: "Invoice issued — ask an admin to record the deposit or decline the quote",
    });
  });

  it("lets an admin decline a linked invoice quote while keeping extend closed", () => {
    expect(queueQuoteExpiryAction(candidate, { role: "admin", userId: "admin-1" }, { invoiced: true, inFlight: false }, "Alicia")).toMatchObject({
      canExtend: false,
      canDecline: true,
      help: "Invoice issued — record the deposit or decline the quote",
    });
  });

  it("keeps invoice operations in flight read-only even for an admin", () => {
    expect(queueQuoteExpiryAction(candidate, { role: "admin", userId: "admin-1" }, { invoiced: true, inFlight: true }, "Alicia")).toMatchObject({
      canExtend: false,
      canDecline: false,
      help: "Invoice issued — record the deposit or decline the quote",
    });
  });
});
