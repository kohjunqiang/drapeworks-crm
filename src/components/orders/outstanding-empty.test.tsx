import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/components/orders/delete-order-dialog", () => ({ DeleteOrderDialog: () => null }));
vi.mock("@/components/orders/decline-quote-dialog", () => ({ DeclineQuoteDialog: () => null }));
vi.mock("@/components/orders/order-select-controls", () => ({
  OrderSelectCheckbox: () => null,
  SelectPageCheckbox: () => null,
  SelectPageRow: () => null,
}));
vi.mock("@/components/orders/order-shipment-items", () => ({ OrderShipmentItems: () => null }));

import { OrdersCards } from "./orders-cards";
import { OrdersTable } from "./orders-table";
import { hasOutstandingRowFilters, OutstandingEmptyMessage, outstandingResetHref } from "./outstanding-empty";

const clean = (html: string) => html.replace(/<!-- -->/g, "");

function renderEmpty(message: ReactNode) {
  return {
    desktop: clean(renderToStaticMarkup(<OrdersTable orders={[]} emptyMessage={message} />)),
    mobile: clean(renderToStaticMarkup(<OrdersCards orders={[]} emptyMessage={message} />)),
  };
}

describe("Outstanding empty state", () => {
  it("distinguishes filtered empty results from zero debt on desktop and mobile", () => {
    const message = <OutstandingEmptyMessage
      filtered
      outstandingCount={3}
      resetHref="/orders?tab=orders&outstanding=1"
    />;
    const { desktop, mobile } = renderEmpty(message);

    for (const html of [desktop, mobile]) {
      expect(html).toContain("No orders match the selected filters.");
      expect(html).toContain("The Outstanding count is still 3 across all orders.");
      expect(html).toContain("Clear other filters");
      expect(html).toContain("outstanding=1");
      expect(html).not.toContain("Nothing outstanding. No installed or completed order is waiting on payment.");
    }
  });

  it("keeps the zero-debt message only for an unfiltered empty Outstanding list", () => {
    const message = <OutstandingEmptyMessage
      filtered={false}
      outstandingCount={0}
      resetHref="/orders?tab=orders&outstanding=1"
    />;
    const { desktop, mobile } = renderEmpty(message);

    for (const html of [desktop, mobile]) {
      expect(html).toContain("Nothing outstanding. No installed or completed order is waiting on payment.");
      expect(html).not.toContain("No orders match the selected filters.");
      expect(html).not.toContain("Clear other filters");
    }
  });

  it("treats search, consultant, product and Zoho attention as the filters that can hide outstanding rows", () => {
    expect(hasOutstandingRowFilters({})).toBe(false);
    expect(hasOutstandingRowFilters({ q: "Anna" })).toBe(true);
    expect(hasOutstandingRowFilters({ consultantId: "consultant-1" })).toBe(true);
    expect(hasOutstandingRowFilters({ productLine: "curtain" })).toBe(true);
    expect(hasOutstandingRowFilters({ zohoAttention: true })).toBe(true);
  });

  it("resets to Outstanding with the other filters removed", () => {
    const href = outstandingResetHref();
    const params = new URLSearchParams(href.split("?")[1]);
    expect(href).toBe("/orders?tab=orders&outstanding=1");
    expect(params.get("tab")).toBe("orders");
    expect(params.get("outstanding")).toBe("1");
    for (const key of ["q", "status", "consultant", "product", "zohoAttention", "page", "sort", "dir"]) {
      expect(params.has(key)).toBe(false);
    }
  });
});
