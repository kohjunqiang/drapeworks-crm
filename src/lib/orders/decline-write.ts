import "server-only";

import type { Transaction } from "kysely";

import type { DB, FulfilmentStatus, LeadClosureReason } from "@/lib/db/schema";

// Phase 18 §C: the one write path for declining and bringing back a quote,
// shared by Decline / Un-decline (quote-decline.ts) and Reopen. The status
// note is inserted BEFORE the order update so the derive trigger attributes
// the lead move to this actor (spec E12). Callers own role, ledger and lock
// checks.

export async function writeQuoteDecline(
  trx: Transaction<DB>,
  args: { orderId: string; currentStatus: FulfilmentStatus; reason: LeadClosureReason; note?: string | null; actorId: string; now?: Date },
): Promise<void> {
  const now = args.now ?? new Date();
  await trx.insertInto("order_status_events").values({
    order_id: args.orderId,
    status: args.currentStatus,
    note: `[QUOTE DECLINED] ${args.reason}${args.note ? ` — ${args.note}` : ""}`,
    created_by: args.actorId,
  }).execute();
  await trx.updateTable("orders").set({
    declined_at: now,
    declined_by: args.actorId,
    declined_reason: args.reason,
    declined_note: args.note ?? null,
    updated_at: now,
  }).where("id", "=", args.orderId).execute();
}

/**
 * Un-decline. With `carryToCycle`, the same single UPDATE also moves the job
 * into that enquiry (lead_cycle and declined_* change together, spec §B).
 */
export async function writeQuoteUndecline(
  trx: Transaction<DB>,
  args: { orderId: string; currentStatus: FulfilmentStatus; note: string; actorId: string; carryToCycle: number | null; now?: Date },
): Promise<void> {
  const now = args.now ?? new Date();
  await trx.insertInto("order_status_events").values({
    order_id: args.orderId,
    status: args.currentStatus,
    note: args.note,
    created_by: args.actorId,
  }).execute();
  await trx.updateTable("orders").set({
    declined_at: null,
    declined_by: null,
    declined_reason: null,
    declined_note: null,
    ...(args.carryToCycle !== null ? { lead_cycle: args.carryToCycle } : {}),
    updated_at: now,
  }).where("id", "=", args.orderId).execute();
}
