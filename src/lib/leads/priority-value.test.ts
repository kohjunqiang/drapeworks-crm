import { describe, expect, it } from "vitest";

import { commercialValueScore, withLeadValue } from "./priority";

// Phase 18 §E: priority's commercial value comes from the current enquiry's
// live sent quotes, else the estimated value, re-scored with the frozen bands.

const stored = {
  readiness_score: 5, commercial_value_score: 1, engagement_quality_score: 3, priority_score: 60, priority_class: "C",
};

describe("commercialValueScore", () => {
  it.each([
    [59_999, 1], [60_000, 2], [89_999, 2], [90_000, 3], [119_999, 3], [120_000, 4], [179_999, 4], [180_000, 5],
  ])("scores %i cents as %i", (cents, score) => {
    expect(commercialValueScore(cents)).toBe(score);
  });

  it("has no score without a value", () => {
    expect(commercialValueScore(null)).toBeNull();
    expect(commercialValueScore(-1)).toBeNull();
  });
});

describe("withLeadValue", () => {
  it("re-scores the total and class from the quote value", () => {
    expect(withLeadValue(stored, 200_000, true)).toMatchObject({
      commercial_value_score: 5, priority_score: 5 * 8 + 5 * 8 + 3 * 4, priority_class: "A",
      priority_value_cents: 200_000, priority_value_from_quotes: true,
    });
  });

  it("uses the estimate the same way and leaves the total empty without a value", () => {
    expect(withLeadValue(stored, 70_000, false)).toMatchObject({ commercial_value_score: 2, priority_score: 68, priority_class: "B", priority_value_from_quotes: false });
    expect(withLeadValue(stored, null, false)).toMatchObject({ commercial_value_score: null, priority_score: null, priority_class: null });
  });
});
