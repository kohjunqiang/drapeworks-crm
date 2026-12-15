import { canExtendQuote, loadInvoiceFlags } from "@/lib/orders/extend";
import Link from "next/link";
import { sql } from "kysely";

import { OrdersCards } from "@/components/orders/orders-cards";
import { OrdersFilters } from "@/components/orders/orders-filters";
import { OrdersStats } from "@/components/orders/orders-stats";
import { OrdersTable, type OrderRow } from "@/components/orders/orders-table";
import { OrderSelectionProvider } from "@/components/orders/order-selection";
import { OrdersFreightToolbar } from "@/components/orders/order-select-controls";
import { hasOutstandingRowFilters, OutstandingEmptyMessage, outstandingResetHref } from "@/components/orders/outstanding-empty";
import {
  FreightManagerProvider,
  ManageFreightButton,
  type FreightComponent,
} from "@/components/orders/freight-manager";
import { EmptyState } from "@/components/ui/empty-state";
import { db } from "@/lib/db/kysely";
import { orderStaleFlags } from "@/lib/pricing/order-quote";
import { shipmentItemLabels, type ShipmentItemWindow } from "@/lib/logistics/shipment-items";
import { SHIPMENT_CATEGORIES } from "@/lib/logistics/shipments";
import {
  normalizeFreightNumber,
  usableFreightNumber,
} from "@/lib/logistics/freight";
import { primaryOrderIdentifier } from "@/lib/orders/reference";
import { ORDER_PAGE_SIZE, orderPagination, orderSearch } from "@/lib/orders/list-query";
import {
  loadOrderMilestoneDates,
  orderDayCounter,
  orderDayCounterLabel,
} from "@/lib/orders/day-counter";
import { todayInSingapore } from "@/lib/leads/sg-date";
import { formatSGD } from "@/lib/money";
import { opsOrderFilterSql } from "@/lib/orders/visibility";
import { loadJobQuoteFacts, quoteDateFacts, type JobQuoteFacts } from "@/lib/orders/quote-facts";
import { legacyOrderSql } from "@/lib/payments/legacy";
import { loadOrderMoneyMany } from "@/lib/payments/money";
import {
  ORDER_TAB_STATUSES,
  QUOTE_TAB_STATUSES,
  declinedLabel,
  ordersTabHref,
  ordersTabNoun,
  quoteSentLabel,
  resolveOrdersTab,
  statusForTab,
  tabStatuses,
  type OrdersTab,
} from "@/lib/orders/tabs";
import { STATUS_FLOW } from "@/lib/status-flow";
import type { FulfilmentStatus } from "@/lib/db/schema";
import { requireSession } from "@/lib/auth/require-role";
import {
  ACTIVE_ORDER_STATUSES,
  AWAITING_BALANCE_STATUSES,
  AWAITING_SHIPMENT_STATUSES,
  DEFAULT_ORDER_LIST_STATUSES,
  IN_PRODUCTION_STATUSES,
  READY_FOR_INSTALLATION_STATUSES,
} from "@/lib/orders/dashboard-stats";

export const dynamic = "force-dynamic";

export const metadata = { title: "Orders — Drapeworks CRM" };

function isStatus(s: string | undefined): s is FulfilmentStatus {
  return !!s && (STATUS_FLOW as readonly string[]).includes(s);
}

type SearchParams = {
  tab?: string;
  q?: string;
  status?: string;
  consultant?: string;
  product?: string;
  sort?: string;
  dir?: string;
  zohoAttention?: string;
  outstanding?: string;
  page?: string;
};

type OrderSort = "identifier" | "status";
type SortDirection = "asc" | "desc";


function isOrderSort(value: string | undefined): value is OrderSort {
  return value === "identifier" || value === "status";
}

function outstandingRowsSql() {
  return sql<boolean>`
    orders.stage = 'order'
    and not (${legacyOrderSql()})
    and exists (
      select 1 from public.order_money om
      where om.order_id = orders.id
        and (
          om.in_flight
          or (om.outstanding_cents > 0 and orders.current_status in ('installation_completed', 'completed'))
        )
    )
  `;
}

