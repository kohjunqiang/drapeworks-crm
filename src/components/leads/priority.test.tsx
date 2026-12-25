import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { PriorityBreakdown } from "./priority";

const lead = {
  readiness_score: 4,
  commercial_value_score: 5,
  engagement_quality_score: 5,
  priority_score: 92,
  priority_class: "A",
  renovation_buying_stage: "Keys Collected",
  priority_value_cents: 200000,
  priority_value_from_quotes: false,
  engagement_quality: "High",
};

describe("PriorityBreakdown", () => {
  it("uses lg:grid-cols-1 only in the side column", () => {
    const wide = renderToStaticMarkup(<PriorityBreakdown lead={lead}/>);
    const side = renderToStaticMarkup(<PriorityBreakdown lead={lead} sideColumn/>);

    expect(wide).toContain('class="mt-3 grid gap-3 sm:grid-cols-3"');
    expect(wide).not.toContain("lg:grid-cols-1");
    expect(side).toContain('class="mt-3 grid gap-3 sm:grid-cols-3 lg:grid-cols-1"');
  });
});
