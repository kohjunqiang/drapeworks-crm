"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { usePathname, useRouter } from "next/navigation";

import { AppSelect } from "@/components/ui/app-select";
import { STATUS_FLOW, STATUS_LABELS } from "@/lib/status-flow";
import type { FulfilmentStatus } from "@/lib/db/schema";

type Consultant = { id: string; label: string };

type Props = {
  defaults: {
    q?: string;
    status?: string;
    consultant?: string;
    product?: string;
    sort?: string;
    dir?: string;
    zohoAttention?: boolean;
    outstanding?: boolean;
  };
  outstandingCount?: number;
  consultants: Consultant[];
  /** Phase 18 /orders tab: kept in every filter link. */
  tab?: string;
  /** The tab's statuses; the status filter is hidden when empty. */
  statusOptions?: readonly FulfilmentStatus[];
  /** Label for "no status filter" (e.g. "Open quotes"). */
  defaultStatusLabel?: string;
};

const INPUT_CLS =
  "px-3 py-2 border border-slate-200 rounded text-sm focus:outline-none focus:border-teal-500 bg-white";

function buildHref(
  base: string,
  next: {
    q: string;
    status: string;
    consultant: string;
    product: string;
    sort?: string;
    dir?: string;
    zohoAttention?: boolean;
    outstanding?: boolean;
    tab?: string;
  },
): string {
  const params = new URLSearchParams();
  if (next.tab) params.set("tab", next.tab);
  if (next.q) params.set("q", next.q);
  if (next.status) params.set("status", next.status);
  if (next.consultant) params.set("consultant", next.consultant);
  if (next.product) params.set("product", next.product);
  if (next.sort) params.set("sort", next.sort);
  if (next.dir) params.set("dir", next.dir);
  if (next.zohoAttention) params.set("zohoAttention", "1");
  if (next.outstanding) params.set("outstanding", "1");
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

export function OrdersFilters({ defaults, outstandingCount, consultants, tab, statusOptions = STATUS_FLOW, defaultStatusLabel = "Current orders" }: Props) {
  const router = useRouter();
  const pathname = usePathname();
  const [pending, startTransition] = useTransition();
  const [debouncing, setDebouncing] = useState(false);

  const [q, setQ] = useState(defaults.q ?? "");
  const [serverQ, setServerQ] = useState(defaults.q ?? "");
  const [submittedQueries, setSubmittedQueries] = useState<string[]>([]);
  const [navigationReset, setNavigationReset] = useState(0);

  // An acknowledgement of our own search must not overwrite newer typing.
  // A link or history navigation should restore the query in the destination.
  const incomingQ = defaults.q ?? "";
  if (incomingQ !== serverQ) {
    setServerQ(incomingQ);
    const submittedIndex = submittedQueries.indexOf(incomingQ);
    if (submittedIndex < 0) {
      setQ(incomingQ);
      setSubmittedQueries([]);
      setNavigationReset(navigationReset + 1);
      setDebouncing(false);
    } else {
      setSubmittedQueries(submittedQueries.slice(submittedIndex + 1));
    }
  }
  const [status, setStatus] = useState(defaults.status ?? "");
  const [consultant, setConsultant] = useState(defaults.consultant ?? "");
  const [product, setProduct] = useState(defaults.product ?? "");

  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Cancel an unsent search when a link takes us to a different query.
  useEffect(() => {
    if (debounce.current) clearTimeout(debounce.current);
  }, [navigationReset]);

  // Search updates must preserve the input node and any newer typing. Browser
  // history navigation, however, should restore the query from that URL.
  useEffect(() => {
    function restoreSearch() {
      if (debounce.current) clearTimeout(debounce.current);
      setSubmittedQueries([]);
      setDebouncing(false);
      setQ(new URLSearchParams(window.location.search).get("q") ?? "");
    }
    window.addEventListener("popstate", restoreSearch);
    return () => window.removeEventListener("popstate", restoreSearch);
  }, []);

  useEffect(() => () => {
    if (debounce.current) clearTimeout(debounce.current);
  }, []);

  function scheduleSearch(next: {
    q: string;
    status: string;
    consultant: string;
    product: string;
  }) {
    if (debounce.current) clearTimeout(debounce.current);
    setDebouncing(true);
    debounce.current = setTimeout(() => {
      setDebouncing(false);
      setSubmittedQueries((queries) => [...queries, next.q.trim()]);
      startTransition(() => {
        router.push(buildHref(pathname, {
          ...next,
          sort: defaults.sort,
          dir: defaults.dir,
          zohoAttention: defaults.zohoAttention,
          outstanding: defaults.outstanding,
          tab,
        }), { scroll: false });
      });
    }, 300);
  }

  function toggleOutstanding() {
    if (debounce.current) clearTimeout(debounce.current);
    setDebouncing(false);
    startTransition(() => {
      router.push(buildHref(pathname, {
        q,
        status,
        consultant,
        product,
        sort: defaults.sort,
        dir: defaults.dir,
        zohoAttention: defaults.zohoAttention,
        outstanding: !defaults.outstanding,
        tab,
      }), { scroll: false });
    });
  }

  const outstandingActive = Boolean(defaults.outstanding);
  const showOutstandingToggle = tab === "orders" && typeof outstandingCount === "number";

  return (
    <>
    <div className="bg-white rounded-lg border border-slate-200 mb-4 p-3 flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3">
      <input
        type="text"
        aria-label="Search orders"
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          scheduleSearch({ q: e.target.value, status, consultant, product });
        }}
        placeholder="Search by customer, development, order, or freight #"
        className={`flex-1 ${INPUT_CLS}`}
      />
      <div className="grid grid-cols-1 sm:flex gap-2 sm:gap-3">
        {showOutstandingToggle && (
          <button
            type="button"
            aria-pressed={outstandingActive}
            onClick={toggleOutstanding}
            className={`inline-flex min-h-11 items-center justify-center rounded border px-3 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 ${outstandingActive ? "border-slate-900 bg-slate-900 text-white" : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"}`}
          >
            Outstanding ({outstandingCount})
          </button>
        )}
        {!outstandingActive && statusOptions.length > 0 && (
          <AppSelect
            value={status}
            onChange={(value) => {
              setStatus(value);
              scheduleSearch({ q, status: value, consultant, product });
            }}
            noneLabel={defaultStatusLabel}
            triggerClassName="w-full sm:w-44"
            options={[{ value: "all", label: tab === "quotes" ? "All quotes" : "All orders" }, ...statusOptions.map((s: FulfilmentStatus) => ({
              value: s,
              label: STATUS_LABELS[s],
            }))]}
          />
        )}
        <AppSelect
          value={consultant}
          onChange={(value) => {
            setConsultant(value);
            scheduleSearch({ q, status, consultant: value, product });
          }}
          noneLabel="All consultants"
          triggerClassName="w-full sm:w-44"
          options={consultants.map((c) => ({ value: c.id, label: c.label }))}
        />
        <AppSelect
          value={product}
          onChange={(value) => {
            setProduct(value);
            scheduleSearch({ q, status, consultant, product: value });
          }}
          noneLabel="All products"
          triggerClassName="w-full sm:w-36"
          options={[
            { value: "curtain", label: "Curtains" },
            { value: "mesh", label: "Mesh" },
          ]}
        />
      </div>
    </div>
    <p role="status" aria-live="polite" className="mb-3 min-h-5 text-sm text-slate-500">
      {debouncing || pending ? "Searching…" : ""}
    </p>
    </>
  );
}
