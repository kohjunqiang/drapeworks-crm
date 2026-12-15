"use client";

import Link from "next/link";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { useLeadBulkSelection } from "@/components/leads/bulk-selection";
import { deriveActionRequired, deriveDueStatus } from "@/lib/leads/funnel-engine";
import { FUNNEL_STAGES, type FunnelStage, type LeadOutcome } from "@/lib/leads/funnel-types";
import { ACTION_FILTERS, ACTIVE_QUEUE_EXCLUDED_STAGES, DUE_FILTERS, selectedFilterValues, validFilterDate, workspaceQueryKey, type LeadWorkspaceParams } from "@/lib/leads/workspace-filters";
import type { SgDate } from "@/lib/leads/sg-date";

export type LeadRowState = {
  funnel_stage: FunnelStage;
  last_outcome: LeadOutcome | null;
  next_action_date: SgDate | null;
  owner_id: string | null;
};

export type LeadRowNotice = {
  id: string;
  name: string;
  message: string;
  kind: "saved" | "error";
  returnTo?: string;
  after?: LeadRowState;
  href?: string;
  linkLabel?: string;
};

type FeedbackScope = { params: LeadWorkspaceParams; owner?: string; today: SgDate };

export function removedLeadReason(after: LeadRowState | undefined, { params, owner, today }: FeedbackScope): string {
  if (!after) return "The lead is no longer on this page.";
  if (params.view === "work" && ACTIVE_QUEUE_EXCLUDED_STAGES.some(stage => stage === after.funnel_stage)) return "It left the active queue after closing.";
  if (owner === "unassigned" && after.owner_id) return "It left Unassigned because an owner was set.";
  if (owner && owner !== "unassigned" && owner !== after.owner_id) return params.owner === "me"
    ? "It left My queue because it was assigned to someone else." : "It no longer matches the owner filter.";

  const stages = selectedFilterValues(params.stage, FUNNEL_STAGES);
  if (stages.length && !stages.includes(after.funnel_stage)) return "It no longer matches the stage filter.";
  if (params.outcome && params.outcome !== after.last_outcome) return "It no longer matches the outcome filter.";

  const action = deriveActionRequired(after, today);
  const due = deriveDueStatus(action, after.next_action_date, today);
  if (DUE_FILTERS.some(value => value === params.due) && params.due !== due) return `Its due status is now ${due}, so it left the current view.`;
  if (ACTION_FILTERS.some(value => value === params.action) && params.action !== action) return "It no longer matches the action filter.";
  if ((validFilterDate(params.next_from) && (!after.next_action_date || after.next_action_date < params.next_from))
    || (validFilterDate(params.next_to) && (!after.next_action_date || after.next_action_date > params.next_to))) {
    return "It no longer matches the next action date range.";
  }
  return "The lead is no longer on this page.";
}

const FeedbackContext = createContext<((notice: LeadRowNotice) => void) | null>(null);

export function useLeadRowFeedback() {
  return useContext(FeedbackContext);
}

export function LeadRowFeedbackProvider({ scope, visibleLeadIds, children }: { scope: FeedbackScope; visibleLeadIds: string[]; children: ReactNode }) {
  const scopeKey = workspaceQueryKey(scope.params);
  const [received, setReceived] = useState<{ scopeKey: string; notice: LeadRowNotice } | null>(null);
  if (received && received.scopeKey !== scopeKey) setReceived(null);
  const notice = received?.scopeKey === scopeKey ? received.notice : null;
  const busy = useLeadBulkSelection()?.busy ?? false;
  const removed = !!notice && !busy && !visibleLeadIds.includes(notice.id);
  const shown = notice && (notice.kind === "saved" || removed) ? notice : null;
  useEffect(() => {
    if (!shown || busy || !shown.returnTo) return;
    const frame = window.requestAnimationFrame(() => {
      const controls = document.querySelectorAll<HTMLElement>(`[data-lead-control="${CSS.escape(shown.returnTo ?? "")}"]`);
      const trigger = [...controls].find(control => control.getClientRects().length > 0 && !control.matches(":disabled"));
      const position = trigger?.getBoundingClientRect();
      const inViewport = position !== undefined && position.top >= 0 && position.bottom <= window.innerHeight;
      (trigger ?? document.getElementById("lead-results-heading"))?.focus({ preventScroll: inViewport });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [shown, busy]);

  return <FeedbackContext.Provider value={notice => setReceived({ scopeKey, notice })}>
    {shown && <div role={shown.kind === "error" ? "alert" : "status"}
      className={`sticky top-2 z-30 mb-2 ml-auto flex w-full max-w-md items-start justify-between gap-2 rounded-lg border p-2.5 text-sm shadow-sm ${shown.kind === "error" ? "border-amber-200 bg-amber-50 text-amber-950" : "border-teal-200 bg-teal-50 text-teal-950"}`}>
      <div className="min-w-0 break-words">
        <p><strong>{shown.name}</strong> · {shown.message}</p>
        {removed && <p>{removedLeadReason(shown.after, scope)}</p>}
        <Link href={shown.href ?? `/leads/${shown.id}`} className="inline-flex font-medium underline">{shown.linkLabel ?? "Open lead"}</Link>
      </div>
      <button type="button" aria-label="Dismiss lead update" onClick={() => setReceived(null)} className="inline-grid min-h-10 min-w-10 shrink-0 place-items-center rounded-md hover:bg-black/5 focus-visible:outline-2">
        <X aria-hidden="true" className="size-4"/>
      </button>
    </div>}
    {children}
  </FeedbackContext.Provider>;
}
