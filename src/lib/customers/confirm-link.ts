import type { Transaction } from "kysely";

import type { DB } from "../db/schema";
import { UserFacingError } from "../user-facing-error";
import { ASK_ADMIN_TO_MERGE } from "./collision-types";
import { executeMerge, linkAllowed, planMerge, resetCustomerRepairContext } from "./merge";

export type ConfirmedLinkResult =
  | { ok: true; survivorId: string; loserId: string | null; appointmentIds: string[] }
  | { ok: false; error: string };

/**
 * Execute the user-confirmed Link inside the caller's transaction. The caller
 * must already have re-detected the collision and checked its optimistic-write
 * token; this helper re-checks the merge itself under the merge locks.
 */
export async function executeConfirmedCustomerLink(
  trx: Transaction<DB>,
  input: {
    currentCustomerId: string | null;
    targetCustomerId: string;
    actorId: string;
    actorRole: "consultant" | "admin";
  },
): Promise<ConfirmedLinkResult> {
  if (!input.currentCustomerId) {
    return { ok: true, survivorId: input.targetCustomerId, loserId: null, appointmentIds: [] };
  }
  if (input.currentCustomerId === input.targetCustomerId) {
    return { ok: true, survivorId: input.targetCustomerId, loserId: null, appointmentIds: [] };
  }
  const plan = await planMerge(trx, input.currentCustomerId, input.targetCustomerId);
  if (plan.refusal) return { ok: false, error: plan.refusal };
  if (input.actorRole === "consultant" && !linkAllowed(plan)) {
    return { ok: false, error: ASK_ADMIN_TO_MERGE };
  }
  try {
    const merged = await executeMerge(
      trx,
      plan,
      input.actorId,
      input.actorRole === "consultant" ? "link" : "admin",
    );
    await resetCustomerRepairContext(trx);
    return {
      ok: true,
      survivorId: merged.survivorId,
      loserId: merged.loserId,
      appointmentIds: merged.scheduledAppointmentIds,
    };
  } catch (error) {
    // Only readable refusals become a result; anything else (database errors)
    // propagates so raw driver text never reaches the client.
    if (error instanceof UserFacingError) return { ok: false, error: error.message };
    throw error;
  }
}

export type LinkDecision = { canLink: boolean; refusal: string | null };

/**
 * Whether this actor may confirm the collision as a Link. When not, `refusal`
 * says why: a merge rule (e.g. Zoho contacts) applies to admins too; the
 * consultant-only limits say to ask an admin. An admin is never told to ask an
 * admin.
 */
export async function linkDecision(
  trx: Transaction<DB>,
  currentCustomerId: string | null,
  targetCustomerId: string,
  actorRole: "consultant" | "admin",
): Promise<LinkDecision> {
  if (!currentCustomerId || currentCustomerId === targetCustomerId) return { canLink: true, refusal: null };
  const plan = await planMerge(trx, currentCustomerId, targetCustomerId);
  if (plan.refusal) return { canLink: false, refusal: plan.refusal };
  if (actorRole === "admin" || linkAllowed(plan)) return { canLink: true, refusal: null };
  return { canLink: false, refusal: ASK_ADMIN_TO_MERGE };
}

/** Whether this actor may confirm the collision as a Link rather than ask an admin. */
export async function canActorLinkCustomers(
  trx: Transaction<DB>,
  currentCustomerId: string | null,
  targetCustomerId: string,
  actorRole: "consultant" | "admin",
): Promise<boolean> {
  return (await linkDecision(trx, currentCustomerId, targetCustomerId, actorRole)).canLink;
}
