import { describe, expect, it } from "vitest";

import { percentLineCents } from "./line-amounts";

describe("percentLineCents", () => {
  it("keeps discount plus net equal to a whole-cent gross for 120.50 at 5%", () => {
    expect(percentLineCents({ rateCents: 12050, quantity: 1, percent: 5 })).toEqual({
      grossCents: 12050,
      wholeCentGross: true,
      discountCents: 603,
      netCents: 11447,
    });
  });

  it("keeps discount plus net equal to a whole-cent gross for 19.90 at 15%", () => {
    expect(percentLineCents({ rateCents: 1990, quantity: 1, percent: 15 })).toEqual({
      grossCents: 1990,
      wholeCentGross: true,
      discountCents: 299,
      netCents: 1691,
    });
  });

  it("rounds negative half cents away from zero while preserving the whole-cent sum", () => {
    const amounts = percentLineCents({ rateCents: -12050, quantity: 1, percent: 5 });
    expect(amounts).toMatchObject({
      grossCents: -12050,
      wholeCentGross: true,
      discountCents: -603,
      netCents: -11447,
    });
    expect(amounts.discountCents + amounts.netCents).toBe(amounts.grossCents);
  });

  it("keeps the legacy independent net rounding for a fractional-cent gross", () => {
    expect(percentLineCents({ rateCents: 3, quantity: 0.5, percent: 50 })).toEqual({
      grossCents: 1.5,
      wholeCentGross: false,
      discountCents: 1,
      netCents: 1,
    });
  });

  it("uses exact decimal arithmetic for fractional quantities and percentages", () => {
    expect(percentLineCents({ rateCents: 1000, quantity: 2.5, percent: 12.5 })).toEqual({
      grossCents: 2500,
      wholeCentGross: true,
      discountCents: 313,
      netCents: 2187,
    });
  });
});
