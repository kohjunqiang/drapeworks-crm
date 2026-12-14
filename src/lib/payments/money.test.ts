import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  formatSgd,
  hasAnyDepositRow,
  inFlightRow,
  liveDepositRow,
  missingDepositRow,
} from "./money";

const row = (overrides: {
  kind?: string;
  state?: string;
  voided_at?: Date | null;
  source?: string;
}) => ({
  kind: "deposit",
  state: "linked",
  voided_at: null,
  source: "crm_recorded",
  ...overrides,
});

describe("payment row helpers", () => {
  it("finds the live deposit while treating voided and released rows as inactive", () => {
    const voided = row({ voided_at: new Date("2026-12-01T00:00:00Z") });
    const released = row({ state: "released" });
    const live = row({ source: "zoho" });

    expect(liveDepositRow([voided, released])).toBeUndefined();
    expect(liveDepositRow([voided, released, live])).toBe(live);
  });

  it("counts a pending deposit as live for the one-deposit rule", () => {
    const pending = row({ state: "pending" });
    expect(liveDepositRow([pending])).toBe(pending);
  });

  it("detects any historical deposit row for the C4 missing-deposit rule", () => {
    const voided = row({ voided_at: new Date("2026-12-01T00:00:00Z") });
    expect(hasAnyDepositRow([])).toBe(false);
    expect(hasAnyDepositRow([voided])).toBe(true);
    expect(missingDepositRow(100, [])).toBe(true);
    expect(missingDepositRow(100, [voided])).toBe(false);
    expect(missingDepositRow(0, [])).toBe(false);
  });

  it("ignores other payment kinds for deposit helpers", () => {
    const balance = row({ kind: "balance" });
    expect(liveDepositRow([balance])).toBeUndefined();
    expect(hasAnyDepositRow([balance])).toBe(false);
    expect(missingDepositRow(100, [balance])).toBe(true);
  });

  it("finds only non-void pending or uncertain rows as in flight", () => {
    const pending = row({ kind: "balance", state: "pending" });
    const uncertain = row({ kind: "balance", state: "uncertain" });
    const voidedPending = row({ kind: "balance", state: "pending", voided_at: new Date("2026-12-01T00:00:00Z") });

    expect(inFlightRow([row({}), voidedPending])).toBeUndefined();
    expect(inFlightRow([row({}), pending])).toBe(pending);
    expect(inFlightRow([uncertain])).toBe(uncertain);
  });

  it("formats money with the explicit S$ prefix used in payment wording", () => {
    expect(formatSgd(236500)).toBe("S$2,365");
    expect(formatSgd(236550)).toBe("S$2,365.50");
  });
});
