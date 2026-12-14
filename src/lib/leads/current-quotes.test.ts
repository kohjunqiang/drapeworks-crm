import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  currentQuoteLines,
  earliestExpiringQuote,
  engineQuoteInputs,
  leadValueCents,
  oldestSentQuote,
  sentQuotesTotalCents,
  type CurrentQuote,
} from "./current-quotes";

// Phase 18 §E: one quote store. Pipeline and priority use the sum of the live
// sent quotes, else the estimated value; the engine reads the oldest sent
// quote (quote-aged) and the earliest expiry (quote-expired).

const quote = (over: Partial<CurrentQuote>): CurrentQuote => ({
  id: "o1", displayId: "DW-2026-0001", productLine: "curtain", consultantId: "c1", status: "sent",
  sentAt: "2026-12-01", validUntil: "2026-12-08", totalCents: 100_000, ...over,
});

describe("lead value", () => {
  it("sums live sent quotes and ignores submitted-but-unsent ones", () => {
    const quotes = [
      quote({}),
      quote({ id: "o2", displayId: "DW-2026-0002", totalCents: 50_000 }),
      quote({ id: "o3", status: "draft", sentAt: null, validUntil: null, totalCents: 999_999 }),
    ];
    expect(sentQuotesTotalCents(quotes)).toBe(150_000);
    expect(leadValueCents(quotes, 10_000)).toBe(150_000);
  });

  it("falls back to the estimated value when no quote is sent", () => {
    expect(leadValueCents([quote({ status: "draft", sentAt: null })], 80_000)).toBe(80_000);
    expect(leadValueCents([], null)).toBeNull();
    expect(sentQuotesTotalCents([])).toBeNull();
  });
});

describe("engine inputs", () => {
  const quotes = [
    quote({ id: "o1", displayId: "DW-2026-0001", sentAt: "2026-12-03", validUntil: "2026-12-20" }),
    quote({ id: "o2", displayId: "DW-2026-0002", sentAt: "2026-12-01", validUntil: "2026-12-30" }),
    quote({ id: "o3", displayId: "DW-2026-0003", sentAt: "2026-12-05", validUntil: "2026-12-09" }),
  ];

  it("uses the oldest sent quote for quote-aged and the earliest expiry for quote-expired", () => {
    expect(oldestSentQuote(quotes)?.displayId).toBe("DW-2026-0002");
    expect(earliestExpiringQuote(quotes)?.displayId).toBe("DW-2026-0003");
    expect(engineQuoteInputs(quotes, 7)).toEqual({
      quotation_sent_at: "2026-12-01", quote_valid_days: 7, quotation_display_id: "DW-2026-0002",
      quote_expires_on: "2026-12-09", quote_expiring_job: { id: "o3", display_id: "DW-2026-0003" },
    });
  });

  it("has no quote inputs without a sent quote", () => {
    expect(engineQuoteInputs([quote({ status: "draft", sentAt: null, validUntil: null })], 7)).toEqual({
      quotation_sent_at: null, quote_valid_days: 7, quotation_display_id: null, quote_expires_on: null, quote_expiring_job: null,
    });
  });
});

describe("calendar quote lines", () => {
  it("lists each current quote with line, total and validity", () => {
    const money = (cents: number) => `S$${(cents / 100).toFixed(2)}`;
    expect(currentQuoteLines([
      quote({}),
      quote({ displayId: "DW-2026-0002", productLine: "mesh", status: "draft", sentAt: null, validUntil: null, totalCents: 25_000 }),
    ], money)).toEqual([
      "DW-2026-0001 · Curtains · S$1000.00 · sent, valid until 2026-12-08",
      "DW-2026-0002 · Mesh · S$250.00 · not sent yet",
    ]);
  });
});
