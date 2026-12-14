import { STATUS_COLOURS, STATUS_LABELS } from "@/lib/status-flow";
import type { FulfilmentStatus } from "@/lib/db/schema";

export const DECLINED_QUOTE_LABEL = "Quote — declined";
/** UI D / PM 5: a quote saved as a draft (is_draft) — one wording everywhere. */
export const NOT_SUBMITTED_QUOTE_LABEL = "Quote — not submitted";

// Phase 18 §C: a declined quote keeps its quote status underneath; the badge
// says "Quote — declined" in the muted slate variant (UI item 4). A draft
// (Save as draft) reads "Quote — not submitted".
export function StatusBadge({ status, declined = false, notSubmitted = false }: { status: FulfilmentStatus; declined?: boolean; notSubmitted?: boolean }) {
  return (
    <span
      className={`px-2 py-0.5 rounded text-xs font-medium ${declined || notSubmitted ? "bg-slate-100 text-slate-500" : STATUS_COLOURS[status]}`}
    >
      {declined ? DECLINED_QUOTE_LABEL : notSubmitted ? NOT_SUBMITTED_QUOTE_LABEL : STATUS_LABELS[status]}
    </span>
  );
}
