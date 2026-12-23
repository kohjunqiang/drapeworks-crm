// Pure helpers for the consultation form's series-first curtain pickers.
// No "server-only" — imported by client components and unit tests.
//
// The series is a transient form field (validated in the payload, never a
// windows column): a saved or template product seeds it, and the pick
// filters the product list. Clearing a series clears only an incompatible
// product on the SAME layer — never the other layer or window.

type CurtainGroupIdentity = {
  seriesId: string | null;
  catalogueGroupKey?: string | null;
};

export function curtainOptionGroupKey(option?: CurtainGroupIdentity) {
  return option?.catalogueGroupKey ?? option?.seriesId;
}

export type SeriesSelectableOption = CurtainGroupIdentity & {
  id: string;
  catalogueGroupLabel?: string | null;
  seriesName: string | null;
  isActive: boolean;
};

export type SeriesOption = { value: string; label: string };

/**
 * Distinct series for one Day/Night layer, in the order the catalogue-sorted
 * options first present them. Built from ACTIVE products — a series with no
 * sellable product is not a real choice — plus the series of the currently
 * selected product when that product is discontinued, so the saved selection
 * still renders on its own window.
 */
export function seriesOptionsForLayer<T extends SeriesSelectableOption>(
  options: T[],
  selectedId: string | undefined,
): SeriesOption[] {
  const seen = new Set<string>();
  const out: SeriesOption[] = [];
  for (const o of options) {
    const key = curtainOptionGroupKey(o);
    if (!key || (!o.isActive && o.id !== selectedId) || seen.has(key)) continue;
    seen.add(key);
    out.push({
      value: key,
      label: (o.catalogueGroupLabel ?? o.seriesName ?? "").replace(/\s*\(day\)\s*$/i, ""),
    });
  }
  return out;
}

/**
 * Products pickable inside a chosen series: active rows only, in the option
 * array's catalogue order. The currently-selected product is appended when
 * it is discontinued so the saved value can render — it is the caller's own
 * selection, never a new pick, so it lands at the END of the list.
 */
export function productsForSeries<T extends SeriesSelectableOption>(
  options: T[],
  seriesId: string,
  selectedId: string | undefined,
): T[] {
  const active = options.filter((o) => curtainOptionGroupKey(o) === seriesId && o.isActive);
  const selected = options.find((o) => o.id === selectedId);
  if (
    selected &&
    !selected.isActive &&
    curtainOptionGroupKey(selected) === seriesId &&
    !active.some((o) => o.id === selected.id)
  ) {
    return [...active, selected];
  }
  return active;
}

/**
 * A series pick is compatible with the current product when the pick is
 * empty (nothing to conflict with — clearing also clears the product via the
 * caller) or the product belongs to it.
 */
export function selectionCompatibleWithSeries(
  selected: CurtainGroupIdentity | undefined,
  seriesId: string,
): boolean {
  if (!selected) return true;
  return curtainOptionGroupKey(selected) === seriesId;
}

/**
 * The series a layer's picker shows: the form field wins when it names a
 * series, but a legacy recovered draft can hold "" (or nothing) beside a
 * saved fabric — the fabric's own series fills in so the select never shows
 * None while the product sits enabled.
 */
export function effectiveSeriesId(
  fieldValue: string | null | undefined,
  selectedSeriesId: string | null | undefined,
): string {
  return fieldValue || selectedSeriesId || "";
}

/**
 * True when the field is blank/missing but a fabric already implies a
 * series — only reachable via payloads that predate the series field, since
 * choosing None clears the product and a product can't be picked without a
 * series. The caller writes the derived series back so displayed and
 * submitted state align.
 */
export function seriesFieldNeedsHeal(
  fieldValue: string | null | undefined,
  selectedSeriesId: string | null | undefined,
): boolean {
  return !fieldValue && !!selectedSeriesId;
}
