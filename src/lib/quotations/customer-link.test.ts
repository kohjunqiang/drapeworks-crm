import { describe, expect, it } from "vitest";

import {
  optionsAfterCustomerLink,
  resolveLinkedCustomer,
} from "./customer-link";

const OPTIONS = {
  items: [{ id: "item-1", name: "Sheer", description: "", rateCents: 45000 }],
  candidates: [{ id: "c-1", name: "Tan" }],
  linkedContactId: null as string | null,
  linkedContact: null as null | { id: string; name: string; email: string; phone: string },
  pendingSalutation: null as string | null,
  salutationSyncError: null as string | null,
};

describe("optionsAfterCustomerLink", () => {
  it("drives the confirmed identity into the loaded options immediately", () => {
    const next = optionsAfterCustomerLink(OPTIONS, { id: "c-9", name: "Mrs. Tan" });
    expect(next).toMatchObject({
      linkedContactId: "c-9",
      linkedContact: { id: "c-9", name: "Mrs. Tan", email: "", phone: "" },
      candidates: [],
    });
    // The catalogue items ride through untouched — quote lines stay usable.
    expect(next?.items).toEqual(OPTIONS.items);
  });

  it("relinks an already-linked customer to the newly confirmed one", () => {
    const linked = {
      ...OPTIONS,
      linkedContactId: "c-1",
      linkedContact: { id: "c-1", name: "Tan", email: "a@b.com", phone: "9111" },
    };
    const next = optionsAfterCustomerLink(linked, { id: "c-9", name: "Lim" });
    expect(next?.linkedContactId).toBe("c-9");
    expect(next?.linkedContact).toMatchObject({ id: "c-9", name: "Lim" });
  });

  it("keeps null options null — the session identity still drives the view", () => {
    expect(optionsAfterCustomerLink(null, { id: "c-9", name: "Lim" })).toBeNull();
  });
});

describe("resolveLinkedCustomer", () => {
  it("uses the prop identity before anything has loaded", () => {
    expect(resolveLinkedCustomer({ options: null, sessionLinked: null, propLinkedContactId: "c-1" }))
      .toEqual({ id: "c-1", contact: null });
  });

  it("shows nothing when the customer was never linked", () => {
    expect(resolveLinkedCustomer({ options: OPTIONS, sessionLinked: null, propLinkedContactId: null }))
      .toEqual({ id: null, contact: null });
  });

  it("prefers the session-confirmed identity over a stale options read", () => {
    // The options read landed BEFORE the confirm — a refresh must never let
    // it undo the linkage by re-pointing the summary at the old contact.
    const stale = {
      ...OPTIONS,
      linkedContactId: "c-1",
      linkedContact: { id: "c-1", name: "Old Tan", email: "old@x.com", phone: "" },
    };
    const resolved = resolveLinkedCustomer({
      options: stale,
      sessionLinked: { id: "c-9", name: "New Lim" },
      propLinkedContactId: "c-1",
    });
    expect(resolved.id).toBe("c-9");
    expect(resolved.contact).toMatchObject({ id: "c-9", name: "New Lim" });
    // The stale contact's details must not ride along with the new id.
    expect(resolved.contact?.email).toBe("");
  });

  it("serves the enriched contact once the re-read describes the same link", () => {
    const enriched = {
      ...OPTIONS,
      linkedContactId: "c-9",
      linkedContact: { id: "c-9", name: "New Lim", email: "lim@x.com", phone: "9222" },
    };
    const resolved = resolveLinkedCustomer({
      options: enriched,
      sessionLinked: { id: "c-9", name: "New Lim" },
      propLinkedContactId: null,
    });
    expect(resolved.contact).toEqual(enriched.linkedContact);
  });

  it("keeps the confirmed identity when enrichment never arrives", () => {
    const resolved = resolveLinkedCustomer({
      options: null,
      sessionLinked: { id: "c-9", name: "Mrs. Tan" },
      propLinkedContactId: null,
    });
    expect(resolved).toEqual({
      id: "c-9",
      contact: { id: "c-9", name: "Mrs. Tan", email: "", phone: "" },
    });
  });
});
