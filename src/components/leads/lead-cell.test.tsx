import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { LeadCell, LeadCellRecovery, type LeadCellRecord } from "./lead-cell";
import { removedLeadReason } from "./lead-row-feedback";

vi.mock("@/components/leads/batch-edit-context", () => ({ useBatchEdit: () => null }));
vi.mock("@/components/orders/decline-quote-dialog", () => ({ DeclineQuoteDialog: () => null }));

const row: LeadCellRecord = {
  id: "test-lead", name: "Test customer", version: "2026-12-15 11:00:00.123456+08", funnel_stage: "Qualify Lead",
  last_outcome: null, next_action_date: null, owner_id: null, remark: null,
};

describe("inline lead cell triggers", () => {
  it("labels the keyboard-operable stage and blank outcome, owner and next date controls", () => {
    const markup = renderToStaticMarkup(<>
      <LeadCell lead={row} column={{ kind: "stage" }}/>
      <LeadCell lead={row} column={{ kind: "outcome" }}/>
      <LeadCell lead={row} column={{ kind: "owner", name: "Unassigned", options: [] }}/>
      <LeadCell lead={row} column={{ kind: "next_action_date", today: "2026-12-15" }}/>
    </>);
    expect(markup).toContain('aria-label="Edit stage for Test customer"');
    expect(markup).toContain('aria-label="Edit outcome for Test customer"');
    expect(markup).toContain('aria-label="Edit owner for Test customer"');
    expect(markup).toContain('aria-label="Edit next action date for Test customer"');
    expect(markup).toContain("No outcome");
    expect(markup).toContain("Unassigned");
    expect(markup).toContain("Set date");
  });

  it("renders a closed lead's value without offering an inline mutation", () => {
    const markup = renderToStaticMarkup(<LeadCell lead={{ ...row, funnel_stage: "Won" }} column={{ kind: "stage" }}/>);
    expect(markup).toContain("Won");
    expect(markup).not.toContain("<button");
  });
});

describe("inline lead recovery", () => {
  it("shows the quote link to everyone and decline only when the action grants it", () => {
    const failure = { ok: false, code: "stage_locked", error: "This lead follows quote Q-1.",
      job: { id: "quote-id", display_id: "Q-1", kind: "quote", can_decline: false } } as const;
    const props = { busy: false, onReload: vi.fn(), onDecline: vi.fn() };
    const readOnly = renderToStaticMarkup(<LeadCellRecovery failure={failure} {...props}/>);
    expect(readOnly).toContain('href="/orders/quote-id"');
    expect(readOnly).toContain("Open Q-1");
    expect(readOnly).not.toContain("Decline quote");
    expect(renderToStaticMarkup(<LeadCellRecovery failure={{ ...failure, job: { ...failure.job, can_decline: true } }} {...props}/>)).toContain("Decline quote");
  });

  it("shows reload for a stale lead", () => {
    const markup = renderToStaticMarkup(<LeadCellRecovery failure={{ ok: false, code: "conflict", error: "Reload before trying again." }}
      onReload={vi.fn()} onDecline={vi.fn()} busy={false}/>);
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("Reload lead");
  });

  it("explains why a saved lead left My queue or Overdue", () => {
    expect(removedLeadReason({ ...row, owner_id: "other" }, {
      params: { view: "work", owner: "me" }, owner: "viewer", today: "2026-12-15",
    })).toContain("left My queue");
    expect(removedLeadReason({ ...row, next_action_date: "2026-12-17" }, {
      params: { view: "work", due: "Overdue" }, today: "2026-12-15",
    })).toContain("now Upcoming");
  });
});