export default async function OrdersDashboardPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const {
    tab: tabRaw,
    q: qRaw,
    status: statusRaw,
    consultant: consultantRaw,
    product: productRaw,
    sort: sortRaw,
    dir: directionRaw,
    zohoAttention: zohoAttentionRaw,
    outstanding: outstandingRaw,
    page: pageRaw,
  } = await searchParams;
  const session = await requireSession();
  const q = (qRaw ?? "").trim();
  // Phase 18 §C: Quotes / Orders / Declined tabs; ops have none and see
  // non-draft Orders only.
  const isOps = session.profile.role === "ops";
  const tab = resolveOrdersTab(session.profile.role, tabRaw, statusRaw);
  const listTab: OrdersTab = tab ?? "orders";
  const status = statusForTab(tab, statusRaw === "all" ? "all" : isStatus(statusRaw) ? statusRaw : undefined);
  const consultantId =
    typeof consultantRaw === "string" && consultantRaw.length > 0
      ? consultantRaw
      : undefined;
  const productLine =
    productRaw === "curtain" || productRaw === "mesh" ? productRaw : undefined;
  const hasExplicitSort = isOrderSort(sortRaw);
  const sort: OrderSort = hasExplicitSort ? sortRaw : "identifier";
  const direction: SortDirection = directionRaw === "desc" ? "desc" : "asc";
  const zohoAttention = zohoAttentionRaw === "1";
  const isAdmin = session.profile.role === "admin";
  const outstanding = isAdmin && outstandingRaw === "1" && listTab === "orders";

  // Stat counts.
  const counts = await db
    .selectFrom("orders")
    .select((eb) => [
      eb.fn.countAll<number>().as("total"),
      eb.fn
        .count<number>("id")
        .filterWhere("current_status", "in", [...ACTIVE_ORDER_STATUSES])
        .as("active"),
      eb.fn
        .count<number>("id")
        // Already handed to logistics or currently in transit. Production is
        // a separate card, so sent_to_vendor must not overlap this count.
        .filterWhere("current_status", "in", [...AWAITING_SHIPMENT_STATUSES])
        .as("awaiting_shipment"),
      eb.fn
        .count<number>("id")
        .filterWhere("current_status", "in", [...IN_PRODUCTION_STATUSES])
        .as("in_production"),
      eb.fn
        .count<number>("id")
        .filterWhere("current_status", "in", [
          ...READY_FOR_INSTALLATION_STATUSES,
        ])
        .as("ready_for_installation"),
      eb.fn.count<number>("id")
        .filterWhere("current_status", "in", [...AWAITING_BALANCE_STATUSES])
        .as("awaiting_balance"),
      eb.fn
        .count<number>("id")
        .filterWhere((fw) =>
          fw.and([
            fw("current_status", "=", "completed"),
            fw(
              "updated_at",
              ">=",
              sql<Date>`date_trunc('month', now())`,
            ),
          ]),
        )
        .as("completed_this_month"),
    ])
    .where(opsOrderFilterSql(session))
    .executeTakeFirstOrThrow();

  // "Open quotes": submitted quote-stage jobs. Not-submitted drafts are not
  // counted or valued, but the Quotes tab lists them, so the card says how
  // many (N3). Not shown to ops.
  const openQuotes = isOps ? null : await db
    .selectFrom("orders")
    .select([
      sql<string>`count(*) filter (where not is_draft)`.as("count"),
      sql<string>`coalesce(sum(price_quoted_cents) filter (where not is_draft), 0)`.as("value"),
      sql<string>`count(*) filter (where is_draft)`.as("drafts"),
    ])
    .where("stage", "=", "quote")
    .executeTakeFirstOrThrow();

  const outstandingCountRow = isAdmin && listTab === "orders" ? await db
    .selectFrom("orders")
    .select((eb) => eb.fn.countAll<string>().as("count"))
    .where(opsOrderFilterSql(session))
    .where(outstandingRowsSql())
    .executeTakeFirstOrThrow() : null;
  const outstandingCount = outstandingCountRow ? Number(outstandingCountRow.count) : undefined;

  // Orders list with filters. Left join to profiles in case consultant_id is
  // null for legacy/seed rows.
  let listQ = db
    .selectFrom("orders")
    .innerJoin("customers", "customers.id", "orders.customer_id")
    .leftJoin("profiles", "profiles.id", "orders.consultant_id")
    .leftJoin("leads", "leads.id", "orders.lead_id")
    .leftJoin("fulfilment_arrangements", (join) =>
      join
        .onRef("fulfilment_arrangements.order_id", "=", "orders.id")
        .on("fulfilment_arrangements.cancelled_at", "is", null),
    )
    .select([
      "orders.id as id",
      "orders.display_id as display_id",
      "orders.order_reference as order_reference",
      "orders.current_status as current_status",
      "orders.development as development",
      "orders.move_in_date as move_in_date",
      "fulfilment_arrangements.scheduled_at as installation_date",
      "orders.price_quoted_cents as price_quoted_cents",
      "orders.created_at as created_at",
      "orders.consultant_id as consultant_id",
      "orders.product_line as product_line",
      "orders.is_draft as is_draft",
      "orders.stage as stage",
      "orders.declined_at as declined_at",
      "orders.declined_reason as declined_reason",
      "customers.name as customer_name",
      "leads.contact_channel as contact_channel",
      "profiles.full_name as consultant_name",
      "profiles.email as consultant_email",
    ]);

  listQ = listQ.where(opsOrderFilterSql(session));
  if (listTab === "declined") {
    listQ = listQ.where("orders.stage", "=", "declined");
  } else if (listTab === "quotes") {
    listQ = listQ.where("orders.stage", "=", "quote");
    if (status && status !== "all") listQ = listQ.where("orders.current_status", "=", status);
  } else {
    listQ = listQ.where("orders.stage", "=", "order");
    if (!outstanding && status && status !== "all") {
      listQ = listQ.where("orders.current_status", "=", status);
    } else if (!outstanding && status !== "all") {
      listQ = listQ.where("orders.current_status", "in", DEFAULT_ORDER_LIST_STATUSES.filter(
        (value) => !(QUOTE_TAB_STATUSES as readonly string[]).includes(value),
      ));
    }
  }
  if (productLine) listQ = listQ.where("orders.product_line", "=", productLine);
  if (consultantId) listQ = listQ.where("orders.consultant_id", "=", consultantId);
  if (zohoAttention) {
    listQ = listQ.where(sql<boolean>`exists (
      select 1 from public.order_quotations oq
      where oq.order_id = orders.id and oq.superseded_at is null
        and (oq.status in ('syncing','sending','sync_failed','conflict')
          or oq.invoice_sync_state in ('pending','failed','uncertain')
          or oq.payment_sync_state in ('pending','failed','uncertain'))
    )`);
  }

  if (outstanding) {
    listQ = listQ.where(outstandingRowsSql());
  }

  if (q) {
    listQ = listQ.where((eb) => orderSearch(eb, q));
  }

  const totalRow = await listQ.clearSelect()
    .select((eb) => eb.fn.countAll<string>().as("count"))
    .executeTakeFirstOrThrow();
  const totalOrders = Number(totalRow.count);
  const pagination = orderPagination(pageRaw, totalOrders);

  if (outstanding) {
    listQ = listQ.orderBy(sql<number>`case when orders.current_status = 'installation_completed' then 0 else 1 end`, "asc");
  }

  if (sort === "identifier") {
    listQ = listQ.orderBy(
      sql<string>`coalesce(nullif(orders.order_reference, ''), orders.display_id)`,
      direction,
    );
  } else if (sort === "status") {
    listQ = listQ.orderBy(sql<number>`case orders.current_status
      when 'order_recorded' then 0
      when 'quotation_sent' then 1
      when 'deposit_received' then 2
      when 'po_ready' then 3
      when 'sent_to_vendor' then 4
      when 'sent_logistic' then 5
      when 'shipping_sg' then 6
      when 'delivered_checked' then 7
      when 'fulfilment' then 8
      when 'installation_completed' then 9
      when 'completed' then 10
      else 11 end`, direction);
  }

  const rows = await listQ
    .orderBy("orders.created_at", "desc")
    .orderBy("orders.id", "asc")
    .limit(ORDER_PAGE_SIZE)
    .offset(pagination.offset)
    .execute();

  const orderMoney = outstanding ? await loadOrderMoneyMany(db, rows.map((row) => row.id)) : null;

  let freightQuery = db.selectFrom("order_shipments")
    .innerJoin("orders", "orders.id", "order_shipments.order_id")
    .innerJoin("customers", "customers.id", "orders.customer_id")
    .select([
      "order_shipments.order_id",
      "order_shipments.category",
      "order_shipments.not_needed",
      "order_shipments.overseas_freight_number",
      "order_shipments.overseas_freight_assigned_at",
      "order_shipments.arrived_checked_at",
      "order_shipments.updated_at",
      "orders.display_id",
      "orders.order_reference",
      "orders.current_status",
      "orders.development",
      "customers.name as customer_name",
    ]);
  freightQuery = freightQuery.where(opsOrderFilterSql(session));
  freightQuery = rows.length > 0
    ? freightQuery.where((eb) => eb.or([
        eb("orders.current_status", "in", [...ACTIVE_ORDER_STATUSES]),
        eb("orders.id", "in", rows.map((row) => row.id)),
      ]))
    : freightQuery.where("orders.current_status", "in", [...ACTIVE_ORDER_STATUSES]);
  const freightRows = await freightQuery
    .orderBy("orders.created_at", "desc")
    .execute();

  const batchStartedAt = new Map<string, string>();
  for (const shipment of freightRows) {
    const freightNumber = usableFreightNumber(shipment.overseas_freight_number);
    const assignedAt = shipment.overseas_freight_assigned_at;
    if (!freightNumber || !assignedAt) continue;
    const key = normalizeFreightNumber(freightNumber);
    const iso = new Date(assignedAt).toISOString();
    const current = batchStartedAt.get(key);
    if (!current || iso < current) batchStartedAt.set(key, iso);
  }

  // One bounded lookup for the visible orders, rather than a query per row.
  const itemWindows = rows.length ? await db.selectFrom("windows")
    .innerJoin("rooms", "rooms.id", "windows.room_id")
    .leftJoin("curtain_types as blind_type", "blind_type.id", "windows.blind_type_id")
    .leftJoin("curtain_series as blind_series", "blind_series.id", "blind_type.series_id")
    .select(["rooms.order_id", "windows.day_curtain_type_id", "windows.night_curtain_type_id",
      "windows.blind_type_id", "blind_series.name as blind_series"])
    .where("rooms.order_id", "in", rows.map((row) => row.id))
    .execute() : [];
  const windowsByOrder = new Map<string, ShipmentItemWindow[]>();
  for (const window of itemWindows) {
    const windows = windowsByOrder.get(window.order_id) ?? [];
    windows.push(window);
    windowsByOrder.set(window.order_id, windows);
  }

  const visibleOrderIds = new Set(rows.map((row) => row.id));
  const categoryOrder = new Map(
    SHIPMENT_CATEGORIES.map((category, index) => [category, index]),
  );
  const shipmentsByOrder = new Map<string, OrderRow["shipments"]>();
  for (const shipment of freightRows) {
    if (!visibleOrderIds.has(shipment.order_id)) continue;
    const freightNumber = usableFreightNumber(shipment.overseas_freight_number);
    const orderShipments = shipmentsByOrder.get(shipment.order_id) ?? [];
    for (const label of shipmentItemLabels(shipment.category, windowsByOrder.get(shipment.order_id) ?? [])) {
      orderShipments.push({
        label,
        notNeeded: shipment.not_needed,
        category: shipment.category,
        freightNumber,
        batchStartedAt:
          freightNumber ? batchStartedAt.get(normalizeFreightNumber(freightNumber)) ?? null : null,
        arrivedCheckedAt: shipment.arrived_checked_at
          ? new Date(shipment.arrived_checked_at).toISOString()
          : null,
      });
    }
    shipmentsByOrder.set(shipment.order_id, orderShipments);
  }
  for (const shipments of shipmentsByOrder.values()) {
    shipments.sort(
      (a, b) =>
        (categoryOrder.get(a.category) ?? 99) -
        (categoryOrder.get(b.category) ?? 99),
    );
  }

  // Which of the listed orders have drifted from their locked quote (one
  // batched sweep, not a per-row recompute).
  const staleFlags = await orderStaleFlags(rows.map((r) => r.id));

  // First-payment / first-send-to-vendor milestones for the quiet day counter
  // under each status badge — one grouped query over the visible page.
  const milestoneDates = await loadOrderMilestoneDates(
    db,
    rows.map((r) => r.id),
  );
  const today = todayInSingapore();

  // Quotes tab: sent date and effective expiry (quotation expiry, else sent
  // date + quote_valid_days_default) — the same quote facts the lead page
  // reads (UI-B1), including a sent date taken from the quotation_sent event.
  const quoteByOrder = listTab === "quotes"
    ? await loadJobQuoteFacts(db, rows.map((row) => row.id))
    : new Map<string, JobQuoteFacts>();
  const validDaysDefault = listTab === "quotes"
    ? (await db.selectFrom("pricing_assumptions").select("quote_valid_days_default").executeTakeFirst())?.quote_valid_days_default ?? 7
    : 7;
  // Phase 18 D5: Extend is hidden when the quote's invoice is linked or in flight.
  const invoiceFlags = listTab === "quotes" ? await loadInvoiceFlags(db, rows.map((row) => row.id)) : new Map();
  const canDeclineRow = (row: { stage: string; is_draft: boolean; consultant_id: string | null }) =>
    !isOps && !row.is_draft && row.stage === "quote" &&
    (session.profile.role === "admin" || row.consultant_id === session.user.id);

  const orders: OrderRow[] = rows.map((r) => ({
    id: r.id,
    display_id: r.display_id,
    order_reference: r.order_reference,
    customer_name: r.customer_name,
    contact_channel: r.contact_channel,
    development: r.development,
    product_line: r.product_line,
    move_in_date: r.move_in_date,
    installation_date: r.installation_date,
    current_status: r.current_status,
    price_quoted_cents: r.price_quoted_cents,
    ...(outstanding ? {
      outstandingCents: orderMoney?.get(r.id)?.outstandingCents ?? 0,
      paymentUnconfirmed: orderMoney?.get(r.id)?.inFlight ?? false,
    } : {}),
    consultant_name:
      r.consultant_name?.trim() ||
      (r.consultant_email ? r.consultant_email.split("@")[0] : null),
    shipments: shipmentsByOrder.get(r.id) ?? [],
    hasFreightComponents: freightRows.some((shipment) => shipment.order_id === r.id),
    isStale: staleFlags.get(r.id) ?? false,
    statusCounter: orderDayCounterLabel(
      orderDayCounter({
        currentStatus: r.current_status,
        depositReceivedAt:
          milestoneDates.get(r.id)?.depositReceivedAt ?? null,
        sentToVendorAt: milestoneDates.get(r.id)?.sentToVendorAt ?? null,
        today,
      }),
    ),
    declined: r.stage === "declined",
    notSubmitted: r.is_draft,
    ...(r.stage === "declined" && r.declined_at ? { declinedLabel: declinedLabel(r.declined_at, r.declined_reason) } : {}),
    canDecline: canDeclineRow(r),
    ...(listTab === "quotes" ? (() => {
      const dates = quoteDateFacts(r.current_status, quoteByOrder.get(r.id), validDaysDefault, today);
      return {
        quoteSent: r.is_draft ? "Not submitted" : quoteSentLabel(dates.sentAt, today),
        canExtend: !isOps && canExtendQuote(session.profile.role, session.user.id, r, invoiceFlags.get(r.id)),
        validUntil: dates.validUntil,
        expired: dates.expired,
      };
    })() : {}),
  }));

  const freightComponents: FreightComponent[] = freightRows.map((shipment) => ({
    orderId: shipment.order_id,
    orderIdentifier: primaryOrderIdentifier(
      shipment.order_reference,
      shipment.display_id,
    ),
    customerName: shipment.customer_name,
    development: shipment.development,
    category: shipment.category,
    notNeeded: shipment.not_needed,
    freightNumber: usableFreightNumber(shipment.overseas_freight_number),
    freightAssignedAt: shipment.overseas_freight_assigned_at
      ? new Date(shipment.overseas_freight_assigned_at).toISOString()
      : null,
    arrivedCheckedAt: shipment.arrived_checked_at
      ? new Date(shipment.arrived_checked_at).toISOString()
      : null,
    updatedAt: new Date(shipment.updated_at).toISOString(),
    currentStatus: shipment.current_status,
    assignable:
      ["sent_to_vendor", "sent_logistic", "shipping_sg"].includes(
        shipment.current_status,
      ) && !shipment.arrived_checked_at && !shipment.not_needed,
  }));

  // Distinct consultants present in the orders table (for the filter dropdown).
  const consultantRows = await db
    .selectFrom("orders")
    .innerJoin("profiles", "profiles.id", "orders.consultant_id")
    .select(["profiles.id as id", "profiles.full_name as full_name", "profiles.email as email"])
    .where(opsOrderFilterSql(session))
    .distinct()
    .orderBy("profiles.full_name", "asc")
    .execute();
  const consultants = consultantRows.map((r) => ({
    id: r.id,
    label: r.full_name?.trim() || r.email.split("@")[0],
  }));

  function listParams(): URLSearchParams {
    const params = new URLSearchParams();
    if (tab) params.set("tab", tab);
    if (q) params.set("q", q);
    if (status) params.set("status", status);
    if (consultantId) params.set("consultant", consultantId);
    if (productLine) params.set("product", productLine);
    if (zohoAttention) params.set("zohoAttention", "1");
    if (outstanding) params.set("outstanding", "1");
    if (hasExplicitSort) {
      params.set("sort", sort);
      params.set("dir", direction);
    }
    return params;
  }

  function pageHref(page: number): string {
    const params = listParams();
    if (page > 1) params.set("page", String(page));
    return `/orders?${params.toString()}`;
  }

  function sortHref(column: OrderSort): string {
    const params = listParams();
    params.set("sort", column);
    params.set(
      "dir",
      sort === column && direction === "asc" ? "desc" : "asc",
    );
    return `/orders?${params.toString()}`;
  }

  function completedHref(): string {
    const params = new URLSearchParams();
    if (tab) params.set("tab", "orders");
    if (q) params.set("q", q);
    params.set("status", "completed");
    if (consultantId) params.set("consultant", consultantId);
    if (productLine) params.set("product", productLine);
    if (hasExplicitSort) {
      params.set("sort", sort);
      params.set("dir", direction);
    }
    return `/orders?${params.toString()}`;
  }

  const canManage = session.profile.role === "ops" || session.profile.role === "admin";
  // Freight selection and the toolbar live on the Orders tab only.
  const freightTab = listTab === "orders";
  const tabClass = (selected: boolean) => `inline-flex min-h-11 items-center whitespace-nowrap rounded-lg px-2 py-2 text-xs sm:min-h-0 font-medium transition-colors sm:px-4 sm:text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 ${selected ? "bg-slate-900 text-white shadow-sm" : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"}`;
  const TAB_LABELS: Record<OrdersTab, string> = { quotes: "Quotes", orders: "Orders", declined: "Declined" };
  const otherTabs = (["quotes", "orders", "declined"] as const).filter((value) => value !== listTab);
  const filtersActive = Boolean(q || status || consultantId || productLine || zohoAttention || outstanding);
  const outstandingFiltered = hasOutstandingRowFilters({ q, consultantId, productLine, zohoAttention });
  const emptyMessage = outstanding ? (
    <OutstandingEmptyMessage
      filtered={outstandingFiltered}
      outstandingCount={outstandingCount ?? 0}
      resetHref={outstandingResetHref()}
    />
  ) : undefined;

  return (
    <OrderSelectionProvider
      actorId={session.user.id}
      canSelect={canManage && freightTab}
      pageOrders={orders.map((o) => ({
        id: o.id,
        label: primaryOrderIdentifier(o.order_reference, o.display_id),
      }))}
    >
    <FreightManagerProvider
      components={freightComponents}
      canManage={canManage}
      referenceTime={new Date().toISOString()}
    >
    <main className="w-full min-w-0 px-4 py-6 sm:px-6 sm:py-8">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-6">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-slate-900">
            Orders
          </h1>
          <p className="text-sm text-slate-500 mt-1">
            Consultations and fulfilment in progress
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canManage && freightTab && (
            <ManageFreightButton />
          )}
          <Link
            href="/orders/new"
            className="inline-flex h-9 items-center justify-center gap-2 rounded bg-teal-600 px-4 text-sm font-medium text-white hover:bg-teal-700"
          >
            <span>+</span> New Consultation
          </Link>
        </div>
      </div>

      {tab && (
        <nav aria-label="Orders views" className="mb-5 inline-flex max-w-full min-w-0 overflow-x-auto rounded-xl border border-slate-200 bg-white p-1 shadow-sm">
          {(["quotes", "orders", "declined"] as const).map((value) => (
            <Link key={value} aria-current={tab === value ? "page" : undefined} href={ordersTabHref(value)} className={tabClass(tab === value)}>
              {TAB_LABELS[value]}
            </Link>
          ))}
        </nav>
      )}

      {zohoAttention && (
        <div className="mb-5 flex flex-col gap-2 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950 sm:flex-row sm:items-center sm:justify-between">
          <span>Showing orders with interrupted or failed Zoho quotation/invoice work.</span>
          <Link href="/orders" className="font-medium underline">Clear Zoho attention filter</Link>
        </div>
      )}

      {outstanding && (
        <div className="mb-5 flex flex-col gap-2 rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-950 sm:flex-row sm:items-center sm:justify-between">
          <span>Showing orders with outstanding or unconfirmed payments.</span>
          <Link href="/orders" className="font-medium underline">Clear outstanding filter</Link>
        </div>
      )}

      <OrdersStats
        openQuotes={openQuotes ? {
          count: Number(openQuotes.count),
          value: `${formatSGD(Number(openQuotes.value))}${Number(openQuotes.drafts) ? ` · ${openQuotes.drafts} not submitted` : ""}`,
        } : null}
        active={Number(counts.active)}
        inProduction={Number(counts.in_production)}
        awaitingShipment={Number(counts.awaiting_shipment)}
        readyForInstallation={Number(counts.ready_for_installation)}
        awaitingBalance={Number(counts.awaiting_balance)}
        completedThisMonth={Number(counts.completed_this_month)}
        completedHref={completedHref()}
      />

      <OrdersFilters
        key={JSON.stringify({ status, consultantId, productLine, sort, direction })}
        defaults={{
          q,
          status,
          consultant: consultantId,
          product: productLine,
          // Keep the clean /orders URL clean. With no explicit sort params the
          // server still applies the default Order / PO ascending order.
          sort: hasExplicitSort ? sort : undefined,
          dir: hasExplicitSort ? direction : undefined,
          zohoAttention,
          outstanding,
        }}
        outstandingCount={isAdmin && listTab === "orders" ? outstandingCount : undefined}
        consultants={consultants}
        tab={tab ?? undefined}
        statusOptions={tab ? tabStatuses(tab) : ORDER_TAB_STATUSES}
        defaultStatusLabel={listTab === "quotes" ? "Open quotes" : "Current orders"}
      />

      {orders.length === 0 && q && (status !== "all" || consultantId || productLine || zohoAttention || outstanding) && (
        <div className="mb-4 rounded-lg border border-slate-200 bg-white p-4 text-sm text-slate-600">
          Your search is limited by the selected filters. {" "}
          <Link
            href={`/orders?${new URLSearchParams({ ...(tab ? { tab } : {}), q, status: "all", ...(outstanding ? { outstanding: "1" } : {}) })}`}
            className="inline-flex min-h-11 items-center font-medium text-teal-700 underline"
          >
            {listTab === "quotes" ? "Search all quotes" : outstanding ? "Search all outstanding orders" : "Search all orders"}
          </Link>
        </div>
      )}
      {orders.length === 0 && q && tab && (
        <div className="mb-4 rounded-lg border border-slate-200 bg-white p-4 text-sm text-slate-600">
          No {TAB_LABELS[listTab].toLowerCase()} match. Search{" "}
          {otherTabs.map((value, index) => (
            <span key={value}>
              {index > 0 ? " or " : ""}
              <Link href={ordersTabHref(value, q)} className="inline-flex min-h-11 items-center font-medium text-teal-700 underline">
                {TAB_LABELS[value]}
              </Link>
            </span>
          ))}
          .
        </div>
      )}

      {orders.length === 0 && !filtersActive ? (
        listTab === "quotes" ? (
          <EmptyState
            title="No open quotes"
            description="Quotes appear here once a consultation is submitted, until the deposit is recorded or the quote is declined."
            cta={{ href: "/orders/new", label: "+ New Consultation" }}
          />
        ) : listTab === "declined" ? (
          <EmptyState
            title="No declined quotes"
            description="Quotes the customer declined appear here."
          />
        ) : (
          <EmptyState
            title="No current orders"
            description="Current orders will appear here. Use the status filter to view completed or earlier workflow stages."
            cta={{ href: "/orders/new", label: "+ New Consultation" }}
          />
        )
      ) : (
        <>
          {freightTab && <OrdersFreightToolbar />}
          <OrdersTable
            orders={orders}
            variant={listTab}
            canDelete={session.profile.role === "admin"}
            canSelect={canManage && freightTab}
            sort={sort}
            direction={direction}
            sortHrefs={{
              identifier: sortHref("identifier"),
              status: sortHref("status"),
            }}
            emptyMessage={emptyMessage}
          />
          <OrdersCards orders={orders} variant={listTab} canDelete={session.profile.role === "admin"} canSelect={canManage && freightTab} emptyMessage={emptyMessage} />
          <nav aria-label="Orders pagination" className="mt-4 flex flex-wrap items-center justify-between gap-3 text-sm text-slate-600">
            <span>Showing {pagination.first}–{pagination.last} of {totalOrders} {ordersTabNoun(listTab)}</span>
            <div className="flex items-center gap-3">
              {pagination.page > 1 && (
                <Link href={pageHref(pagination.page - 1)} className="inline-flex min-h-11 items-center rounded border border-slate-200 bg-white px-3 font-medium text-teal-700 hover:bg-slate-50">Previous</Link>
              )}
              <span>Page {pagination.page} of {pagination.pages}</span>
              {pagination.page < pagination.pages && (
                <Link href={pageHref(pagination.page + 1)} className="inline-flex min-h-11 items-center rounded border border-slate-200 bg-white px-3 font-medium text-teal-700 hover:bg-slate-50">Next</Link>
              )}
            </div>
          </nav>
        </>
      )}
    </main>
    </FreightManagerProvider>
    </OrderSelectionProvider>
  );
}
