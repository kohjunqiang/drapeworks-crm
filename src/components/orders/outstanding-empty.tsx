import Link from "next/link";

export function hasOutstandingRowFilters({
  q,
  consultantId,
  productLine,
  zohoAttention,
}: {
  q?: string;
  consultantId?: string;
  productLine?: string;
  zohoAttention?: boolean;
}): boolean {
  return Boolean(q || consultantId || productLine || zohoAttention);
}

export function outstandingResetHref(): string {
  const params = new URLSearchParams({ tab: "orders", outstanding: "1" });
  return `/orders?${params.toString()}`;
}

export function OutstandingEmptyMessage({
  filtered,
  outstandingCount,
  resetHref,
}: {
  filtered: boolean;
  outstandingCount: number;
  resetHref: string;
}) {
  if (!filtered) {
    return <>Nothing outstanding. No installed or completed order is waiting on payment.</>;
  }

  return (
    <span>
      No orders match the selected filters.
      {outstandingCount > 0 ? ` The Outstanding count is still ${outstandingCount} across all orders.` : ""}{" "}
      <Link href={resetHref} className="inline-flex min-h-11 items-center font-medium text-teal-700 underline sm:min-h-0">
        Clear other filters
      </Link>
    </span>
  );
}
