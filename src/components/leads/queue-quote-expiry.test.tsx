import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { QueueQuoteExpiryAction } from "@/lib/leads/queue-quote-expiry";

const batchEdit = vi.hoisted(() => ({ selection: null as null | Record<string, unknown> }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn(), forward: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/leads",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/lib/actions/leads", () => ({ archiveLead: vi.fn() }));
vi.mock("@/lib/actions/leads-remark", () => ({ saveLeadRemark: vi.fn() }));
vi.mock("@/components/leads/batch-edit-context", () => ({
  useBatchEdit: () => batchEdit.selection ? { selection: batchEdit.selection } : null,
  batchRowDomId: (id: string, variant: string) => `batch-${variant}-${id}`,
  batchFieldDomId: (id: string, field: string, variant: string) => `batch-${variant}-${id}-${field}`,
}));
vi.mock("@/components/leads/phase16-forms", () => ({
  QuickEditLead: ({ lead, trigger = "edit" }: { lead: { name: string }; trigger?: string }) => trigger === "name" ? <span>{lead.name}</span> : <button type="button">{trigger === "view" ? "View" : "Edit"}</button>,
}));
vi.mock("@/components/orders/decline-quote-dialog", () => ({
  DeclineQuoteDialog: ({ quotes }: { quotes: { id: string; displayId: string }[] }) => <button type="button">Decline {quotes[0]?.displayId}</button>,
}));

import { BatchLeadCard } from "./batch-lead-card";
import { EditableLeadRow } from "./editable-lead-row";

const lead = {
  id: "00000000-0000-4000-8000-000000000101",
  lead_ref: "WA-0101",
  name: "Bren Tan",
  funnel_stage: "Collect Deposit" as const,
  lead_status: "Active",
  last_outcome: null,
  contact_channel: "Telegram",
  action_detail: null,
  next_action_date_text: null,
  assigned_consultant_id: "consultant-1",
  owner_id: null,
  readiness_score: 2,
  commercial_value_score: 3,
  engagement_quality_score: 2,
  priority_score: 48,
  priority_class: "C",
  priority_value_cents: 100000,
};

const expiry: QueueQuoteExpiryAction = {
  jobId: "00000000-0000-4000-8000-000000000202",
  displayId: "DW-2026-0002",
  validUntil: "2026-12-08",
  consultantId: "consultant-1",
  message: "Quote DW-2026-0002 expired — extend or mark declined",
  canExtend: true,
  canDecline: true,
  help: null,
};
const clean = (html: string) => html.replace(/<!-- -->/g, "");

beforeEach(() => {
  batchEdit.selection = null;
});

describe("card bulk selection affordance", () => {
  const renderCards = () => clean(renderToStaticMarkup(<>
    <BatchLeadCard lead={lead} consultants={[]} actionLabel="Push for Deposit" dueLabel="No Date" quoteExpiry={null}/>
    <BatchLeadCard lead={{ ...lead, id: "00000000-0000-4000-8000-000000000102", lead_ref: "WA-0102", name: "Alicia Lim" }} consultants={[]} actionLabel="Push for Deposit" dueLabel="No Date" quoteExpiry={null}/>
  </>));

  it("omits card checkboxes in browse mode and reveals one checked checkbox per card in selection mode", () => {
    expect(renderCards()).not.toContain('type="checkbox"');

    batchEdit.selection = {
      busy: false,
      gridActive: false,
      cardMode: true,
      selectedCount: 2,
      isSelected: () => true,
      toggleLead: vi.fn(),
    };
    const html = renderCards();

    expect(html.match(/type="checkbox"/g)).toHaveLength(2);
    expect(html.match(/checked=""/g)).toHaveLength(2);
    expect(html).toContain('aria-label="Select Bren Tan for bulk update"');
    expect(html).toContain('aria-label="Select Alicia Lim for bulk update"');
  });
});

describe("active queue expired quote prompt", () => {
  it("renders the earliest expiry with extend and decline actions in the mobile card", () => {
    const html = clean(renderToStaticMarkup(
      <BatchLeadCard lead={lead} consultants={[]} actionLabel="Push for Deposit" dueLabel="No Date" quoteExpiry={expiry}/>,
    ));

    expect(html).toContain("Quote DW-2026-0002 expired — extend or mark declined");
    expect(html).toContain("Valid until 2026-12-08");
    expect(html).toContain(`href="/orders/${expiry.jobId}?focus=expiry"`);
    expect(html).toContain("Extend");
    expect(html).toContain("Decline DW-2026-0002");
    expect(html).not.toContain("The initial quote window has passed");
  });

  it("renders the same actionable expiry in the desktop table row", () => {
    const html = clean(renderToStaticMarkup(
      <table><tbody><EditableLeadRow lead={lead} consultants={[]} variant="all" ownerName="Alicia" actionLabel="Push for Deposit" dueLabel="No Date" quoteExpiry={expiry}/></tbody></table>,
    ));

    expect(html).toContain("Quote DW-2026-0002 expired — extend or mark declined");
    expect(html).toContain("Valid until 2026-12-08");
    expect(html).toContain(`href="/orders/${expiry.jobId}?focus=expiry"`);
    expect(html).toContain("Extend");
    expect(html).toContain("Decline DW-2026-0002");
    expect(html).not.toContain("The initial quote window has passed");
  });

  it("opens the quote with the detail-page guidance when the viewer cannot mutate it", () => {
    const readOnly = { ...expiry, canExtend: false, canDecline: false, help: "Ask Alicia or an admin to extend or decline it" };
    const html = clean(renderToStaticMarkup(
      <BatchLeadCard lead={lead} consultants={[]} actionLabel="Push for Deposit" dueLabel="No Date" quoteExpiry={readOnly}/>,
    ));

    expect(html).toContain(`href="/orders/${expiry.jobId}"`);
    expect(html).toContain("Open DW-2026-0002");
    expect(html).toContain("Ask Alicia or an admin to extend or decline it.");
    expect(html).not.toContain("Decline DW-2026-0002");
  });
});
