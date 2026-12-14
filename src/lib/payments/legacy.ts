import "server-only";

import { sql, type Kysely, type Transaction } from "kysely";

import type { DB } from "@/lib/db/schema";
import { STATUS_FLOW } from "@/lib/status-flow";

export const PAYMENTS_GO_LIVE = "2026-12-15T07:46:00+08:00";

type Connection = Kysely<DB> | Transaction<DB>;
type TimestampLike = Date | string | null | undefined;

function time(value: TimestampLike): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") return new Date(value).getTime();
  return Number.NaN;
}

export function isLegacy(
  depositAt: TimestampLike,
  createdAt: TimestampLike,
  cutoff: string,
): boolean {
  const boundary = time(depositAt ?? createdAt);
  return Number.isFinite(boundary) && boundary < new Date(cutoff).getTime();
}

const AT_OR_AFTER_DEPOSIT_STATUSES = STATUS_FLOW.slice(STATUS_FLOW.indexOf("deposit_received"));

export function legacyOrderSql() {
  return sql<boolean>`(
    orders.current_status in (${sql.join(AT_OR_AFTER_DEPOSIT_STATUSES.map((status) => sql`${status}`))})
    and coalesce((
      select min(ose.created_at)
      from public.order_status_events ose
      where ose.order_id = orders.id
        and ose.status = 'deposit_received'
    ), orders.created_at) < ${PAYMENTS_GO_LIVE}::timestamptz
  )`;
}

export async function loadLegacyOrderIds(
  executor: Connection,
  orderIds: readonly string[],
): Promise<Set<string>> {
  const ids = [...new Set(orderIds)];
  if (!ids.length) return new Set();
  const rows = await executor
    .selectFrom("orders")
    .select("id")
    .where("id", "in", ids)
    .where(legacyOrderSql())
    .execute();
  return new Set(rows.map((row) => row.id));
}

export async function loadIsLegacyOrder(
  executor: Connection,
  orderId: string,
): Promise<boolean> {
  return (await loadLegacyOrderIds(executor, [orderId])).has(orderId);
}
