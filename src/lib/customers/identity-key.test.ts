import { describe, expect, it } from "vitest";

import { mobileChanged, mobileKey, normalizeTelegramChatId, PLACEHOLDER_MOBILE_KEYS, samePerson } from "./identity-key";

describe("mobileKey", () => {
  it("uses the last eight digits of formatted Singapore numbers", () => {
    expect(mobileKey("+65 8123 4567")).toBe("81234567");
    expect(mobileKey("0065 8234 5678")).toBe("82345678");
    expect(mobileKey("8123 4567")).toBe("81234567");
  });

  it("rejects placeholders, letters, and implausible lengths", () => {
    for (const key of PLACEHOLDER_MOBILE_KEYS) expect(mobileKey(key)).toBeNull();
    expect(mobileKey("91234567")).toBeNull();
    expect(mobileKey("1234567")).toBeNull();
    expect(mobileKey("9123 4567 mum")).toBeNull();
    expect(mobileKey("1234567890123456")).toBeNull();
    expect(mobileKey("+65 8123 4567 ext 9")).toBeNull();
  });

  it("rejects blank input", () => {
    expect(mobileKey(null)).toBeNull();
    expect(mobileKey(undefined)).toBeNull();
    expect(mobileKey("   ")).toBeNull();
  });
});

describe("samePerson", () => {
  it("matches a shared name word after case, punctuation, and salutation cleanup", () => {
    expect(samePerson("Mr. Tan Wei Ming", "wei-ming tan")).toBe(true);
    expect(samePerson("Mdm Siti Nurhaliza", "Siti")).toBe(true);
  });

  it("treats blank names as unknown rather than evidence of difference", () => {
    expect(samePerson("", "Alex Tan")).toBe(true);
    expect(samePerson(null, undefined)).toBe(true);
  });

  it("keeps unrelated names apart and ignores one-letter words", () => {
    expect(samePerson("Alex Tan", "Riley Lim")).toBe(false);
    expect(samePerson("A Lee", "A Tan")).toBe(false);
  });
});

describe("normalizeTelegramChatId", () => {
  it("accepts numeric chat ids and trims whitespace", () => {
    expect(normalizeTelegramChatId(" 812345678 ")).toBe("812345678");
  });

  it("rejects non-numeric and implausible ids", () => {
    expect(normalizeTelegramChatId("abc")).toBeNull();
    expect(normalizeTelegramChatId("1234")).toBeNull();
    expect(normalizeTelegramChatId("1234567890123456")).toBeNull();
  });
});

describe("mobileChanged", () => {
  // Illustrative numbers only (not customer data).
  it("treats formatting-only differences as unchanged (same identity key)", () => {
    expect(mobileChanged("+65 1000 2345", "10002345")).toBe(false);
    expect(mobileChanged("1000-2345", "+65 1000 2345")).toBe(false);
    expect(mobileChanged("0065 1000 2345", " 10002345 ")).toBe(false);
  });

  it("treats a different key as a change", () => {
    expect(mobileChanged("10002346", "10002345")).toBe(true);
  });

  it("treats adding or clearing a keyed mobile as a change", () => {
    expect(mobileChanged("10002345", null)).toBe(true);
    expect(mobileChanged(null, "10002345")).toBe(true);
    expect(mobileChanged("", "10002345")).toBe(true);
  });

  it("compares trimmed text only when neither side has a key", () => {
    expect(mobileChanged(" 1234 ", "1234")).toBe(false);
    expect(mobileChanged("1234", "12345")).toBe(true);
    expect(mobileChanged(null, "")).toBe(false);
    expect(mobileChanged(undefined, null)).toBe(false);
    // A placeholder has no key, so its text is compared.
    expect(mobileChanged("9123 4567", "9123 4567")).toBe(false);
    expect(mobileChanged("9123 4567", "91234567")).toBe(true);
  });
});
