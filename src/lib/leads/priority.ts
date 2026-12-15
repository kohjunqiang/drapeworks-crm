/** Current sales attention assessment, independent of funnel/status/action logic. */
export const BUYING_STAGES = ["Pre-Keys", "Keys Collected", "3D / Design Completed", "Carpentry Completed", "Move-In Within 2 Months"] as const;
export const ENGAGEMENT_QUALITIES = ["Low", "Medium", "High"] as const;
export const PRIORITY_CLASSES = ["A", "B", "C", "D", "Pending"] as const;
export type PriorityClass = "A" | "B" | "C" | "D";
export interface PriorityInput {
  funnel_stage?: string | null;
  renovation_buying_stage?: string | null;
  engagement_quality?: string | null;
  /** Test oracle input only (the frozen Phase 15 policy); app code uses priority_value_cents. */
  latest_quote_cents?: number | null;
  /** Phase 18 §E: the live sent quotes' sum, else the estimated value. */
  priority_value_cents?: number | null;
  /** Whether priority_value_cents came from live sent quotes. */
  priority_value_from_quotes?: boolean;
  estimated_value_cents?: number | null;
}
export const PRIORITY_MEANINGS = {
  A: { label: "Highest Priority", explanation: "High-potential opportunity that deserves immediate and personalised sales attention." },
  B: { label: "Active Priority", explanation: "Good active opportunity. Maintain momentum and convert efficiently." },
  C: { label: "Nurture", explanation: "Real opportunity, but lower current urgency/value. Manage through structured nurture." },
  D: { label: "Low Priority", explanation: "Currently low priority. Handle efficiently and reassess if the opportunity improves." },
} as const;
export const ENGAGEMENT_HELP = {
  Low: "Difficult to get responses; ignores questions, gives vague or incomplete answers, mainly collects prices, or provides little useful information.",
  Medium: "Replies normally, provides enough information, makes a genuine enquiry and asks some relevant questions.",
  High: "Highly responsive; proactively asks relevant questions, shares plans, measurements or renovation details, and seriously discusses appointments, samples or quotations.",
} as const;
/**
 * The priority fields readPriority reads. Readiness and engagement are the
 * stored generated scores; the commercial score, total and class come from
 * withLeadValue.
 */
export interface StoredPriority {
  readiness_score: number | null;
  commercial_value_score: number | null;
  engagement_quality_score: number | null;
  priority_score: number | null;
  priority_class: string | null;
}
export function readPriority(lead: StoredPriority): Omit<StoredPriority, "priority_class"> & { priority_class: PriorityClass | null; missing: string[] } {
  const missing = [
    lead.readiness_score === null ? "Renovation / Buying Stage" : null,
    lead.commercial_value_score === null ? "Order Value" : null,
    lead.engagement_quality_score === null ? "Engagement Quality" : null,
  ].filter((value): value is string => value !== null);
  const category = lead.priority_class;
  return {
    readiness_score: lead.readiness_score,
    commercial_value_score: lead.commercial_value_score,
    engagement_quality_score: lead.engagement_quality_score,
    priority_score: lead.priority_score,
    priority_class: category === "A" || category === "B" || category === "C" || category === "D" ? category : null,
    missing,
  };
}
export function isClosedLeadStage(stage: string) {
  return stage === "Won" || stage === "Lost" || stage === "Not Qualified";
}
export function comparePriority(a: Pick<StoredPriority, "priority_score">, b: Pick<StoredPriority, "priority_score">) {
  return (b.priority_score ?? -1) - (a.priority_score ?? -1);
}

/**
 * Commercial value band of the frozen scoring policy (20260915160000): the
 * same thresholds as the generated column, applied to the Phase 18 value.
 */
export function commercialValueScore(cents: number | null | undefined): number | null {
  if (cents == null || !Number.isSafeInteger(cents) || cents < 0) return null;
  return cents < 60000 ? 1 : cents < 90000 ? 2 : cents < 120000 ? 3 : cents < 180000 ? 4 : 5;
}

/** The scores withLeadValue computes rather than reads from the lead. */
type ComputedPriorityKey = "commercial_value_score" | "priority_score" | "priority_class";

/**
 * Phase 18 §E: priority uses the sum of the current enquiry's live sent
 * quotes, else the estimated value. Readiness and engagement stay the stored
 * generated scores; the commercial score, total and class are re-scored from
 * the value with the frozen policy, because a generated column cannot read
 * the quote store. Phase 18D: the lead need not carry the three computed
 * scores (their generated columns are retiring); any it does carry are
 * replaced.
 */
export function withLeadValue<T extends Pick<StoredPriority, "readiness_score" | "engagement_quality_score">>(
  lead: T,
  valueCents: number | null,
  fromQuotes: boolean,
): Omit<T, ComputedPriorityKey> & Pick<StoredPriority, ComputedPriorityKey> & { priority_value_cents: number | null; priority_value_from_quotes: boolean } {
  const commercial = commercialValueScore(valueCents);
  const total = lead.readiness_score === null || commercial === null || lead.engagement_quality_score === null
    ? null
    : lead.readiness_score * 8 + commercial * 8 + lead.engagement_quality_score * 4;
  const priorityClass = total === null ? null : total >= 80 ? "A" : total >= 65 ? "B" : total >= 45 ? "C" : "D";
  return {
    ...lead,
    commercial_value_score: commercial,
    priority_score: total,
    priority_class: priorityClass,
    priority_value_cents: valueCents,
    priority_value_from_quotes: fromQuotes,
  };
}
