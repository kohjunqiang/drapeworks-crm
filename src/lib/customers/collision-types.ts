// Client-safe shapes for identity-collision refusals (no database imports), so
// forms can narrow an action result without bundling server modules.
import type { EntryOffer } from "../orders/entry-rules";

/** Shown when Link is not offered and no merge rule explains why. */
export const ASK_ADMIN_TO_MERGE = "Ask an admin to merge these customers.";

export type CustomerCollisionInfo = {
  customerId: string;
  name: string;
  leadId: string | null;
  leadRef: string | null;
  canLink: boolean;
  /** Why Link is not offered (merge rule or "ask an admin"); null when it is. */
  refusal?: string | null;
};

export type CustomerCollisionRefusal = {
  refused: true;
  error: string;
  collision: CustomerCollisionInfo | null;
  /**
   * Phase 18 §C: the consultation could not join an enquiry as submitted —
   * Reopen first, choose Add / New enquiry, or confirm a second same-line
   * quote. The form acts on it without losing its input.
   */
  entry?: EntryOffer;
};

export function isCustomerCollisionRefusal(value: unknown): value is CustomerCollisionRefusal {
  return typeof value === "object" && value !== null && (value as { refused?: unknown }).refused === true;
}
