import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn(), forward: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/customers/customer-1",
  useSearchParams: () => new URLSearchParams(),
}));

import type { CustomerEnquiryGroup } from "@/lib/customers/enquiry-groups";
import type { CustomerJobPaymentSummary } from "@/lib/customers/payment-history";
import type { EnquiryJob } from "@/lib/leads/enquiries";
import CustomerJobHistory from "./customer-job-history";

const clean = (html: string) => html.replace(/<!-- -->/g, "");

function job(id: string, over: Partial<EnquiryJob> = {}): EnquiryJob {
  return {
    id,
    displayId: `DW-2026-${id}`,
    cycle: 1,
    stage: "order",
    currentStatus: "installation_completed",
    productLine: "curtain",
    consultantId: null,
    totalCents: 240000,
    sentAt: null,
    validUntil: null,
    declinedReason: null,
    createdAt: "2026-12-01T02:00:00.000Z",
    ...over,
  };
}

function group(cycle: number, over: Partial<CustomerEnquiryGroup>): CustomerEnquiryGroup {
  return {
    leadId: "lead-1",
    leadRef: "WA-0101",
    cycle,
    current: false,
    outcome: null,
    from: null,
    to: null,
    jobs: [],
    ...over,
  };
}

const paymentSummary: CustomerJobPaymentSummary = {
  paidCents: 100000,
  outstandingCents: 140000,
  payments: [{
    kind: "balance",
    amountCents: 100000,
    receivedOn: "2026-12-15",
    sourceLabel: "Zoho payment PAY-22",
    stateLabel: null,
    stateClassName: null,
    inFlight: false,
    voided: false,
    voidReason: null,
  }],
};

describe("CustomerJobHistory", () => {
  it("preserves earlier jobless enquiries with their outcomes", () => {
    const html = clean(renderToStaticMarkup(<CustomerJobHistory
      groups={[
        group(3, { current: true, outcome: "Qualify Lead" }),
        group(2, { outcome: "Lost", from: "2026-03-01", to: "2026-04-02" }),
        group(1, { outcome: "Won", from: "2025-11-01", to: "2025-12-02" }),
      ]}
      showLeadRefs={false}
      notSubmitted={[]}
      unlinked={[]}
      paymentSummaries={{}}
    />));

    expect(html).toContain("Enquiry 3 (current)");
    expect(html).toContain("Enquiry 2");
    expect(html).toContain("ended Lost");
    expect(html).toContain("Enquiry 1");
    expect(html).toContain("ended Won");
    expect((html.match(/No quotes in this enquiry\./g) ?? []).length).toBe(3);
    expect(html).not.toContain("No quotes or orders yet.");
  });

  it("keeps the true empty state only when there is no enquiry or job history", () => {
    const html = clean(renderToStaticMarkup(<CustomerJobHistory
      groups={[]}
      showLeadRefs={false}
      notSubmitted={[]}
      unlinked={[]}
      paymentSummaries={{}}
    />));

    expect(html).toContain("No quotes or orders yet.");
  });

  it("keeps the empty state for a current jobless enquiry with no earlier history", () => {
    const html = clean(renderToStaticMarkup(<CustomerJobHistory
      groups={[group(1, { current: true, outcome: "Qualify Lead" })]}
      showLeadRefs={false}
      notSubmitted={[]}
      unlinked={[]}
      paymentSummaries={{}}
    />));

    expect(html).toContain("No quotes or orders yet.");
    expect(html).not.toContain("No quotes in this enquiry.");
  });

  it("shows paid, outstanding and payment records on an eligible order", () => {
    const html = clean(renderToStaticMarkup(<CustomerJobHistory
      groups={[group(1, { outcome: "Won", jobs: [job("0001")] })]}
      showLeadRefs={false}
      notSubmitted={[]}
      unlinked={[]}
      paymentSummaries={{ "0001": paymentSummary }}
    />));

    expect(html).toContain("DW-2026-0001");
    expect(html).toContain("S$2,400");
    expect(html).toContain("Paid");
    expect(html).toContain("S$1,000");
    expect(html).toContain("Outstanding");
    expect(html).toContain("S$1,400");
    expect(html).toContain("Zoho payment PAY-22");
    expect(html).toContain("15 Dec 2026");
    expect(html).toContain("sm:max-w-2xl");
  });

  it("shows an empty payment history explicitly on an eligible order", () => {
    const html = clean(renderToStaticMarkup(<CustomerJobHistory
      groups={[group(1, { outcome: "Won", jobs: [job("0002")] })]}
      showLeadRefs={false}
      notSubmitted={[]}
      unlinked={[]}
      paymentSummaries={{ "0002": { ...paymentSummary, paidCents: 0, outstandingCents: 240000, payments: [] } }}
    />));

    expect(html).toContain("Paid");
    expect(html).toContain("S$0");
    expect(html).toContain("Outstanding");
    expect(html).toContain("S$2,400");
    expect(html).toContain("No payments recorded yet.");
  });

  it("shows payment details for an eligible submitted Order even when it is not linked to an enquiry", () => {
    const unlinked = [{
      id: "unlinked-order",
      display_id: "DW-2026-0003",
      current_status: "deposit_received" as const,
      price_quoted_cents: 240000,
      created_at: new Date("2026-12-01T02:00:00Z"),
      is_draft: false,
      stage: "order" as const,
    }];
    const html = clean(renderToStaticMarkup(<CustomerJobHistory
      groups={[]}
      showLeadRefs={false}
      notSubmitted={[]}
      unlinked={unlinked}
      paymentSummaries={{ "unlinked-order": paymentSummary }}
    />));

    expect(html).toContain("Not linked to an enquiry");
    expect(html).toContain("Zoho payment PAY-22");
    expect(html).toContain("Outstanding");
  });

  it("does not attach payment details to quotes or unsubmitted drafts", () => {
    const groups = [group(1, { jobs: [job("quote-1", { stage: "quote", currentStatus: "quotation_sent" })] })];
    const draft = {
      id: "draft-1",
      display_id: "DW-2026-DRAFT",
      current_status: "order_recorded" as const,
      price_quoted_cents: 240000,
      created_at: new Date("2026-12-01T02:00:00Z"),
      is_draft: true,
      stage: "order" as const,
    };
    const html = clean(renderToStaticMarkup(<CustomerJobHistory
      groups={groups}
      showLeadRefs={false}
      notSubmitted={[draft]}
      unlinked={[]}
      paymentSummaries={{ "quote-1": paymentSummary, "draft-1": paymentSummary }}
    />));

    expect(html).toContain("Quote — not submitted");
    expect(html).not.toContain("Zoho payment PAY-22");
    expect(html).not.toContain("Outstanding");
  });
});
