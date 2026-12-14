// Phase 18 §C navigation: /orders has tabs Quotes / Orders / Declined (UI
// item 1). Consultants land on Quotes, admins on Orders; ops have no tabs and
// see Orders only. A status param with no tab selects its own tab, so a stat
// link such as /orders?status=installation_completed never lands on an empty
// Quotes tab. Pure helpers so the routing rules are unit-tested.

import type { FulfilmentStatus } from "@/lib/db/schema";
import { addDays, diffSgDays, toSgDate, type SgDate } from "@/lib/leads/sg-date";
import { STATUS_FLOW } from "@/lib/status-flow";

export const ORDERS_TABS = ["quotes", "orders", "declined"] as const;
export type OrdersTab = (typeof ORDERS_TABS)[number];

export const QUOTE_TAB_STATUSES = ["order_recorded", "quotation_sent"] as const satisfies readonly FulfilmentStatus[];
export const ORDER_TAB_STATUSES: readonly FulfilmentStatus[] = STATUS_FLOW.filter(
  (status) => !(QUOTE_TAB_STATUSES as readonly string[]).includes(status),
);

export const isOrdersTab = (value: string | undefined): value is OrdersTab =>
  (ORDERS_TABS as readonly string[]).includes(value ?? "");
const isStatus = (value: string | undefined): value is FulfilmentStatus =>
  (STATUS_FLOW as readonly string[]).includes(value ?? "");

/** The tab the page shows, or null when the viewer has no tabs (ops). */
export function resolveOrdersTab(role: string, tabRaw: string | undefined, statusRaw: string | undefined): OrdersTab | null {
  if (role === "ops") return null;
  if (isOrdersTab(tabRaw)) return tabRaw;
  if (isStatus(statusRaw)) return (QUOTE_TAB_STATUSES as readonly string[]).includes(statusRaw) ? "quotes" : "orders";
  return role === "consultant" ? "quotes" : "orders";
}

/** Statuses the tab's status filter offers; none on Declined. */
export function tabStatuses(tab: OrdersTab | null): readonly FulfilmentStatus[] {
  if (tab === "quotes") return QUOTE_TAB_STATUSES;
  if (tab === "declined") return [];
  return ORDER_TAB_STATUSES;
}

/** A status param only applies when it belongs to the shown tab. */
export function statusForTab(tab: OrdersTab | null, status: "all" | FulfilmentStatus | undefined) {
  if (status === undefined || status === "all") return status;
  return (tabStatuses(tab) as readonly string[]).includes(status) ? status : undefined;
}

export function ordersTabHref(tab: OrdersTab, q?: string): string {
  const params = new URLSearchParams({ tab });
  if (q) params.set("q", q);
  return `/orders?${params.toString()}`;
}

/**
 * Effective quote expiry (spec D5): the quotation's expiry date, else the sent
 * date plus the pricing setting quote_valid_days_default.
 */
export function quoteValidUntil(expiryDate: string | null, sentAt: Date | string | null, defaultDays: number): SgDate | null {
  if (expiryDate) return expiryDate.slice(0, 10);
  if (!sentAt) return null;
  return addDays(toSgDate(new Date(sentAt)), defaultDays);
}

const SHORT_SG_DATE = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

/** N5: the Declined tab's fact line — "Declined 10 Dec 2026 · Competitor". */
export function declinedLabel(declinedAt: Date | string, reason: string | null): string {
  const day = toSgDate(new Date(declinedAt));
  return `Declined ${SHORT_SG_DATE.format(new Date(`${day}T00:00:00Z`))}${reason ? ` · ${reason}` : ""}`;
}

/** N2: the noun a tab's rows are counted in. */
export function ordersTabNoun(tab: OrdersTab | null): string {
  return tab === "quotes" ? "quotes" : tab === "declined" ? "declined quotes" : "orders";
}

/** "Sent 8 days ago" / "Sent today" / "Not sent". */
export function quoteSentLabel(sentAt: Date | string | null, today: SgDate): string {
  if (!sentAt) return "Not sent";
  const days = diffSgDays(toSgDate(new Date(sentAt)), today);
  if (days <= 0) return "Sent today";
  return days === 1 ? "Sent 1 day ago" : `Sent ${days} days ago`;
}
