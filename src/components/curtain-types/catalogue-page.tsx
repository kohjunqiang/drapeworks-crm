import {
  CurtainTypesTable,
  type CurtainTypeRow,
} from "@/components/curtain-types/curtain-types-table";
import Link from "next/link";

import type { CurtainProductLine } from "@/lib/db/schema";
import {
  blindCanonicalDisplayLabel,
  blindGroupLabel,
  blindCatalogueOrdinal,
  compareBlindCatalogueRows,
} from "@/lib/curtain-types/blind-manifest";
import {
  catalogueOrdinal,
  compareCatalogueRows,
} from "@/lib/curtain-types/manifest";
import {
  loadSeriesForCatalogue,
  signCurtainTypePhotoUrls,
} from "@/lib/db/curtain-types";
import { loadActiveVendorOptions } from "@/lib/db/vendors";
import { db } from "@/lib/db/kysely";
import { centsToDisplay } from "@/lib/money";

// The Curtains and Blinds tabs are the SAME catalogue over the same tables,
// filtered by the series' product line. Sharing one loader is what keeps them
// honest: a column added for curtains shows up for blinds, and neither tab can
// drift into its own half-maintained copy of this query.
//
// Only the copy and the Day/Night category column differ, and both of those are
// decided inside CurtainTypesTable from the same productLine prop.

const COPY = {
  curtain: {
    title: "Curtains",
    blurb: "The photo-backed curtain types consultants pick from",
  },
  blind: {
    title: "Blinds",
    blurb:
      "Blinds are organised by series — the series name carries the family (Zebra, Roller, Roman)",
  },
} as const;

export async function CataloguePage({
  productLine,
}: {
  productLine: CurtainProductLine;
}) {
  const [rows, series, vendors] = await Promise.all([
    db
      .selectFrom("curtain_types")
      // innerJoin, not left: the product line lives on the series, so a type
      // without one has no tab to belong to. Safe because curtainTypeSchema
      // requires series_id — the column is nullable only for historical
      // reasons, and there are no such rows.
      .innerJoin("curtain_series", "curtain_series.id", "curtain_types.series_id")
      // Pricing is inherited from the series' chosen vendor.
      .leftJoin("vendors", "vendors.id", "curtain_series.vendor_id")
      .select([
        "curtain_types.id as id",
        "curtain_types.label as label",
        "curtain_types.category as category",
        "curtain_types.status as status",
        "curtain_types.photo_path as photo_path",
        "curtain_types.series_id as series_id",
        "curtain_types.catalogue_group_key as catalogue_group_key",
        "curtain_types.series_index as series_index",
        "curtain_types.page as page",
        "curtain_series.name as series_name",
        "curtain_series.cost_rmb_cents as cost_rmb_cents",
        "curtain_series.sale_sgd_cents as sale_sgd_cents",
        "vendors.name as vendor_name",
      ])
      .where("curtain_series.product_line", "=", productLine)
      .orderBy("curtain_series.name", "asc")
      .orderBy("curtain_types.series_index", "asc")
      .orderBy("curtain_types.label", "asc")
      .execute(),
    loadSeriesForCatalogue(productLine),
    loadActiveVendorOptions(),
  ]);

  // The curtain tab lists products in the supplied catalogue sequence; rows
  // not in the manifest (and the whole blinds tab) keep the existing
  // name/index/label ordering.
  if (productLine === "curtain") {
    rows.sort((a, b) =>
      compareCatalogueRows(
        {
          category: a.category,
          seriesName: a.series_name,
          seriesIndex: a.series_index,
          label: a.label,
        },
        {
          category: b.category,
          seriesName: b.series_name,
          seriesIndex: b.series_index,
          label: b.label,
        },
      ),
    );
  } else {
    rows.sort((a, b) =>
      compareBlindCatalogueRows(
        {
          groupKey: a.catalogue_group_key,
          seriesName: a.series_name,
          seriesIndex: a.series_index,
          label: blindCanonicalDisplayLabel({ id: a.id, label: a.label }),
        },
        {
          groupKey: b.catalogue_group_key,
          seriesName: b.series_name,
          seriesIndex: b.series_index,
          label: blindCanonicalDisplayLabel({ id: b.id, label: b.label }),
        },
      ),
    );
  }

  const paths = rows.map((r) => r.photo_path).filter((p): p is string => !!p);
  const urls = await signCurtainTypePhotoUrls(paths);

  const curtainTypes: CurtainTypeRow[] = rows.map((r) => ({
    id: r.id,
    label:
      productLine === "blind"
        ? blindCanonicalDisplayLabel({ id: r.id, label: r.label })
        : r.label,
    raw_label: r.label,
    catalogue_group_key: r.catalogue_group_key,
    catalogue_group_label: blindGroupLabel(r.catalogue_group_key),
    category: r.category,
    status: r.status,
    photo_path: r.photo_path,
    photoUrl: r.photo_path ? (urls.get(r.photo_path) ?? null) : null,
    series_id: r.series_id,
    series_name: r.series_name,
    series_index: r.series_index,
    display_index:
      productLine === "blind"
        ? blindCatalogueOrdinal(
            r.catalogue_group_key,
            blindCanonicalDisplayLabel({ id: r.id, label: r.label }),
          ) ?? r.series_index
        : catalogueOrdinal(r.category, r.series_name, r.label) ?? r.series_index,
    page: r.page,
    // Inherited from the series (read-only here).
    vendor_name: r.vendor_name,
    cost_rmb: r.cost_rmb_cents != null ? centsToDisplay(r.cost_rmb_cents) : null,
    sale_sgd: r.sale_sgd_cents != null ? centsToDisplay(r.sale_sgd_cents) : null,
  }));

  const copy = COPY[productLine];

  // The consultation form offers PRICED blinds only — an unpriced one would
  // quote at S$0 while still charging install. Without this notice an admin
  // would add blinds, see nothing appear on a consultation, and have no way to
  // tell why. Mirrors the mesh tab's sellable gate.
  const sellable = series.some((s) => s.is_active && s.sale_sgd != null);

  return (
    <>
      <div className="mb-6">
        <h2 className="text-lg font-semibold text-slate-900">{copy.title}</h2>
        <p className="text-sm text-slate-500 mt-1">{copy.blurb}</p>
      </div>

      {productLine === "blind" && !sellable && series.length > 0 && (
        <div className="mb-6 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          <p className="font-medium">
            Blinds aren&rsquo;t available on consultations yet.
          </p>
          <p className="mt-1.5">
            No blind series has a sale price. Open{" "}
            <span className="font-medium">Manage series</span> below and set the
            cost (RMB/m) and sale (SGD/m) on at least one active series —
            everything in that series inherits it. Until then the
            Curtains/Blinds toggle stays hidden, so nothing can be quoted at
            S$0.
          </p>
          <p className="mt-1.5">
            Install cost is set separately in{" "}
            <Link href="/admin/pricing-settings" className="underline font-medium">
              Pricing settings
            </Link>
            .
          </p>
        </div>
      )}
      <CurtainTypesTable
        curtainTypes={curtainTypes}
        series={series}
        vendors={vendors}
        productLine={productLine}
      />
    </>
  );
}
