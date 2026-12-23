import { formatCurtainOptionLabel } from "./series";

type CatalogueRow = {
  id: string;
  status: string;
  product_line: string | null;
  series_name: string | null;
  series_index: number | null;
  label: string;
  page: string | null;
  catalogue_group_key: string | null;
  catalogue_group_label: string | null;
  catalogue_sort_order: number | null;
  catalogue_position: number | null;
  catalogue_display_label: string | null;
};

const last = Number.MAX_SAFE_INTEGER;

function compareRows(a: CatalogueRow, b: CatalogueRow) {
  const byLine = Number(b.product_line === "blind") - Number(a.product_line === "blind");
  if (byLine) return byLine;

  // Unlisted products follow the entire positioned catalogue on their line.
  // Legacy blinds retain their group order, legacy curtains use series order.
  const byLegacy = Number(a.catalogue_position == null) - Number(b.catalogue_position == null);
  if (byLegacy) return byLegacy;
  if (a.catalogue_position != null || a.product_line === "blind") {
    const byGroup = (a.catalogue_sort_order ?? last) - (b.catalogue_sort_order ?? last);
    if (byGroup) return byGroup;
  }
  return (
    (a.catalogue_position ?? last) - (b.catalogue_position ?? last) ||
    (a.series_name ?? "").localeCompare(b.series_name ?? "") ||
    (a.series_index ?? last) - (b.series_index ?? last) ||
    (a.catalogue_display_label ?? a.label).localeCompare(b.catalogue_display_label ?? b.label) ||
    a.id.localeCompare(b.id)
  );
}

// Use the printed number even if the caller loads only a subset of the book.
export function catalogueDisplayRows<T extends CatalogueRow>(rows: T[]) {
  return [...rows].sort(compareRows).map((row) => ({
    ...row,
    display_index: row.catalogue_position ?? row.series_index,
    display_label: row.catalogue_display_label ?? row.label,
  }));
}

export function catalogueOptionLabel(row: CatalogueRow & {
  display_label: string;
  display_index: number | null;
}) {
  if (row.product_line === "blind") {
    return row.display_label + (row.page ? ` ${row.page}` : "");
  }
  return formatCurtainOptionLabel({
    series: row.catalogue_group_label ?? row.series_name,
    index: row.display_index,
    page: row.page,
    label: row.display_label,
  });
}
