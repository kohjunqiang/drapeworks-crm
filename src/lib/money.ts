export function dollarsToCents(value: string | number | null | undefined): number {
  if (value === null || value === undefined || value === "") return 0;
  const num = typeof value === "string" ? parseFloat(value) : value;
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(num * 100);
}

export function centsToDisplay(cents: number | null | undefined): string {
  const n = cents ?? 0;
  return (n / 100).toFixed(2);
}

const SGD_WHOLE = new Intl.NumberFormat("en-SG", {
  style: "currency",
  currency: "SGD",
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

const SGD_CENTS = new Intl.NumberFormat("en-SG", {
  style: "currency",
  currency: "SGD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function formatSGD(cents: number | null | undefined): string {
  const value = cents ?? 0;
  return (value % 100 === 0 ? SGD_WHOLE : SGD_CENTS).format(value / 100);
}

function normalizeSgdPrefix(formatted: string): string {
  if (formatted.startsWith("S$") || formatted.startsWith("-S$")) return formatted;
  return formatted.replace(/^(-?)(?:SGD\s*|\$)/, "$1S$");
}

export function formatSgd(cents: number | null | undefined): string {
  return normalizeSgdPrefix(formatSGD(cents));
}

export function formatSgdCents(cents: number | null | undefined): string {
  return normalizeSgdPrefix(SGD_CENTS.format((cents ?? 0) / 100));
}
