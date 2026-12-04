import { describe, expect, it } from "vitest";

import { meshOrderDraftSchema } from "./validation/mesh";
import { orderDraftSchema } from "./validation/order";
import {
  normalizeSalutation,
  salutationSchema,
  zohoDisplayName,
} from "./salutation";

describe("normalizeSalutation", () => {
  it("canonicalizes the standard titles in any spelling or case", () => {
    for (const variant of ["Mr", "Mr.", "mr", "MR.", " mr "]) {
      expect(normalizeSalutation(variant)).toBe("Mr.");
    }
    expect(normalizeSalutation("Mrs")).toBe("Mrs.");
    expect(normalizeSalutation("mrs.")).toBe("Mrs.");
    expect(normalizeSalutation("Ms")).toBe("Ms.");
    expect(normalizeSalutation("DR")).toBe("Dr.");
  });

  it("preserves a custom title verbatim — Zoho salutation is free text", () => {
    expect(normalizeSalutation("Mdm")).toBe("Mdm");
    expect(normalizeSalutation("Prof. Hendricks")).toBe("Prof. Hendricks");
    expect(normalizeSalutation("Mx.")).toBe("Mx.");
    expect(normalizeSalutation("Master")).toBe("Master");
  });

  it("returns null for absent or blank input", () => {
    expect(normalizeSalutation(undefined)).toBeNull();
    expect(normalizeSalutation(null)).toBeNull();
    expect(normalizeSalutation("")).toBeNull();
    expect(normalizeSalutation("   ")).toBeNull();
  });
});

describe("salutationSchema", () => {
  it("trims and normalizes, so Mr and Mr. store identically", () => {
    expect(salutationSchema.parse("Mr")).toBe("Mr.");
    expect(salutationSchema.parse(" Mr. ")).toBe("Mr.");
  });

  it("rejects a title beyond Zoho's 25-character cap", () => {
    expect(salutationSchema.safeParse("x".repeat(26)).success).toBe(false);
    expect(salutationSchema.safeParse("x".repeat(25)).success).toBe(true);
  });

  it("keeps a blank or absent title unset — never guessed", () => {
    expect(salutationSchema.parse(undefined)).toBeUndefined();
    expect(salutationSchema.parse("")).toBeUndefined();
    expect(salutationSchema.parse("   ")).toBeUndefined();
  });

  it("normalizes identically through the curtain and mesh draft schemas", () => {
    const customer = { name: "Tan", mobile: "91234567" };
    const curtain = orderDraftSchema.parse({
      customer: { ...customer, salutation: "Mr" },
      order: {},
      rooms: [],
    });
    const mesh = meshOrderDraftSchema.parse({
      customer: { ...customer, salutation: "mrs" },
      order: {},
      rooms: [],
    });
    expect(curtain.customer.salutation).toBe("Mr.");
    expect(mesh.customer.salutation).toBe("Mrs.");
  });
});

describe("zohoDisplayName", () => {
  it("composes title + base name exactly once", () => {
    expect(zohoDisplayName("Mr", "Tan Wei Ming")).toBe("Mr. Tan Wei Ming");
    expect(zohoDisplayName("Mdm", "Siti")).toBe("Mdm Siti");
  });

  it("canonicalizes an equivalent prefix already on the name — no doubling", () => {
    expect(zohoDisplayName("Mr.", "Mr Tan")).toBe("Mr. Tan");
    expect(zohoDisplayName("Mr", "Mr. Tan")).toBe("Mr. Tan");
  });

  it("matches a whole multi-word custom title — never a doubled prefix", () => {
    expect(zohoDisplayName("Dato Sri", "Dato Sri Ahmad")).toBe("Dato Sri Ahmad");
    expect(zohoDisplayName("dato sri", "Dato Sri Ahmad")).toBe("dato sri Ahmad");
  });

  it("drops a stale standard prefix under a different or cleared title", () => {
    // A legacy "Mr Tan" base must never surface as "Dr. Mr Tan".
    expect(zohoDisplayName("Dr.", "Mr Tan")).toBe("Dr. Tan");
    expect(zohoDisplayName("Dr.", "Mr. Tan")).toBe("Dr. Tan");
    expect(zohoDisplayName(null, "Mr. Tan")).toBe("Tan");
  });

  it("leaves real names starting with the same letters untouched", () => {
    expect(zohoDisplayName("Mr.", "Mrinal Sharma")).toBe("Mr. Mrinal Sharma");
    expect(zohoDisplayName("Dr.", "Drew Lim")).toBe("Dr. Drew Lim");
    // Non-standard words are never treated as a title — "Mdm" is verbatim.
    expect(zohoDisplayName("Dr.", "Mdm Siti")).toBe("Dr. Mdm Siti");
    // A base that is ONLY a title word is a name verbatim, not a stale prefix.
    expect(zohoDisplayName("Mr", "Mr")).toBe("Mr. Mr");
  });

  it("drops the title entirely when it is cleared", () => {
    expect(zohoDisplayName(null, "Mr. Tan")).toBe("Tan");
    expect(zohoDisplayName(null, "Tan Wei Ming")).toBe("Tan Wei Ming");
    expect(zohoDisplayName(undefined, "  Siti  ")).toBe("Siti");
  });
});
