// Pure state transitions for the quotation workspace's Zoho customer link.
// Kept out of the component so the confirm/refresh ordering is unit-testable
// without a DOM — the workspace feeds these the results of its server calls.

export type ZohoLinkedIdentity = { id: string; name: string };

export type ZohoLinkedContact = ZohoLinkedIdentity & {
  email: string;
  phone: string;
};

type OptionsLike<Contact extends ZohoLinkedContact = ZohoLinkedContact> = {
  linkedContactId: string | null;
  linkedContact: Contact | null;
  candidates: unknown[];
};

/**
 * Patch loaded options for a just-confirmed link. The authoritative identity
 * returned by the action becomes the linked contact immediately — candidates
 * and any previous link are dropped — so the summary and dependent quote
 * controls reflect the confirmation before the guarded re-read enriches it.
 * Null options (a load that never landed) stay null; the session-linked
 * identity still drives the view via resolveLinkedCustomer.
 */
export function optionsAfterCustomerLink<T extends OptionsLike | null>(
  options: T,
  identity: ZohoLinkedIdentity,
): T {
  if (!options) return options;
  return {
    ...options,
    linkedContactId: identity.id,
    linkedContact: { id: identity.id, name: identity.name, email: "", phone: "" },
    candidates: [],
  } as T;
}

/**
 * Resolve the effective linked customer for rendering. The session-confirmed
 * identity wins over a stale options read and the initial prop — a refresh
 * that predates the link can never undo the linkage. Enriched contact details
 * are used only when they describe the resolved id, so an out-of-date
 * linkedContact can't display the previous customer beside the new link.
 */
export function resolveLinkedCustomer(input: {
  options: { linkedContactId: string | null; linkedContact: ZohoLinkedContact | null } | null;
  sessionLinked: { id: string; name: string; email?: string; phone?: string } | null;
  propLinkedContactId: string | null;
}): { id: string | null; contact: ZohoLinkedContact | null } {
  const id =
    input.sessionLinked?.id ??
    input.options?.linkedContactId ??
    input.propLinkedContactId;
  if (!id) return { id: null, contact: null };
  const contact =
    input.options?.linkedContact && input.options.linkedContact.id === id
      ? input.options.linkedContact
      : input.sessionLinked && input.sessionLinked.id === id
        ? {
            id: input.sessionLinked.id,
            name: input.sessionLinked.name,
            email: input.sessionLinked.email ?? "",
            phone: input.sessionLinked.phone ?? "",
          }
        : null;
  return { id, contact };
}
