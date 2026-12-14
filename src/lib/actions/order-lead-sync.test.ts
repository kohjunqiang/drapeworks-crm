import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import * as statusFlow from "@/lib/status-flow";

// Phase 18 §E: the app no longer syncs a job's status onto its lead. The
// database derive trigger moves the lead from its current-cycle jobs, so the
// six former sync sites must not write the lead's stage, stage events or
// quote fields, and the mapping helpers and appointment fallback are gone.
// (Behavioural "no lead write" checks live beside each action's own tests:
// quotations.test.ts, order-customer.test.ts, leads-mark-won.test.ts.)

const FORMER_SYNC_SITES = [
  "src/lib/actions/status.ts",
  "src/lib/actions/quotations.ts",
  "src/lib/actions/orders.ts",
  "src/lib/actions/order-customer.ts",
  "src/lib/invoices/service.ts",
];

const source = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");

describe("order → lead sync removal", () => {
  it.each(FORMER_SYNC_SITES)("%s writes no lead stage, stage event or quote field", (file) => {
    const text = source(file);
    expect(text).not.toMatch(/insertInto\(\s*"lead_stage_events"\s*\)/);
    expect(text).not.toMatch(/\bfunnel_stage\s*:/);
    expect(text).not.toMatch(/\b(latest_quote_cents|quotation_sent_at|quote_valid_days|quotation_breakdown)\s*:/);
  });

  it("removes the order-status → lead-stage mapping helpers", () => {
    expect("leadMilestoneForOrderStatus" in statusFlow).toBe(false);
    expect("leadStateForRevertedOrderStatus" in statusFlow).toBe(false);
  });

  it("removes the appointment fallback that resolved a lead for an order", () => {
    expect(source("src/lib/actions/order-customer.ts")).not.toMatch(/resolveLeadForOrderSync/);
  });
});
