// Readable identity-collision refusals for the consultation and order-edit
// actions. Those actions return their success payload directly and throw on
// failure; a thrown message is redacted in production, so a collision is
// thrown as CustomerCollisionError INSIDE the transaction (rolling it back)
// and converted to a returned CustomerCollisionRefusal outside it.
import type { Transaction } from "kysely";

import type { DB } from "../db/schema";
import { linkDecision, type LinkDecision } from "./confirm-link";
import { CustomerIdentityError, identityWriteError, type IdentityCollision } from "./identity";
import { ASK_ADMIN_TO_MERGE, type CustomerCollisionInfo, type CustomerCollisionRefusal } from "./collision-types";
import { EntryRefusalError } from "../orders/entry-error";

export { isCustomerCollisionRefusal, type CustomerCollisionInfo, type CustomerCollisionRefusal } from "./collision-types";

export class CustomerCollisionError extends Error {
  constructor(readonly refusal: CustomerCollisionRefusal) {
    super(refusal.error);
    this.name = "CustomerCollisionError";
  }
}

/**
 * The one wording for an identity match: "Matches <name>, lead <ref>", without
 * the lead part when the customer has no open lead, plus why Link is not
 * offered when it is not.
 */
export function collisionMessage(
  collision: Pick<IdentityCollision, "name" | "leadRef">,
  decision?: LinkDecision,
): string {
  const base = `Matches ${collision.name}${collision.leadRef ? `, lead ${collision.leadRef}` : ""}`;
  if (!decision || decision.canLink) return base;
  return `${base}. ${decision.refusal ?? ASK_ADMIN_TO_MERGE}`;
}

/** The returned refusal for a detected collision, with this actor's Link decision. */
export async function describeCollision(
  trx: Transaction<DB>,
  currentCustomerId: string | null,
  collision: IdentityCollision,
  actorRole: "consultant" | "admin",
): Promise<{ ok: false; error: string; collision: CustomerCollisionInfo }> {
  const decision = await linkDecision(trx, currentCustomerId, collision.customerId, actorRole);
  return {
    ok: false,
    error: collisionMessage(collision, decision),
    collision: { ...collision, canLink: decision.canLink, refusal: decision.refusal },
  };
}

/** Build (not throw) the refusal for a detected collision, with the Link decision. */
export async function collisionError(
  trx: Transaction<DB>,
  currentCustomerId: string | null,
  collision: IdentityCollision,
  actorRole: "consultant" | "admin",
): Promise<CustomerCollisionError> {
  const described = await describeCollision(trx, currentCustomerId, collision, actorRole);
  return new CustomerCollisionError({ refused: true, error: described.error, collision: described.collision });
}

/**
 * The returned refusal for an identity error thrown inside an order action's
 * transaction (collision, merged/unavailable customer, concurrent save), or
 * null when the error is something else and must keep propagating.
 */
export function identityRefusal(error: unknown): CustomerCollisionRefusal | null {
  if (error instanceof CustomerCollisionError) return error.refusal;
  if (error instanceof EntryRefusalError) return { refused: true, error: error.message, collision: null, entry: error.offer };
  const mapped = identityWriteError(error);
  if (mapped instanceof CustomerIdentityError) return { refused: true, error: mapped.message, collision: null };
  return null;
}

/** A refusal without a Link target (stale confirmation, merge refused, …). */
export function linkRefusal(message: string): CustomerCollisionError {
  return new CustomerCollisionError({ refused: true, error: message, collision: null });
}
