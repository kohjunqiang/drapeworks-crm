import { z } from "zod";

import { UserFacingError } from "@/lib/user-facing-error";

// Customer titles are free text in Zoho Books (the salutation field accepts
// any value, capped at 25 characters — it is not an enum). Only the four
// standard titles get a canonical spelling; every other title is preserved
// verbatim so a legitimate custom title like "Mdm" or "Prof" round-trips.
export const SALUTATION_MAX_LENGTH = 25;

const STANDARD_SALUTATIONS = new Map([
  ["mr", "Mr."],
  ["mr.", "Mr."],
  ["mrs", "Mrs."],
  ["mrs.", "Mrs."],
  ["ms", "Ms."],
  ["ms.", "Ms."],
  ["dr", "Dr."],
  ["dr.", "Dr."],
]);

// The canonical spellings offered by the Title select — also what the schemas
// normalize the standard variants to.
export const SALUTATION_PRESETS = ["Mr.", "Mrs.", "Ms.", "Dr."] as const;

/**
 * Canonicalize a customer title for storage and Zoho. Blank input (undefined,
 * null, whitespace) becomes null; a standard variant in any spelling or case
 * becomes its canonical form; anything else is kept exactly as typed.
 */
export function normalizeSalutation(
  value: string | null | undefined,
): string | null {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return null;
  return STANDARD_SALUTATIONS.get(trimmed.toLowerCase()) ?? trimmed;
}

/**
 * Zod field shared by every customer schema (curtain/mesh create, edit and
 * drafts) so a title is validated and normalized identically on every path.
 * A title longer than Zoho's 25-character limit fails here — before any
 * network call — with an actionable message.
 */
export const salutationSchema = z
  .string()
  .trim()
  .max(
    SALUTATION_MAX_LENGTH,
    "Title must be 25 characters or fewer",
  )
  .optional()
  .transform((v) => normalizeSalutation(v) ?? undefined)
  // Trailing optional keeps the OUTPUT key optional — every schema using this
  // produces `{ salutation?: string }`, matching the form defaults.
  .optional();

/**
 * The single outbound contract for a title reaching Zoho — shared by the
 * contact create AND update paths so both reject an over-cap value before any
 * network call with the same actionable message. Returns the canonical title
 * (null when blank).
 */
export function parseZohoSalutation(
  value: string | null | undefined,
): string | null {
  const normalized = normalizeSalutation(value);
  if (normalized && normalized.length > SALUTATION_MAX_LENGTH) {
    throw new UserFacingError(
      `The customer title is ${normalized.length} characters; Zoho allows ${SALUTATION_MAX_LENGTH}. Shorten the title and try again.`,
    );
  }
  return normalized;
}

const STANDARD_TITLES = new Set(STANDARD_SALUTATIONS.values());

// Only the four standard titles are ever treated as a stale prefix on a base
// name. A custom title is the consultant's verbatim text — "Dato", "Mdm" —
// and legitimately starts real names, so it is never stripped.
function isStandardTitleWord(word: string): boolean {
  const normalized = normalizeSalutation(word);
  return normalized !== null && STANDARD_TITLES.has(normalized);
}

/**
 * Zoho's contact Display Name carries the title inline ("Mr. Tan Wei Ming")
 * while the contact person keeps it in the dedicated salutation field. The
 * CRM `customers.name` is always the base identity — the title is prepended,
 * never stored inside the name.
 *
 * A base name that already opens with the SAME title — in any spelling for a
 * standard title ("Mr Tan" vs "Mr.") or verbatim for a custom one
 * ("Dato Sri Ahmad" vs "Dato Sri") — is canonicalized in place instead of
 * double-prefixed. A DIFFERENT standard prefix on the base is stale and is
 * dropped ("Mr Tan" under "Dr." → "Dr. Tan"; under a cleared title → "Tan").
 * Everything else is untouched: "Mrinal", "Drew", "Mdm Siti" under another
 * title keep their first word because it is not a known standard title.
 */
export function zohoDisplayName(
  salutation: string | null | undefined,
  baseName: string,
): string {
  const title = normalizeSalutation(salutation);
  let name = baseName.trim();
  const firstWord = name.match(/^(\S+)([\s\S]*)$/);
  // Only strip when a real name follows the prefix — a base of literally
  // "Mr" is the customer's name verbatim, not a dangling title.
  if (firstWord && firstWord[2].trimStart() && isStandardTitleWord(firstWord[1])) {
    name = firstWord[2].trimStart();
  }
  if (!title) return name;
  if (name.toLowerCase().startsWith(`${title.toLowerCase()} `)) {
    return `${title}${name.slice(title.length)}`;
  }
  return `${title} ${name}`;
}
