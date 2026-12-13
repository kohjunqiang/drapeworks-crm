// Pure customer-identity rules shared by the app, import scripts and repair.
// Keep this module free of server-only imports so tsx scripts can use it.

export const PLACEHOLDER_MOBILE_KEYS = new Set<string>([
  "00000000",
  "11111111",
  "22222222",
  "33333333",
  "44444444",
  "55555555",
  "66666666",
  "77777777",
  "88888888",
  "99999999",
  "12345678",
  "87654321",
  "91234567",
  "98765432",
] as const);

/**
 * The customer identity key is the last eight digits of a plausible phone
 * number. Punctuation and spacing are formatting; letters are not — a legacy
 * note such as "9123 4567 mum" must never invent an identity. More than 15
 * digits is outside E.164 and is treated the same way.
 */
export function mobileKey(raw: string | null | undefined): string | null {
  const value = raw?.trim() ?? "";
  if (!value) return null;
  if (/\p{L}/u.test(value)) return null;
  const digits = value.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) return null;
  const key = digits.slice(-8);
  return PLACEHOLDER_MOBILE_KEYS.has(key) ? null : key;
}

/**
 * Whether a mobile edit changes identity. Formatting is not a change: two
 * values with the same identity key are the same number. When neither side has
 * a key (blank, placeholder or unreadable), compare the trimmed text instead.
 */
export function mobileChanged(
  next: string | null | undefined,
  previous: string | null | undefined,
): boolean {
  const nextKey = mobileKey(next);
  const previousKey = mobileKey(previous);
  if (nextKey !== null || previousKey !== null) return nextKey !== previousKey;
  return (next?.trim() ?? "") !== (previous?.trim() ?? "");
}

const SALUTATION_WORDS = new Set(["mr", "mrs", "ms", "mdm", "miss", "dr"]);

/** Name words used only for the conservative same-person heuristic. */
export function nameWords(name: string | null | undefined): string[] {
  return (name ?? "")
    .toLowerCase()
    .split(/[^\p{L}]+/u)
    .filter((word) => word.length > 1 && !SALUTATION_WORDS.has(word));
}

/** Blank names are unknown, not evidence of difference. */
export function samePerson(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const left = nameWords(a);
  const right = nameWords(b);
  if (left.length === 0 || right.length === 0) return true;
  return left.some((word) => right.includes(word));
}

/** Telegram chat ids are numeric strings; surrounding whitespace is not data. */
export function normalizeTelegramChatId(
  raw: string | null | undefined,
): string | null {
  const value = raw?.trim() ?? "";
  if (!value) return null;
  return /^\d{5,15}$/.test(value) ? value : null;
}
