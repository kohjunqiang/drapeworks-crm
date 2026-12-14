import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));
vi.mock("@/lib/actions/leads", () => ({ getReopenContext: vi.fn(), reopenLead: vi.fn() }));

import { reopenDialogCloser } from "@/components/leads/reopen-dialog";
import type { EntryLead } from "@/lib/orders/entry-rules";
import { EntryOfferNotice, ExistingCustomerEntry, type ConsultationEntry, type EnquiryChoice, type EntryOfferState } from "./entry-controls";

// Synthetic fixtures only.
function fakeEntry(choice: EnquiryChoice | null, offer: EntryOfferState | null = null): ConsultationEntry {
  return {
    submissionKey: "key-1",
    choice,
    leadSource: "Other",
    offer,
    setOffer: vi.fn(),
    setChoice: vi.fn(),
    setLeadSource: vi.fn(),
    confirmSameLine: vi.fn(),
    payload: () => ({ submission_key: "key-1" }),
  } as unknown as ConsultationEntry;
}

const wonLead = {
  leadId: "lead-1",
  leadRef: "WA-0001",
  customerName: "Fixture Customer",
  funnelStage: "Won",
  cycleOrder: { id: "o-1", displayId: "DW-2099-0001", orderedOn: "2026-10-01" },
  liveJobs: [],
} as unknown as EntryLead;

const chooseOffer = (defaultChoice: EnquiryChoice): EntryOfferState => ({
  error: "Fixture Customer's enquiry is Won with order DW-2099-0001. Add this quote to that enquiry or start a new one.",
  draft: false,
  offer: {
    kind: "choose",
    leadId: "lead-1",
    leadRef: "WA-0001",
    customerName: "Fixture Customer",
    stage: "Won",
    orderDisplayId: "DW-2099-0001",
    defaultChoice,
  } as unknown as EntryOfferState["offer"],
});

describe("UI-B2 / PM-B1: a preselected New enquiry is actionable", () => {
  it("shows Start new enquiry when New enquiry is selected (radios only set the choice)", () => {
    const html = renderToStaticMarkup(
      <ExistingCustomerEntry lead={wonLead} entry={fakeEntry(null)} productLine="curtain" onReopened={vi.fn()} onCancelReopen={vi.fn()} />,
    );
    expect(html).toMatch(/<input type="radio" name="enquiry-choice" checked=""[^>]*\/>New enquiry/);
    expect(html).toContain(">Start new enquiry</button>");
  });

  it("hides Start new enquiry when Add to this enquiry is selected", () => {
    const html = renderToStaticMarkup(
      <ExistingCustomerEntry lead={wonLead} entry={fakeEntry("add")} productLine="curtain" onReopened={vi.fn()} onCancelReopen={vi.fn()} />,
    );
    expect(html).not.toContain("Start new enquiry");
  });

  it("the refusal notice's primary button follows the choice", () => {
    const fresh = renderToStaticMarkup(<EntryOfferNotice entry={fakeEntry(null, chooseOffer("new"))} pending={false} onRetry={vi.fn()} />);
    expect(fresh).toContain(">Start new enquiry and save</button>");
    expect(fresh).not.toContain("Add to this enquiry and save");

    const add = renderToStaticMarkup(<EntryOfferNotice entry={fakeEntry(null, chooseOffer("add"))} pending={false} onRetry={vi.fn()} />);
    expect(add).toContain(">Add to this enquiry and save</button>");
    expect(add).not.toContain("Start new enquiry and save");

    const switched = renderToStaticMarkup(<EntryOfferNotice entry={fakeEntry("new", chooseOffer("add"))} pending={false} onRetry={vi.fn()} />);
    expect(switched).toContain(">Start new enquiry and save</button>");
    expect(switched).not.toMatch(/disabled=""[^>]*>Start new enquiry and save/);
  });

  it("says the Won sentence once in the refusal notice (the legend is screen-reader only)", () => {
    const html = renderToStaticMarkup(<EntryOfferNotice entry={fakeEntry(null, chooseOffer("new"))} pending={false} onRetry={vi.fn()} />);
    expect(html.match(/enquiry is Won with order DW-2099-0001\./g)).toHaveLength(2);
    expect(html).toMatch(/<legend class="sr-only">Fixture Customer&#x27;s enquiry is Won with order DW-2099-0001\.<\/legend>/);
  });
});

describe("the entry sentence shows once", () => {
  const lostLead = { ...wonLead, funnelStage: "Lost", cycleOrder: null } as unknown as EntryLead;
  const reopenOffer: EntryOfferState = {
    error: "Fixture Customer's lead WA-0001 is closed (Lost). Reopen it to start a new enquiry.",
    draft: false,
    offer: { kind: "reopen", leadId: "lead-1", leadRef: "WA-0001", customerName: "Fixture Customer", stage: "Lost" } as unknown as EntryOfferState["offer"],
  };

  it("the picker slot drops its closed-lead sentence while the refusal notice says it", () => {
    const before = renderToStaticMarkup(
      <ExistingCustomerEntry lead={lostLead} entry={fakeEntry(null)} productLine="curtain" onReopened={vi.fn()} onCancelReopen={vi.fn()} />,
    );
    expect(before).toContain("is closed (Lost). Reopen it to start a new enquiry before saving.");
    const after = renderToStaticMarkup(
      <ExistingCustomerEntry lead={lostLead} entry={fakeEntry(null, reopenOffer)} productLine="curtain" onReopened={vi.fn()} onCancelReopen={vi.fn()} />,
    );
    expect(after).not.toContain("is closed (Lost)");
  });

  it("the picker slot drops its Add / New radios while the Won refusal notice shows them", () => {
    const html = renderToStaticMarkup(
      <ExistingCustomerEntry lead={wonLead} entry={fakeEntry(null, chooseOffer("new"))} productLine="curtain" onReopened={vi.fn()} onCancelReopen={vi.fn()} />,
    );
    expect(html).not.toContain("enquiry is Won");
    expect(html).not.toContain('name="enquiry-choice"');
  });
});

describe("UI-B3: Reopen success never reports a cancel", () => {
  it("a user dismissal closes and fires onCancel", () => {
    const setOpen = vi.fn();
    const onCancel = vi.fn();
    const closer = reopenDialogCloser({ setOpen, onCancel, isPending: () => false });
    expect(closer.dismiss()).toBe(true);
    expect(setOpen).toHaveBeenCalledWith(false);
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("a successful Reopen closes without onCancel", () => {
    const setOpen = vi.fn();
    const onCancel = vi.fn();
    reopenDialogCloser({ setOpen, onCancel, isPending: () => false }).succeed();
    expect(setOpen).toHaveBeenCalledWith(false);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("ignores a dismissal while the Reopen is in flight", () => {
    const setOpen = vi.fn();
    const onCancel = vi.fn();
    expect(reopenDialogCloser({ setOpen, onCancel, isPending: () => true }).dismiss()).toBe(false);
    expect(setOpen).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  });
});
