import { describe, expect, it } from "vitest";

import { isPastCustomer } from "./past-customer";

// Phase 18 §F / PM N12: Past customer = the lead has an Order in an EARLIER enquiry.

describe("isPastCustomer", () => {
  it("is true once an earlier enquiry holds an order", () => {
    expect(isPastCustomer({ cycle: 2 }, [{ stage: "order", lead_cycle: 1 }])).toBe(true);
  });

  it("ignores the current enquiry's own order", () => {
    expect(isPastCustomer({ cycle: 1 }, [{ stage: "order", lead_cycle: 1 }])).toBe(false);
  });

  it("ignores quotes, declined jobs, drafts and unlinked jobs", () => {
    expect(isPastCustomer({ cycle: 3 }, [
      { stage: "quote", lead_cycle: 1 },
      { stage: "declined", lead_cycle: 2 },
      { stage: "order", lead_cycle: 1, is_draft: true },
      { stage: "order", lead_cycle: null },
    ])).toBe(false);
  });
});
