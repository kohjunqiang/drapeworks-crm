const CATEGORY_LABEL = {
  day: "Day",
  night: "Night",
  blind: "Blinds",
  mesh: "Mesh",
} as const;

/** The three covering kinds a window can carry, for the order-content suffix. */
export type PoWindowFlags = {
  day_curtain_type_id: string | null;
  night_curtain_type_id: string | null;
  blind_type_id: string | null;
};

/**
 * The order-content suffix — D, N and B in that fixed order, one letter per
 * covering kind present ANYWHERE on the order.
 *
 * Every PO of the order carries the same suffix, whatever its own category or
 * vendor, because it describes the whole order's contents and lets a vendor
 * place one document inside the set it arrived with. A blind-only document on
 * a day+night+blind order still ends "-DNB", not "-B".
 */
export function poContentSuffix(windows: ReadonlyArray<PoWindowFlags>): string {
  const day = windows.some((w) => w.day_curtain_type_id != null);
  const night = windows.some((w) => w.night_curtain_type_id != null);
  const blind = windows.some((w) => w.blind_type_id != null);
  return `${day ? "D" : ""}${night ? "N" : ""}${blind ? "B" : ""}`;
}

/**
 * The customer reference is document content. The customer name in this
 * filename comes from the order's customer record and is deliberately kept
 * separate from CUST REF.
 */
export function poFileName(
  poNumber: string,
  customerName: string | null,
  category: string | null,
  vendorName: string | null,
  contentSuffix = "",
): string {
  const slug = (value: string) =>
    value.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const parts = [
    "PO",
    slug(poNumber),
    customerName ? slug(customerName) : "",
    category && category in CATEGORY_LABEL
      ? CATEGORY_LABEL[category as keyof typeof CATEGORY_LABEL]
      : category
        ? slug(category)
        : "",
    vendorName ? slug(vendorName) : "",
    slug(contentSuffix),
  ].filter(Boolean);

  return `${parts.join("-") || "PO"}.pdf`;
}
