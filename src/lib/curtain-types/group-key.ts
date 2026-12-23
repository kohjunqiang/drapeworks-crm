/** Opaque form value for a pre-refresh row whose only identity is pricing series. */
export function legacyBlindGroupKey(seriesId: string): string {
  return `legacy-series:${seriesId}`;
}

export function effectiveBlindGroupKey(
  catalogueGroupKey: string | null | undefined,
  seriesId: string | null | undefined,
): string | null {
  return catalogueGroupKey || (seriesId ? legacyBlindGroupKey(seriesId) : null);
}
