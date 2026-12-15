import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { db } from "@/lib/db/kysely";
import { closureValueCentsSql } from "./financial-values-query";
import { calculateFinancialValues, type FinancialClosure } from "./financial-values";

describe("closureValueCentsSql", () => {
  it("falls back to the lead estimate only for the closure's own current cycle", () => {
    const compiled = closureValueCentsSql().compile(db);
    const text = compiled.sql.replace(/\s+/g, " ");

    // The estimate fallback is gated on the event belonging to the lead's
    // current cycle, with the same null-safe comparison cycles use everywhere.
    expect(text).toContain("case when event.cycle is not distinct from leads.cycle then leads.estimated_value_cents end");
    // The estimate appears only inside that gate — never as an unconditional
    // coalesce fallback for older losses.
    expect(text.match(/leads\.estimated_value_cents/g)).toHaveLength(1);
    // Declined quotes remain keyed to the enquiry that closed, not the lead.
    expect(text).toContain("o.lead_cycle is not distinct from event.cycle");
  });

  it("counts an older loss without declined quotes as missing instead of borrowing the current estimate", () => {
    const now = new Date("2026-12-20T12:00:00+08:00");
    // What the query yields for one repeated lead: the older loss has no
    // declined quotes of its own and no longer inherits the lead's current
    // estimate, while the current-cycle loss still does.
    const closures: FinancialClosure[] = [
      { lead_id: "repeat", cycle: 1, to_stage: "Lost", from_stage: "Decision Pending", changed_at: "2026-12-01T10:00:00+08:00", value_cents: null },
      { lead_id: "repeat", cycle: 2, to_stage: "Lost", from_stage: "Send Quotation", changed_at: "2026-12-05T10:00:00+08:00", value_cents: 80000 },
    ];

    const result = calculateFinancialValues(closures, [], { now });

    expect(result).toMatchObject({ lostCents: 80000, lostLeadCount: 1, missingQuoteLeadCount: 1 });
  });

  it("still values an older loss by its own declined quotes when the query supplies them", () => {
    const now = new Date("2026-12-20T12:00:00+08:00");
    const closures: FinancialClosure[] = [
      { lead_id: "repeat", cycle: 1, to_stage: "Lost", from_stage: "Decision Pending", changed_at: "2026-12-01T10:00:00+08:00", value_cents: 55000 },
      { lead_id: "repeat", cycle: 2, to_stage: "Lost", from_stage: "Send Quotation", changed_at: "2026-12-05T10:00:00+08:00", value_cents: 80000 },
    ];

    const result = calculateFinancialValues(closures, [], { now });

    expect(result).toMatchObject({ lostCents: 135000, lostLeadCount: 1, missingQuoteLeadCount: 0 });
  });
});
