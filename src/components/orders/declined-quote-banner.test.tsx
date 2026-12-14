import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("@/lib/actions/quote-decline", () => ({ undeclineQuote: vi.fn() }));

import { UNDECLINE_CLOSED_LEAD_MESSAGE } from "@/lib/orders/decline";
import { DeclinedQuoteBanner } from "./declined-quote-banner";

const props = {
  orderId: "order-1",
  displayId: "DW-2099-0001",
  declinedAt: "2026-12-01T04:00:00.000Z",
  declinedByName: "Fixture Admin",
  reason: "Competitor",
  note: null,
  canUndecline: true,
};

// PM-B3: the undo path for a quote the repair (or anyone) declined into an
// earlier enquiry.
describe("DeclinedQuoteBanner", () => {
  it("offers admins Un-decline for an earlier-enquiry quote while the lead is open", () => {
    const html = renderToStaticMarkup(<DeclinedQuoteBanner {...props} earlierEnquiry leadClosed={false} />);
    expect(html).toContain(">Un-decline</button>");
    expect(html).not.toContain("From an earlier enquiry");
  });

  it("tells admins to reopen first when the lead is closed", () => {
    const html = renderToStaticMarkup(<DeclinedQuoteBanner {...props} earlierEnquiry leadClosed />);
    expect(UNDECLINE_CLOSED_LEAD_MESSAGE).toBe("Reopen the lead, then un-decline this quote");
    expect(html).toContain("From an earlier enquiry — reopen the lead, then un-decline this quote.");
    expect(html).not.toContain(">Un-decline</button>");
  });

  it("keeps Un-decline for a current-enquiry quote and hides it from non-admins", () => {
    expect(renderToStaticMarkup(<DeclinedQuoteBanner {...props} earlierEnquiry={false} leadClosed />)).toContain(">Un-decline</button>");
    expect(renderToStaticMarkup(<DeclinedQuoteBanner {...props} canUndecline={false} earlierEnquiry leadClosed={false} />)).not.toContain("Un-decline");
  });
});
