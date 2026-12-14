import { describe, expect, it } from "vitest";

import {
  ADD_TO_ENQUIRY_DEFAULT_DAYS,
  addIsDefault,
  defaultEnquiryChoice,
  entryDecision,
  entryNeedsReopen,
  entryNotice,
  sameLineDecision,
  type EntryLead,
} from "./entry-rules";

// Phase 18 §C consultation-start table: which enquiry a new job joins.

const TODAY = "2026-12-14";
const lead = (over: Partial<EntryLead> = {}): EntryLead => ({
  leadId: "lead-1", leadRef: "MN-1", customerName: "Synthetic Customer", funnelStage: "Qualify Lead",
  cycleOrder: null, liveJobs: [], ...over,
});

describe("entryDecision (spec §C table)", () => {
  it.each(["Qualify Lead", "Attend Appointment", "Send Quotation", "Collect Deposit", "Decision Pending"])(
    "an open lead at %s joins its current enquiry", (stage) => {
      expect(entryDecision(lead({ funnelStage: stage }), null, TODAY)).toEqual({ ok: true });
    });

  it.each(["Lost", "Not Qualified"])("a %s lead must Reopen first", (stage) => {
    const decision = entryDecision(lead({ funnelStage: stage }), "add", TODAY);
    expect(decision).toMatchObject({ ok: false, offer: { kind: "reopen", leadId: "lead-1", stage } });
    if (!decision.ok) expect(decision.error).toContain("Reopen it to start a new enquiry");
  });

  it("a Won enquiry with an order asks Add or New, and accepts Add", () => {
    const won = lead({ funnelStage: "Won", cycleOrder: { displayId: "DW-2026-0007", orderedOn: "2026-12-01" } });
    expect(entryDecision(won, null, TODAY)).toMatchObject({ ok: false, offer: { kind: "choose", orderDisplayId: "DW-2026-0007", defaultChoice: "add" } });
    expect(entryDecision(won, "add", TODAY)).toEqual({ ok: true });
  });

  it("defaults to New enquiry once the enquiry's order is 30 days old", () => {
    const won = lead({ funnelStage: "Won", cycleOrder: { displayId: "DW-2026-0007", orderedOn: "2026-11-14" } });
    expect(entryDecision(won, null, TODAY)).toMatchObject({ ok: false, offer: { kind: "choose", defaultChoice: "new" } });
  });

  it("a manually-Won lead with no order only offers New enquiry (Reopen), even for Add", () => {
    const manual = lead({ funnelStage: "Won", cycleOrder: null });
    expect(entryDecision(manual, "add", TODAY)).toMatchObject({ ok: false, offer: { kind: "reopen", stage: "Won" } });
    expect(entryNeedsReopen(manual)).toBe(true);
  });
});

describe("addIsDefault / defaultEnquiryChoice", () => {
  it("treats an order under 30 days old as Add", () => {
    expect(ADD_TO_ENQUIRY_DEFAULT_DAYS).toBe(30);
    expect(addIsDefault("2026-11-15", TODAY)).toBe(true);
    expect(addIsDefault("2026-11-14", TODAY)).toBe(false);
  });

  it("preselects only for a Won enquiry that holds an order", () => {
    expect(defaultEnquiryChoice(lead({ funnelStage: "Won", cycleOrder: { displayId: "DW-1", orderedOn: "2026-12-10" } }), TODAY)).toBe("add");
    expect(defaultEnquiryChoice(lead({ funnelStage: "Won", cycleOrder: { displayId: "DW-1", orderedOn: "2026-10-01" } }), TODAY)).toBe("new");
    expect(defaultEnquiryChoice(lead({ funnelStage: "Won" }), TODAY)).toBeNull();
    expect(defaultEnquiryChoice(lead(), TODAY)).toBeNull();
    expect(defaultEnquiryChoice(null, TODAY)).toBeNull();
  });
});

describe("sameLineDecision (UI 14)", () => {
  const withCurtain = lead({ liveJobs: [{ displayId: "DW-2026-0010", productLine: "curtain" }] });

  it("asks before a second live curtain quote in the enquiry", () => {
    expect(sameLineDecision(withCurtain, "curtain", false)).toMatchObject({
      ok: false, offer: { kind: "same-line", productLine: "curtain", displayIds: ["DW-2026-0010"] },
    });
  });

  it("proceeds once confirmed", () => {
    expect(sameLineDecision(withCurtain, "curtain", true)).toEqual({ ok: true });
  });

  it("never prompts for curtain + mesh", () => {
    expect(sameLineDecision(withCurtain, "mesh", false)).toEqual({ ok: true });
  });
});

describe("entryNotice (UI 13)", () => {
  it("says an open lead's job joins the current enquiry", () => {
    expect(entryNotice(lead())).toBe("Joins Synthetic Customer's current enquiry (lead MN-1).");
  });

  it("is silent for closed and Won leads (they get the Reopen / Add-or-New controls)", () => {
    expect(entryNotice(lead({ funnelStage: "Lost" }))).toBeNull();
    expect(entryNotice(lead({ funnelStage: "Won" }))).toBeNull();
    expect(entryNotice(null)).toBeNull();
  });
});
