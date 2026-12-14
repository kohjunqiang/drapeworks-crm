import { describe, expect, it } from "vitest";

import { deriveRecommendations } from "./funnel-engine";
import type { FunnelEngineInput } from "./funnel-types";

// Phase 18 D5: the additive "Quote expired — extend or mark declined" rule.
// The Phase 16 rules and their parity suite (funnel-engine.test.ts,
// migration-map.test.ts) stay unchanged.

const today = "2026-12-14";
const lead = (extra: Partial<FunnelEngineInput> = {}): FunnelEngineInput => ({
  funnel_stage: "Decision Pending", last_outcome: null, next_action_date: null, unanswered_followups: 0,
  move_in_date: null, quotation_sent_at: null, quote_valid_days: 7, assigned_consultant_id: null, owner_id: null, ...extra,
});
const codes = (input: FunnelEngineInput) => deriveRecommendations(input, today).map((r) => r.code);

describe("quote-expired recommendation", () => {
  it("raises for the earliest expired sent quote, naming the job", () => {
    const recs = deriveRecommendations(lead({ quote_expires_on: "2026-12-10", quote_expiring_job: { id: "o1", display_id: "DW-2026-0101" } }), today);
    expect(recs).toContainEqual({
      code: "quote-expired", message: "Quote DW-2026-0101 expired — extend or mark declined",
      suggestedStage: null, clearsOutcome: false, job: { id: "o1", displayId: "DW-2026-0101" },
    });
  });

  it("does not raise on the expiry day itself or without an expiry", () => {
    expect(codes(lead({ quote_expires_on: today }))).not.toContain("quote-expired");
    expect(codes(lead())).not.toContain("quote-expired");
  });

  it("replaces quote-aged for the same quote", () => {
    const input = lead({
      funnel_stage: "Collect Deposit", quotation_sent_at: "2026-12-01", quotation_display_id: "DW-2026-0101",
      quote_expires_on: "2026-12-08", quote_expiring_job: { id: "o1", display_id: "DW-2026-0101" },
    });
    expect(codes(input)).toEqual(["quote-expired"]);
  });

  it("keeps quote-aged when the oldest sent quote is a different one", () => {
    const input = lead({
      funnel_stage: "Collect Deposit", quotation_sent_at: "2026-12-01", quotation_display_id: "DW-2026-0100",
      quote_expires_on: "2026-12-08", quote_expiring_job: { id: "o1", display_id: "DW-2026-0101" },
    });
    expect(codes(input)).toEqual(["quote-aged", "quote-expired"]);
  });

  it("cannot be dismissed", () => {
    const input = { ...lead({ quote_expires_on: "2026-12-10" }), dismissed_recommendations: ["quote-expired"] };
    expect(codes(input)).toContain("quote-expired");
  });

  it("is silent on closed leads", () => {
    expect(codes(lead({ funnel_stage: "Lost", quote_expires_on: "2026-12-10" }))).toEqual([]);
  });
});
