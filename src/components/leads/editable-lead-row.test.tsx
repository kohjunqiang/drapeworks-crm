import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// The real popup only mounts in a browser portal, so render its parts inline.
vi.mock("@base-ui/react/popover", () => {
  const Part = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return { Popover: { Root: Part, Trigger: Part, Portal: Part, Positioner: Part, Popup: Part, Title: Part } };
});
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/lib/actions/leads", () => ({ archiveLead: vi.fn() }));
vi.mock("@/components/leads/phase16-forms", () => ({ QuickEditLead: () => null }));
vi.mock("@/components/leads/bulk-selection", () => ({ LeadBulkSelectCheckbox: () => null, useLeadBulkSelection: () => null }));
vi.mock("@/components/leads/lead-cell", () => ({ LeadCell: () => null }));
vi.mock("@/components/leads/log-popover", () => ({ LogPopover: () => null }));
vi.mock("@/components/leads/remark-cell", () => ({ RemarkCell: () => null }));
vi.mock("@/components/leads/queue-quote-expiry", () => ({ QueueQuoteExpiryNotice: () => null }));

import type { FunnelStage } from "@/lib/leads/funnel-types";
import { LeadRowActions } from "./editable-lead-row";

const menuLinks = (stage: FunnelStage) => {
  const markup = renderToStaticMarkup(<LeadRowActions id="lead-1" name="Bren" stage={stage} canArchive/>);
  return [...markup.matchAll(/<a [^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map(match => [match[2], match[1]]);
};
const DETAILS_AND_EDIT = [["Details", "/leads/lead-1"], ["Edit", "/leads/lead-1/edit"]];

describe("LeadRowActions appointment link", () => {
  it.each([
    "Qualify Lead", "Nurture Lead – Long Term", "Activate Lead – Short Term",
    "Book Appointment", "Send Quotation", "Collect Deposit", "Decision Pending",
  ] as const)("offers Book appointment first for a %s lead", stage => {
    expect(menuLinks(stage)).toEqual([["Book appointment", "/leads/lead-1#appointment"], ...DETAILS_AND_EDIT]);
  });

  it("offers View appointment once the visit is booked", () => {
    expect(menuLinks("Attend Appointment")).toEqual([["View appointment", "/leads/lead-1#appointment"], ...DETAILS_AND_EDIT]);
  });

  it.each(["Won", "Lost", "Not Qualified"] as const)("offers neither for a closed %s lead", stage => {
    expect(menuLinks(stage)).toEqual(DETAILS_AND_EDIT);
  });
});
