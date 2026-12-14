import { sql, type Kysely, type Transaction } from "kysely";

import type { DB } from "@/lib/db/schema";
import { UserFacingError } from "@/lib/user-facing-error";

// Phase 18 §C: a job is a Quote until its deposit is recorded, then an Order.
// `orders.stage` is a generated column (declined | quote | order). Ops work
// only on Orders: everywhere else a quote or declined job does not exist for
// them — not found on a page, the same refusal from an action, never listed
// and never counted. Drafts are always quotes, so the stage test covers them.

export type JobStage = "quote" | "order" | "declined";

export const ORDER_NOT_FOUND_MESSAGE = "Order not found";

type RoleSession = { profile: { role: string } };
type StagedOrder = { stage: string | null | undefined };

export function isOpsSession(session: RoleSession): boolean {
  return session.profile.role === "ops";
}

/** True when the session may see this job at all. */
export function orderVisibleTo(session: RoleSession, order: StagedOrder | null | undefined): boolean {
  if (!order) return false;
  return !isOpsSession(session) || order.stage === "order";
}

/**
 * Actions: refuse a job the session may not see with the same message as a
 * missing row, so ops learn nothing about quotes. A UserFacingError, so the
 * result-object wrappers return it verbatim.
 */
export function assertOrderVisible<T extends StagedOrder>(
  session: RoleSession,
  order: T | null | undefined,
): asserts order is T {
  if (!orderVisibleTo(session, order)) throw new UserFacingError(ORDER_NOT_FOUND_MESSAGE);
}

type Executor = Kysely<DB> | Transaction<DB>;

/**
 * Actions that only hold an order id: one indexed read, skipped entirely for
 * roles that see every stage (consultant and admin are gated by their own
 * ownership/role checks).
 */
export async function assertOrderIdVisible(
  executor: Executor,
  session: RoleSession,
  orderId: string,
): Promise<void> {
  if (!isOpsSession(session)) return;
  const order = await executor.selectFrom("orders")
    .select("stage")
    .where("id", "=", orderId)
    .executeTakeFirst();
  assertOrderVisible(session, order);
}

/** Same as assertOrderIdVisible for actions keyed by a room. */
export async function assertRoomOrderVisible(
  executor: Executor,
  session: RoleSession,
  roomId: string,
): Promise<void> {
  if (!isOpsSession(session)) return;
  const order = await executor.selectFrom("rooms")
    .innerJoin("orders", "orders.id", "rooms.order_id")
    .select("orders.stage")
    .where("rooms.id", "=", roomId)
    .executeTakeFirst();
  assertOrderVisible(session, order);
}

/** Same as assertOrderIdVisible for actions keyed by a window. */
export async function assertWindowOrderVisible(
  executor: Executor,
  session: RoleSession,
  windowId: string,
): Promise<void> {
  if (!isOpsSession(session)) return;
  const order = await executor.selectFrom("windows")
    .innerJoin("rooms", "rooms.id", "windows.room_id")
    .innerJoin("orders", "orders.id", "rooms.order_id")
    .select("orders.stage")
    .where("windows.id", "=", windowId)
    .executeTakeFirst();
  assertOrderVisible(session, order);
}

/**
 * Raw-SQL list filter: `true` for roles that see every stage, otherwise only
 * non-draft Orders. `alias` is the orders table alias in the caller's query.
 */
export function opsOrderFilterSql(session: RoleSession, alias = "orders") {
  if (!isOpsSession(session)) return sql<boolean>`true`;
  return sql<boolean>`(${sql.ref(`${alias}.stage`)} = 'order' and not ${sql.ref(`${alias}.is_draft`)})`;
}

/** Statuses that are quote-stage while the job is not declined. */
export const QUOTE_STAGE_STATUSES = ["order_recorded", "quotation_sent"] as const;

export function isQuoteStageStatus(status: string): boolean {
  return (QUOTE_STAGE_STATUSES as readonly string[]).includes(status);
}

export const DECLINED_QUOTE_MESSAGE =
  "This quote is declined. An admin can un-decline it before it changes again.";

export const DEPOSIT_ADMIN_ONLY_MESSAGE =
  "Only an admin can record the deposit that turns this quote into an order.";

/**
 * Deposit paths (Phase 18 E1): at quote stage only an admin may record the
 * deposit; ops keep the re-verify of an Order already at deposit_received.
 * A declined quote never takes a deposit. Pure so every caller can run it
 * before any Zoho call.
 */
export function depositRefusal(
  session: RoleSession,
  order: { current_status: string; declined_at: unknown; stage?: string | null },
): string | null {
  if (order.declined_at) return DECLINED_QUOTE_MESSAGE;
  if (isQuoteStageStatus(order.current_status) && session.profile.role !== "admin") {
    return isOpsSession(session) ? ORDER_NOT_FOUND_MESSAGE : DEPOSIT_ADMIN_ONLY_MESSAGE;
  }
  return null;
}

/** Loads the order and throws the deposit refusal, if any (no Zoho call). */
export async function assertDepositAllowed(
  executor: Executor,
  session: RoleSession,
  orderId: string,
): Promise<void> {
  const order = await executor.selectFrom("orders")
    .select(["current_status", "declined_at", "stage"])
    .where("id", "=", orderId)
    .executeTakeFirst();
  if (!order) throw new UserFacingError(ORDER_NOT_FOUND_MESSAGE);
  const refusal = depositRefusal(session, order);
  if (refusal) throw new UserFacingError(refusal);
}
