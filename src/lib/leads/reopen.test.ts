import { describe, expect, it } from "vitest";

import {
  REOPEN_CHOICE_MISSING_MESSAGE,
  REOPEN_CHOICE_STALE_MESSAGE,
  REOPEN_NOT_CLOSED_MESSAGE,
  REOPEN_UNAVAILABLE_MESSAGE,
  canReopen,
  closedLeadStripText,
  planReopen,
  reopenConsequence,
  reopenRefusal,
  type ReopenJob,
  type ReopenLead,
} from "./reopen";

// Phase 18 §B Reopen planner: the dialog's inline validation and the server
// action's authority share these rules.

const lead = (over: Partial<ReopenLead> = {}): ReopenLead => ({
  funnel_stage: "Lost", lead_status: "Closed – Lost", is_archived: false, merged_into_lead_id: null, cycle: 1, ...over,
});

const job = (id: string, over: Partial<ReopenJob> = {}): ReopenJob => ({
  id, display_id: `DW-2026-${id}`, stage: "quote", current_status: "quotation_sent",
  created_at: "2026-11-01T02:00:00Z", lead_cycle: 1, is_draft: false, ...over,
});

describe("reopenRefusal", () => {
  it.each(["Won", "Lost", "Not Qualified"])("allows a %s lead", (stage) => {
    expect(reopenRefusal(lead({ funnel_stage: stage }))).toBeNull();
    expect(canReopen(lead({ funnel_stage: stage }))).toBe(true);
  });

  it("refuses an open lead, including an Unresponsive one (it continues its enquiry)", () => {
    expect(reopenRefusal(lead({ funnel_stage: "Decision Pending", lead_status: "Unresponsive" }))).toBe(REOPEN_NOT_CLOSED_MESSAGE);
    expect(reopenRefusal(lead({ funnel_stage: "Qualify Lead", lead_status: "Active" }))).toBe(REOPEN_NOT_CLOSED_MESSAGE);
  });

  it("refuses archived, merged and missing leads", () => {
    expect(reopenRefusal(lead({ is_archived: true }))).toBe(REOPEN_UNAVAILABLE_MESSAGE);
    expect(reopenRefusal(lead({ merged_into_lead_id: "survivor" }))).toBe(REOPEN_UNAVAILABLE_MESSAGE);
    expect(reopenRefusal(null)).toBe(REOPEN_UNAVAILABLE_MESSAGE);
  });
});

describe("planReopen", () => {
  it("starts the next enquiry at Qualify Lead when nothing is carried", () => {
    const plan = planReopen(lead({ cycle: 2 }), [], [], []);
    expect(plan).toEqual({ ok: true, newCycle: 3, carry: [], decline: [], bringBack: [], consequence: "Starts at Qualify Lead, due today." });
  });

  it("requires a Carry or Decline choice for every live quote of the closing enquiry", () => {
    const jobs = [job("0001"), job("0002")];
    const plan = planReopen(lead(), jobs, [{ order_id: "0001", choice: "carry" }], []);
    expect(plan).toEqual({ ok: false, error: REOPEN_CHOICE_MISSING_MESSAGE, missing: ["0002"] });
  });

  it("ignores drafts and jobs of earlier enquiries when listing quotes to resolve", () => {
    const jobs = [job("0001", { is_draft: true }), job("0002", { lead_cycle: 0 }), job("0003", { stage: "order", current_status: "deposit_received" })];
    expect(planReopen(lead(), jobs, [], [])).toMatchObject({ ok: true, carry: [], decline: [] });
  });

  it("refuses a choice for a job that is not a live quote of the closing enquiry (stale dialog)", () => {
    const jobs = [job("0001"), job("0002", { stage: "declined" })];
    expect(planReopen(lead(), jobs, [{ order_id: "0001", choice: "carry" }, { order_id: "0002", choice: "carry" }], []))
      .toEqual({ ok: false, error: REOPEN_CHOICE_STALE_MESSAGE });
    expect(planReopen(lead(), jobs, [{ order_id: "0001", choice: "carry" }, { order_id: "0001", choice: "carry" }], []))
      .toEqual({ ok: false, error: REOPEN_CHOICE_STALE_MESSAGE });
  });

  it("splits carry and decline and follows the carried sent quote", () => {
    const jobs = [job("0001"), job("0002")];
    const plan = planReopen(lead(), jobs, [
      { order_id: "0001", choice: "carry" },
      { order_id: "0002", choice: "decline", reason: "Price / Budget" },
    ], []);
    expect(plan).toEqual({
      ok: true, newCycle: 2, carry: ["0001"], decline: [{ orderId: "0002", reason: "Price / Budget" }], bringBack: [],
      consequence: "Moves to Decision Pending — follows DW-2026-0001.",
    });
  });

  it("brings back only declined jobs of the closing enquiry, once each", () => {
    const jobs = [job("0001", { stage: "declined" }), job("0002", { stage: "declined", lead_cycle: 0 })];
    expect(planReopen(lead(), jobs, [], ["0001", "0001"])).toMatchObject({ ok: true, bringBack: ["0001"], consequence: "Moves to Decision Pending — follows DW-2026-0001." });
    expect(planReopen(lead(), jobs, [], ["0002"])).toEqual({ ok: false, error: REOPEN_CHOICE_STALE_MESSAGE });
  });

  it("refuses before validating choices when the lead is not closed", () => {
    expect(planReopen(lead({ funnel_stage: "Collect Deposit", lead_status: "Unresponsive" }), [job("0001")], [], []))
      .toEqual({ ok: false, error: REOPEN_NOT_CLOSED_MESSAGE });
  });
});

describe("reopenConsequence", () => {
  it("names the stage the carried job puts the lead in", () => {
    expect(reopenConsequence([job("0001", { current_status: "order_recorded" })])).toBe("Moves to Send Quotation — follows DW-2026-0001.");
    expect(reopenConsequence([])).toBe("Starts at Qualify Lead, due today.");
  });
});

describe("closedLeadStripText", () => {
  it("steers to Reopen with the closure reason for Lost / Not Qualified only", () => {
    expect(closedLeadStripText({ funnel_stage: "Lost", closure_reason: "Price / Budget" })).toBe("This enquiry is closed — Lost · Price / Budget. Reopen it to start a new enquiry for this customer.");
    expect(closedLeadStripText({ funnel_stage: "Won", closure_reason: "Price / Budget" })).toBe("This enquiry is closed — Won. Reopen it to start a new enquiry for this customer.");
  });
});
