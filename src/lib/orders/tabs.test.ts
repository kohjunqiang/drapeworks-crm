import { describe, expect, it } from "vitest";

import {
  ORDER_TAB_STATUSES,
  ordersTabHref,
  quoteSentLabel,
  quoteValidUntil,
  resolveOrdersTab,
  statusForTab,
  tabStatuses,
} from "./tabs";

// Phase 18 §C /orders tabs (UI item 1).

describe("resolveOrdersTab", () => {
  it("gives ops no tabs at all", () => {
    expect(resolveOrdersTab("ops", "quotes", undefined)).toBeNull();
    expect(resolveOrdersTab("ops", undefined, "quotation_sent")).toBeNull();
  });

  it("lands consultants on Quotes and admins on Orders", () => {
    expect(resolveOrdersTab("consultant", undefined, undefined)).toBe("quotes");
    expect(resolveOrdersTab("admin", undefined, undefined)).toBe("orders");
  });

  it("honours an explicit tab and ignores an unknown one", () => {
    expect(resolveOrdersTab("consultant", "declined", undefined)).toBe("declined");
    expect(resolveOrdersTab("admin", "quotes", "installation_completed")).toBe("quotes");
    expect(resolveOrdersTab("admin", "bogus", undefined)).toBe("orders");
  });

  it("lets a status pick its own tab so stat links never land on an empty tab", () => {
    expect(resolveOrdersTab("consultant", undefined, "installation_completed")).toBe("orders");
    expect(resolveOrdersTab("admin", undefined, "quotation_sent")).toBe("quotes");
  });
});

describe("tab status filters", () => {
  it("offers quote statuses on Quotes, none on Declined, the rest on Orders", () => {
    expect(tabStatuses("quotes")).toEqual(["order_recorded", "quotation_sent"]);
    expect(tabStatuses("declined")).toEqual([]);
    expect(tabStatuses("orders")).toBe(ORDER_TAB_STATUSES);
    expect(ORDER_TAB_STATUSES).not.toContain("quotation_sent");
    expect(ORDER_TAB_STATUSES).toContain("deposit_received");
    expect(tabStatuses(null)).toBe(ORDER_TAB_STATUSES);
  });

  it("drops a status that belongs to another tab", () => {
    expect(statusForTab("quotes", "deposit_received")).toBeUndefined();
    expect(statusForTab("orders", "deposit_received")).toBe("deposit_received");
    expect(statusForTab("declined", "quotation_sent")).toBeUndefined();
    expect(statusForTab("quotes", "all")).toBe("all");
    expect(statusForTab(null, undefined)).toBeUndefined();
  });

  it("builds tab links with an optional search", () => {
    expect(ordersTabHref("declined")).toBe("/orders?tab=declined");
    expect(ordersTabHref("quotes", "DW-2026")).toBe("/orders?tab=quotes&q=DW-2026");
  });
});

describe("quote validity", () => {
  it("prefers the quotation's own expiry", () => {
    expect(quoteValidUntil("2026-12-20", new Date("2026-12-01T02:00:00Z"), 7)).toBe("2026-12-20");
  });

  it("falls back to the sent date (Singapore) plus the default days", () => {
    // 2026-11-30T17:00Z is 1 December in Singapore.
    expect(quoteValidUntil(null, new Date("2026-11-30T17:00:00Z"), 7)).toBe("2026-12-08");
    expect(quoteValidUntil(null, null, 7)).toBeNull();
  });

  it("labels how long ago the quote was sent", () => {
    expect(quoteSentLabel(null, "2026-12-14")).toBe("Not sent");
    expect(quoteSentLabel(new Date("2026-12-14T01:00:00Z"), "2026-12-14")).toBe("Sent today");
    expect(quoteSentLabel(new Date("2026-12-13T01:00:00Z"), "2026-12-14")).toBe("Sent 1 day ago");
    expect(quoteSentLabel(new Date("2026-12-06T01:00:00Z"), "2026-12-14")).toBe("Sent 8 days ago");
  });
});
