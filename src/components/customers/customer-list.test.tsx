import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn(), forward: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => "/customers",
  useSearchParams: () => new URLSearchParams(),
}));

import CustomerList, { CustomerDesktopTable, CustomerMobileCards, type CustomerListRow } from "./customer-list";

const row: CustomerListRow = {
  id: "customer-1",
  name: "Aisha Rahman",
  mobile: "00000000",
  telegram_chat_id: "552211",
  lead_id: "lead-1",
  lead_ref: "WA-0101",
  funnel_stage: "Decision Pending",
  job_count: "0",
  zoho_contact_id: "zc-12345",
  past_customer: false,
};

describe("customer list responsive rows", () => {
  it("keeps the desktop table and mobile cards as separate responsive presentations", () => {
    const html = renderToStaticMarkup(<CustomerList rows={[row]}/>);

    expect(html).toContain("hidden overflow-hidden rounded-lg border border-slate-200 bg-white md:block");
    expect(html).toContain("space-y-3 md:hidden");
  });

  it("shows lead stage, Zoho status and the submitted-job count on desktop", () => {
    const html = renderToStaticMarkup(<CustomerDesktopTable rows={[row]}/>);

    expect(html).toContain("WA-0101");
    expect(html).toContain("Decision Pending");
    expect(html).toContain("zc-12345");
    expect(html).toContain("<td class=\"px-4 py-3\">0</td>");
  });

  it("shows the same lead stage, Zoho status and count on mobile", () => {
    const html = renderToStaticMarkup(<CustomerMobileCards rows={[row]}/>);

    expect(html).toContain("WA-0101");
    expect(html).toContain("Decision Pending");
    expect(html).toContain("Zoho");
    expect(html).toContain("zc-12345");
    expect(html).toContain("Jobs");
    expect(html).toContain("<dd class=\"mt-1\">0</dd>");
  });

  it("shows an unlinked Zoho state on mobile instead of omitting the field", () => {
    const html = renderToStaticMarkup(<CustomerMobileCards rows={[{ ...row, zoho_contact_id: null }]}/>);

    expect(html).toContain("Not linked");
  });
});
