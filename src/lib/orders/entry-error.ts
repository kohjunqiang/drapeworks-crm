import type { EntryOffer } from "./entry-rules";

/**
 * Phase 18 §C: thrown inside a consultation create transaction (rolling it
 * back) when the job cannot join an enquiry as submitted; identityRefusal
 * turns it into a returned refusal carrying the offer.
 */
export class EntryRefusalError extends Error {
  constructor(message: string, readonly offer: EntryOffer) {
    super(message);
    this.name = "EntryRefusalError";
  }
}
