// Pure helpers for the consultation form's Series-first blind picker.
// No "server-only" — imported by client components and unit tests.

import { blindGroupLabel, legacyBlindGroupKey } from "./blind-manifest";

export type BlindSelectableOption = {
  id: string;
  /** Canonical catalogue group after the refresh; null on a legacy row. */
  catalogueGroupKey: string | null;
  /** Physical pricing series identity/name — the pre-refresh compatibility group. */
  seriesId: string | null;
  seriesName: string | null;
  isActive: boolean;
};

export type BlindGroupOption = { value: string; label: string };

export function blindOptionGroupKey(
  option: Pick<BlindSelectableOption, "catalogueGroupKey" | "seriesId">,
): string | null {
  return (
    option.catalogueGroupKey ||
    (option.seriesId ? legacyBlindGroupKey(option.seriesId) : null)
  );
}

function blindOptionGroupLabel(option: BlindSelectableOption): string {
  if (option.catalogueGroupKey) {
    return blindGroupLabel(option.catalogueGroupKey) ?? option.catalogueGroupKey;
  }
  return option.seriesName ?? "Legacy blinds";
}

/**
 * Distinct blind groups in the order the (manifest-sorted) product options
 * first present them. Active products define the choices; the group of the
 * window's own discontinued product is retained so its saved value renders.
 */
export function blindGroupOptions<T extends BlindSelectableOption>(
  options: T[],
  selectedId: string | undefined,
): BlindGroupOption[] {
  const seen = new Set<string>();
  const out: BlindGroupOption[] = [];
  for (const option of options) {
    if (!option.isActive && option.id !== selectedId) continue;
    const key = blindOptionGroupKey(option);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ value: key, label: blindOptionGroupLabel(option) });
  }
  return out;
}

/** Active products inside one group; the window's own discontinued pick appends last. */
export function blindProductsForGroup<T extends BlindSelectableOption>(
  options: T[],
  groupKey: string,
  selectedId: string | undefined,
): T[] {
  const active = options.filter(
    (option) => blindOptionGroupKey(option) === groupKey && option.isActive,
  );
  const selected = options.find((option) => option.id === selectedId);
  if (
    selected &&
    !selected.isActive &&
    blindOptionGroupKey(selected) === groupKey &&
    !active.some((option) => option.id === selected.id)
  ) {
    return [...active, selected];
  }
  return active;
}

export function blindSelectionCompatibleWithGroup(
  selected: Pick<BlindSelectableOption, "catalogueGroupKey" | "seriesId"> | undefined,
  groupKey: string,
): boolean {
  if (!selected) return true;
  return blindOptionGroupKey(selected) === groupKey;
}

/**
 * Whether changing the group must clear the product id. Compatibility alone is
 * not enough: a persisted/draft id that does not resolve to any loaded option
 * is invisible UI state and must never survive None or a group switch.
 */
export function shouldClearBlindProductOnGroupChange(
  selected: Pick<BlindSelectableOption, "catalogueGroupKey" | "seriesId"> | undefined,
  nextGroupKey: string,
  selectedId: string | undefined,
): boolean {
  if (!nextGroupKey) return true;
  if (selectedId && !selected) return true;
  return !blindSelectionCompatibleWithGroup(selected, nextGroupKey);
}

/** The picker field wins; a legacy/template payload derives from its product. */
export function effectiveBlindGroupField(
  fieldValue: string | null | undefined,
  selectedGroupKey: string | null | undefined,
): string {
  return fieldValue || selectedGroupKey || "";
}

export function blindGroupFieldNeedsHeal(
  fieldValue: string | null | undefined,
  selectedGroupKey: string | null | undefined,
): boolean {
  return !fieldValue && !!selectedGroupKey;
}
