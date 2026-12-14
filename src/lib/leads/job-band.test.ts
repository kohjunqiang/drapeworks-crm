import { describe, expect, it } from "vitest";

import { bandRefusal, followedJobFor, guardErrorMessage, jobBand, liveJobs, liveLeadWriteError } from "./job-band";

// Phase 18 §D band table and the refusal copy variants (PM S9 / UI B).

const job = (display_id: string, stage: string, current_status: string, day = 1) => ({
  id: `00000000-0000-4000-8000-00000000000${day}`, display_id, stage, current_status,
  created_at: new Date(`2026-12-0${day}T02:00:00Z`),
});
const sent = job("DW-2026-0301", "quote", "quotation_sent");
const draft = job("DW-2026-0302", "quote", "order_recorded", 2);
const order = job("DW-2026-0303", "order", "deposit_received", 3);
const declined = job("DW-2026-0304", "declined", "quotation_sent", 4);

describe("jobBand", () => {
  it("has no lock without jobs or with every job declined", () => {
    expect(jobBand([])).toEqual({ kind: "none" });
    expect(jobBand([declined])).toEqual({ kind: "none" });
    expect(liveJobs([declined, sent])).toEqual([sent]);
  });

  it("locks to Won while any order exists, whatever else is live", () => {
    expect(jobBand([sent, draft, order])).toMatchObject({ kind: "order", job: order, allowed: ["Won"] });
  });

  it("locks to Decision Pending / Collect Deposit for a sent quote, over a draft", () => {
    expect(jobBand([draft, sent])).toMatchObject({ kind: "sent", job: sent, allowed: ["Decision Pending", "Collect Deposit"] });
  });

  it("locks to Send Quotation for a submitted but unsent quote", () => {
    expect(jobBand([draft, declined])).toMatchObject({ kind: "draft", job: draft, allowed: ["Send Quotation"] });
  });

  it("follows the newest job of the deciding kind", () => {
    const newer = job("DW-2026-0305", "quote", "quotation_sent", 5);
    expect(followedJobFor(jobBand([sent, newer]))).toEqual({ id: newer.id, displayId: "DW-2026-0305", kind: "quote" });
    expect(followedJobFor(jobBand([order]))).toMatchObject({ kind: "order" });
    expect(followedJobFor(jobBand([]))).toBeNull();
  });
});

describe("bandRefusal copy variants", () => {
  it("allows a stage inside the band and any stage without a lock", () => {
    expect(bandRefusal([sent], "Collect Deposit")).toBeNull();
    expect(bandRefusal([declined], "Lost")).toBeNull();
  });

  it.each(["Lost", "Not Qualified"])("tells the consultant to decline the quote for %s", (target) => {
    expect(bandRefusal([sent], target)).toBe("This lead follows quote DW-2026-0301. Decline the quote to mark it lost.");
    expect(bandRefusal([draft], target)).toBe("This lead follows quote DW-2026-0302. Decline the quote to mark it lost.");
  });

  it("refuses Won without an order", () => {
    expect(bandRefusal([sent], "Won")).toBe("This lead follows quote DW-2026-0301. It becomes Won when an admin records the deposit.");
  });

  it("refuses an earlier stage", () => {
    expect(bandRefusal([draft], "Book Appointment")).toBe("This lead follows quote DW-2026-0302 and can't move before Send Quotation.");
    expect(bandRefusal([sent], "Send Quotation")).toBe("This lead follows quote DW-2026-0301 and can't move before Decision Pending.");
  });

  it("explains that a draft quote moves on when it is confirmed sent", () => {
    expect(bandRefusal([draft], "Decision Pending")).toBe("This lead follows quote DW-2026-0302. It moves to Decision Pending when the quote is confirmed sent.");
  });

  it("keeps a lead that follows an order Won", () => {
    expect(bandRefusal([order, sent], "Lost")).toBe("This lead follows order DW-2026-0303 and stays Won.");
    expect(bandRefusal([order], "Won")).toBeNull();
  });
});

describe("guardErrorMessage", () => {
  const guard = (target: string) =>
    Object.assign(new Error(`lead_stage_owned_by_job: cannot move this lead to ${target} while job DW-2026-0301 owns its stage`), { code: "P18BG" });

  it("maps the database guard to the same copy as the pre-check", () => {
    expect(guardErrorMessage(guard("Lost"), "Lost")).toBe("This lead follows quote DW-2026-0301. Decline the quote to mark it lost.");
    expect(guardErrorMessage(guard("Won"), "Won")).toBe("This lead follows quote DW-2026-0301. It becomes Won when an admin records the deposit.");
    expect(guardErrorMessage(guard("Qualify Lead"), "Qualify Lead")).toBe("This lead follows quote or order DW-2026-0301, so its stage can't move there by hand.");
  });

  it("recognises the guard by message when the code is missing", () => {
    expect(guardErrorMessage(new Error("lead_stage_owned_by_job: cannot move this lead to Lost while job DW-2026-0301 owns its stage"), "Lost"))
      .toContain("Decline the quote");
  });

  it("ignores any other error", () => {
    expect(guardErrorMessage(new Error("deadlock detected"), "Lost")).toBeNull();
    expect(guardErrorMessage(null, "Lost")).toBeNull();
  });
});

describe("liveLeadWriteError", () => {
  it("maps the one-live-lead unique race to the reload copy", () => {
    const byConstraint = Object.assign(new Error("duplicate key"), {
      code: "23505",
      constraint: "leads_one_live_per_customer_idx",
    });
    const byMessage = Object.assign(new Error("duplicate key value violates unique constraint \"leads_one_live_per_customer_idx\""), {
      code: "23505",
    });
    expect(liveLeadWriteError(byConstraint)).toBe("This customer already has an open lead. Reload the page and open it instead.");
    expect(liveLeadWriteError(byMessage)).toBe("This customer already has an open lead. Reload the page and open it instead.");
  });

  it("keeps the guard mapping and ignores unrelated or differently constrained errors", () => {
    const guard = Object.assign(new Error("lead_stage_owned_by_job: cannot move this lead to Lost while job DW-2026-0301 owns its stage"), { code: "P18BG" });
    expect(liveLeadWriteError(guard, "Lost")).toBe("This lead follows quote DW-2026-0301. Decline the quote to mark it lost.");
    expect(liveLeadWriteError(Object.assign(new Error("duplicate key"), { code: "23505", constraint: "orders_submission_key_unique" }))).toBeNull();
    expect(liveLeadWriteError(new Error("deadlock detected"))).toBeNull();
  });
});
