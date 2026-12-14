import { describe, expect, it } from "vitest";

import { isOutstandingListRow } from "./outstanding";

const row = (overrides: Partial<{
  stage: string;
  currentStatus: string;
  legacy: boolean;
  outstandingCents: number;
  inFlight: boolean;
}>) => ({
  stage: "order",
  currentStatus: "installation_completed",
  legacy: false,
  outstandingCents: 100,
  inFlight: false,
  ...overrides,
});

describe("isOutstandingListRow", () => {
  it("includes non-legacy installation-completed and completed orders with money outstanding", () => {
    expect(isOutstandingListRow(row({}))).toBe(true);
    expect(isOutstandingListRow(row({ currentStatus: "completed" }))).toBe(true);
  });

  it("excludes pre-installation debt, quotes, zero balances and legacy orders", () => {
    expect(isOutstandingListRow(row({ currentStatus: "fulfilment" }))).toBe(false);
    expect(isOutstandingListRow(row({ stage: "quote" }))).toBe(false);
    expect(isOutstandingListRow(row({ outstandingCents: 0 }))).toBe(false);
    expect(isOutstandingListRow(row({ legacy: true }))).toBe(false);
  });

  it("includes any non-legacy order-stage row with a payment in flight", () => {
    expect(isOutstandingListRow(row({ currentStatus: "deposit_received", outstandingCents: 0, inFlight: true }))).toBe(true);
    expect(isOutstandingListRow(row({ currentStatus: "fulfilment", inFlight: true }))).toBe(true);
    expect(isOutstandingListRow(row({ stage: "quote", inFlight: true }))).toBe(false);
    expect(isOutstandingListRow(row({ legacy: true, inFlight: true }))).toBe(false);
  });
});
