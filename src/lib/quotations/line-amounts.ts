export type DecimalParts = { numerator: bigint; scale: bigint; text: string };

// Parse decimal values without a floating tolerance or rounding sub-cent input.
export function decimal(value: unknown): DecimalParts {
  if (typeof value !== "string" && typeof value !== "number") throw new Error("Missing numeric value");
  const text = String(value).trim();
  if (!/^\d+(?:\.\d{1,6})?$/.test(text)) throw new Error("Invalid decimal value");
  const [whole, fraction = ""] = text.split(".");
  const normalized = `${BigInt(whole)}${fraction.replace(/0+$/, "") ? `.${fraction.replace(/0+$/, "")}` : ""}`;
  return { numerator: BigInt(whole + fraction), scale: BigInt(10) ** BigInt(fraction.length), text: normalized };
}

export const rounded = (numerator: bigint, denominator: bigint): number => numerator < BigInt(0)
  ? -rounded(-numerator, denominator)
  : Number((numerator * BigInt(2) + denominator) / (denominator * BigInt(2)));

const decimalInput = (value: number | string) => typeof value === "number" ? value.toFixed(6) : value;

export function percentLineCents(input: { rateCents: number; quantity: number | string; percent: number | string }): {
  grossCents: number;
  wholeCentGross: boolean;
  discountCents: number;
  netCents: number;
} {
  if (!Number.isSafeInteger(input.rateCents)) throw new Error("Invalid rate");
  const quantity = decimal(decimalInput(input.quantity));
  const percent = decimal(decimalInput(input.percent));
  const hundred = BigInt(100);
  const grossNumerator = BigInt(input.rateCents) * quantity.numerator;
  const grossDenominator = quantity.scale;
  const percentDenominator = percent.scale * hundred;
  const discountNumerator = grossNumerator * percent.numerator;
  const discountDenominator = quantity.scale * percentDenominator;
  const discountCents = rounded(discountNumerator, discountDenominator);
  const wholeCentGross = grossNumerator % grossDenominator === BigInt(0);
  const grossCents = Number(grossNumerator) / Number(grossDenominator);
  const netCents = wholeCentGross
    ? grossCents - discountCents
    : rounded(grossNumerator * (percentDenominator - percent.numerator), discountDenominator);
  return { grossCents, wholeCentGross, discountCents, netCents };
}
