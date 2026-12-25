import { describe, expect, it } from "vitest";

import { formatSGD, formatSgd, formatSgdCents } from "./money";

describe("formatSGD", () => {
  it("keeps whole-dollar amounts compact", () => {
    expect(formatSGD(100)).toBe("$1");
  });

  it("does not round away cents", () => {
    expect(formatSGD(50)).toBe("$0.50");
    expect(formatSGD(150)).toBe("$1.50");
  });
});

describe("formatSgd", () => {
  it("keeps whole-dollar amounts compact with the S$ prefix", () => {
    expect(formatSgd(100)).toBe("S$1");
    expect(formatSgd(1_683_600)).toBe("S$16,836");
  });

  it("does not round away cents", () => {
    expect(formatSgd(50)).toBe("S$0.50");
    expect(formatSgd(150)).toBe("S$1.50");
  });
});

describe("formatSgdCents", () => {
  it("always shows two decimals with the S$ prefix", () => {
    expect(formatSgdCents(1_683_600)).toBe("S$16,836.00");
    expect(formatSgdCents(50)).toBe("S$0.50");
    expect(formatSgdCents(0)).toBe("S$0.00");
  });

  it("treats a missing amount as zero", () => {
    expect(formatSgdCents(null)).toBe("S$0.00");
    expect(formatSgdCents(undefined)).toBe("S$0.00");
  });
});
