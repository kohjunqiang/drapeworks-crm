import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveLeadWorkspaceParams } from "@/lib/leads/workspace-filters";
import { LeadFilterToolbar, createLeadSearchDebounce } from "./filter-toolbar";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock("@/components/leads/batch-edit-context", () => ({
  LEAD_WORKSPACE_NAVIGATION: "leads:workspace-navigation",
  useBatchEditGuard: () => undefined,
}));

afterEach(() => vi.useRealTimers());

describe("Lead search debounce", () => {
  it("waits 300 ms and only sends the latest text in a burst", () => {
    vi.useFakeTimers();
    const debounce = createLeadSearchDebounce();
    const search = vi.fn();
    debounce.schedule(() => search("Ali"));
    vi.advanceTimersByTime(200);
    debounce.schedule(() => search("Alice"));
    vi.advanceTimersByTime(299);
    expect(search).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(search).toHaveBeenCalledExactlyOnceWith("Alice");
  });

  it("cancels pending search when another navigation takes over", () => {
    vi.useFakeTimers();
    const debounce = createLeadSearchDebounce();
    const search = vi.fn();
    debounce.schedule(search);
    vi.advanceTimersByTime(299);
    debounce.cancel();
    vi.advanceTimersByTime(1000);
    expect(search).not.toHaveBeenCalled();
  });
});

describe("Lead filter toolbar", () => {
  it("renders the quick controls and a removable chip for each active constraint", () => {
    const markup = renderToStaticMarkup(<LeadFilterToolbar params={resolveLeadWorkspaceParams({
      view: "work", owner: "me", q: "Alice", stage: "Qualify Lead,Book Appointment",
      next_from: "2026-12-14", product: "Mesh",
    })} pageSize={25} viewerName="Pat" owners={[]}/>);
    expect(markup).toContain('type="search"');
    expect(markup).not.toContain('type="submit"');
    expect(markup).toContain('aria-label="More filters, 1 applied"');
    expect(markup).toContain('aria-label="Remove Owner · Me filter"');
    expect(markup).toContain('aria-label="Remove Search · Alice filter"');
    expect(markup).toContain('aria-label="Remove Stage · Qualify Lead filter"');
    expect(markup).toContain('aria-label="Remove Stage · Book Appointment filter"');
    expect(markup).toContain('aria-label="Remove Product · Mesh filter"');
    expect(markup).toContain('aria-label="Remove Next Action Date from · 2026-12-14 filter"');
    expect(markup).toContain("Clear filters");
  });
});
