// Authoritative blind catalogue — the 2026-12 supplier refresh.
//
// Rows are verbatim: leading zeroes, variant characters and array order are
// supplier data, not presentation preferences. The catalogue GROUP is a new
// selection concept and deliberately is not curtain_series: the physical
// series remains the pricing/vendor entity, while these keys are what the
// Series-first blind picker groups by.
//
// Single source of truth for:
//  - the operator reconciliation command (scripts/refresh-blind-catalogue.ts)
//  - display ordering in the admin catalogue and the consultation picker
//  - canonical display labels for aliased Cedar rows
//
// Deliberately NOT a migration or app-startup seed: the database is only
// reconciled to this list by the explicit operator command.

import { CURTAIN_CATALOGUE } from "./manifest";

export type BlindGroupDefinition = {
  key: string;
  label: string;
  /** Short identity used only when the same product code exists in groups. */
  disambiguator: string;
};

// Supplied group order. These labels are deliberately unambiguous where the
// family alone is not — “Venetian” and “Roman” each have several groups.
export const BLIND_GROUPS = [
  {
    key: "venetian-maple-vb-polymer-2-5cm",
    label: "Venetian — Maple VB Polymer 2.5cm",
    disambiguator: "2.5cm",
  },
  {
    key: "venetian-maple-vb-polymer-3-5cm",
    label: "Venetian — Maple VB Polymer 3.5cm",
    disambiguator: "3.5cm",
  },
  {
    key: "venetian-maple-vb-polymer-5-0cm",
    label: "Venetian — Maple VB Polymer 5.0cm",
    disambiguator: "5.0cm",
  },
  {
    key: "venetian-cedar-vb-wood",
    label: "Venetian — Cedar VB Wood",
    disambiguator: "Cedar VB Wood",
  },
  { key: "roller", label: "Roller", disambiguator: "Roller" },
  { key: "combi", label: "Combi", disambiguator: "Combi" },
  {
    key: "roman-day-essential",
    label: "Roman — Day Essential",
    disambiguator: "Roman Day Essential",
  },
  {
    key: "roman-day-signature",
    label: "Roman — Day Signature",
    disambiguator: "Roman Day Signature",
  },
  {
    key: "roman-day-zen",
    label: "Roman — Day Zen",
    disambiguator: "Roman Day Zen",
  },
  {
    key: "roman-night-performance",
    label: "Roman — Night Performance",
    disambiguator: "Roman Night Performance",
  },
  {
    key: "roman-night-signature",
    label: "Roman — Night Signature",
    disambiguator: "Roman Night Signature",
  },
  {
    key: "roman-night-ultimate",
    label: "Roman — Night Ultimate",
    disambiguator: "Roman Night Ultimate",
  },
] as const satisfies readonly BlindGroupDefinition[];

export type BlindGroupKey = (typeof BLIND_GROUPS)[number]["key"];

const GROUP_BY_KEY = new Map<string, BlindGroupDefinition>(
  BLIND_GROUPS.map((group) => [group.key, group]),
);
const GROUP_ORDER = new Map<string, number>(
  BLIND_GROUPS.map((group, index) => [group.key, index]),
);

export function blindGroupLabel(key: string | null | undefined): string | null {
  if (!key) return null;
  return GROUP_BY_KEY.get(key)?.label ?? null;
}

export function blindGroupOrder(key: string | null | undefined): number | undefined {
  if (!key) return undefined;
  return GROUP_ORDER.get(key);
}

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

export type BlindCatalogueEntry = {
  /** Position in the supplied whole-list order. */
  order: number;
  groupKey: BlindGroupKey;
  /** Verbatim canonical product code/label. */
  label: string;
  /** Roman Day rows reuse the curtain sample-book page exactly. */
  page: string | null;
};

const MAPLE_25 = [
  "YH25-厂501",
  "YH25-厂502",
  "YH25-厂503",
  "YH25-厂511",
  "YH25-厂506",
  "YH25-厂507",
  "YH25-厂508",
  "YH25-厂509",
  "YH25-厂6801",
  "YH25-厂6802",
  "YH25-厂6818",
  "YH25-厂6812",
  "YH25-厂6816",
  "YH25-厂6817",
  "YH25-厂6819",
  "YH25-厂6809",
  "YH25-S501",
  "YH25-S502",
  "YH25-S503",
  "YH25-S506",
  "YH25-S511",
  "YH25-S509",
  "YH25-S505",
  "YH25-S508",
  "LB501",
  "LB502",
  "LB503",
  "LB505",
  "LB508",
  "LB518",
  "LB522",
  "LB525",
  "LB601",
  "LB602",
  "LB603",
  "LB605",
  "LB608",
  "LB622",
  "LB625",
  "LB626",
  "LB906",
  "LB902",
  "LB903",
  "LB801",
  "LB802",
  "LB805",
  "LB1103",
  "LB1108",
  "YH25厂型-LB2201",
  "YH25厂型-LB2202",
  "YH25厂型-LB2203",
  "YH25厂型-LB2204",
  "YH25厂型-LB2205",
  "YH25厂型-LB2206",
  "YH25厂型-LB101",
  "YH25厂型-LB102",
  "YH25厂型-LB104",
  "YH25厂型-LB105",
  "YH25厂型-LB107",
  "YH25厂型-LB108",
  "YH25厂型-LB21622",
  "YH25厂型-LB21522",
  "YH25厂型-LB518",
  "YH25厂型-LB21201",
  "YH25厂型-LB21206",
  "YH25厂型-LB21203",
  "YH25厂型-LB21218",
  "YH25厂型-LB21207",
  "YH25-S601",
  "YH25-S602",
  "YH25-S603",
  "YH25-S606",
  "YH25-S612",
  "YH25-S615",
  "YH25-S607",
  "YH25-S605",
  "YH25-S901",
  "YH25-S902",
  "YH25-S903",
  "YH25-S906",
  "YH25-S912",
  "YH25-S915",
  "YH25-S907",
  "YH25-S905",
  "YH25-S9301",
  "YH25-S9302",
  "YH25-S9303",
  "YH25-S9305",
  "YH25-S9306",
  "YH25-S9307",
  "YH25-S93012",
  "YH25-S93013",
];

const MAPLE_35 = [
  "YH25-S601",
  "YH25-S602",
  "YH25-S603",
  "YH25-S606",
  "YH25-S612",
  "YH25-S615",
  "YH25-S607",
  "YH25-S605",
  "YH25-S901",
  "YH25-S902",
  "YH25-S903",
  "YH25-S906",
  "YH25-S912",
  "YH25-S915",
  "YH25-S907",
  "YH25-S905",
  "YH25-S9301",
  "YH25-S9302",
  "YH25-S9303",
  "YH25-S9305",
  "YH25-S9306",
  "YH25-S9307",
  "YH25-S93012",
  "YH25-S93013",
  "YH35-厂501",
  "YH35-厂506",
  "YH35-厂6801",
  "YH35-厂6818",
  "YH35-S501",
  "YH35-S506",
  "YH35-厂502",
  "YH35-厂505",
  "YH35-厂6802",
  "YH35-厂6817",
  "YH35-S502",
  "YH35-S511",
  "YH35-S503",
  "YH35-厂511",
  "YH35-厂6812",
  "YH35-厂6819",
  "YH35-厂503",
  "YH35-厂509",
];

const MAPLE_50 = [
  "YH61001",
  "YH61002",
  "YH61003",
  "YH61005",
  "YH61010",
  "YH61011",
  "YH61006",
  "YH61008",
  "YH61009",
  "YH50-25061P",
  "YH50-25070P",
  "YH50-25074P",
  "YH50-25066P",
  "YH50-25067P",
  "YH50-25069P",
];

const CEDAR = [
  "302-2",
  "087",
  "307-2",
  "391",
  "3003",
  "3006",
  "竹502",
  "203",
  "204",
  "205",
  "207",
  "208",
  "6001",
  "6006",
  "6008",
  "6013",
  "6018",
  "A021",
  "001",
  "002",
  "A-022",
  "004",
  "906",
  "903",
  "904",
  "902",
  "905",
  "601",
  "302-1",
  "67",
  "307",
  "316",
  "D-2",
  "D-8",
  "Q1003",
  "Q1006",
  "Q1008",
  "591",
  "Q1002",
  "Q1005",
  "Q1009",
  "807",
];

const ROLLER = [
  "1077-1",
  "1077-2",
  "1077-3",
  "1077-4",
  "1078-1",
  "1078-2",
  "1078-3",
  "1079-1",
  "1079-2",
  "1079-3",
  "1079-4",
  "1079-5",
  "1079-6",
  "1079-8",
  "1079-9",
  "1079-11",
  "1079-12",
  "1079-13",
  "1080-1",
  "1080-2",
  "1080-3",
  "1080-4",
  "1080-5",
  "1080-6",
  "1080-7",
  "1080-8",
  "1080-9",
  "1080-10",
  "1080-11",
  "1080-12",
  "1080-13",
  "1080-14",
  "1081-1",
  "1081-2",
  "1081-3",
  "1084-1",
  "1084-2",
  "1084-3",
  "1084-4",
  "1085-1",
  "1085-4",
  "1086-1",
  "1086-2",
  "1086-3",
  "1086-4",
  "1086-5",
  "1086-6",
  "2232-1",
  "2232-2",
  "2232-3",
];

const COMBI = [
  "XZ74-1",
  "XZ74-2",
  "XZ74-3",
  "XZ74-4",
  "XZ86-1",
  "XZ86-2",
  "XZ86-3",
  "XZ86-4",
  "XZ86-5",
  "XZ87-1",
  "XZ87-2",
  "XZ87-3",
  "XZ87-4",
  "XZ87-5",
  "XZ78-1",
  "XZ78-2",
  "XZ78-3",
  "XZ78-4",
  "XZ78-6",
  "XZ85-1",
  "XZ85-2",
  "XZ85-3",
  "XZ85-4",
  "XZ85-5",
  "XZ76-1",
  "XZ76-2",
  "XZ76-3",
  "XZ76-4",
  "XZ76-5",
  "XZ76-6",
  "XZ67-1",
  "XZ67-2",
  "XZ67-3",
  "XZ67-4",
  "XZ67-5",
  "XZ67-6",
  "XZ69-1",
  "XZ69-2",
  "XZ69-3",
  "XZ69-4",
  "XZ69-5",
  "XZ69-6",
  "XZ72-1",
  "XZ72-2",
  "XZ72-3",
  "XZ72-4",
  "XZ72-5",
  "XZ72-6",
  "XZ72-7",
  "XZ72-9",
  "XZ83-1",
  "XZ83-3",
  "XZ83-4",
  "XZ83-5",
  "XZ83-6",
  "XZ83-8",
  "XZ32A-1",
  "XZ32A-2",
  "XZ32A-3",
  "XZ32A-4",
  "XZ32A-5",
  "XZ32A-6",
  "XZ32A-7",
  "XZ32A-8",
  "XZ32A-9",
  "XZ32A-10",
  "XZ32A-13",
];

function curtainRows(series: string): { label: string; page: string | null }[] {
  const rows = CURTAIN_CATALOGUE.filter((entry) => entry.series === series).map(
    (entry) => ({ label: entry.label, page: entry.page }),
  );
  if (rows.length === 0) {
    throw new Error(`Curtain manifest series "${series}" is missing`);
  }
  return rows;
}

function buildBlindManifest(): BlindCatalogueEntry[] {
  const out: BlindCatalogueEntry[] = [];
  const push = (
    groupKey: BlindGroupKey,
    rows: readonly (string | { label: string; page: string | null })[],
  ) => {
    for (const row of rows) {
      const label = typeof row === "string" ? row : row.label;
      const page = typeof row === "string" ? null : row.page;
      out.push({ order: out.length, groupKey, label, page });
    }
  };

  push("venetian-maple-vb-polymer-2-5cm", MAPLE_25);
  push("venetian-maple-vb-polymer-3-5cm", MAPLE_35);
  push("venetian-maple-vb-polymer-5-0cm", MAPLE_50);
  push("venetian-cedar-vb-wood", CEDAR);
  push("roller", ROLLER);
  push("combi", COMBI);
  push("roman-day-essential", curtainRows("Essential (Day)"));
  push("roman-day-signature", curtainRows("Signature (day)"));
  push("roman-day-zen", curtainRows("Zen (day)"));
  push("roman-night-performance", curtainRows("Performance"));
  push("roman-night-signature", curtainRows("Signature"));
  push("roman-night-ultimate", curtainRows("Ultimate"));
  return out;
}

export const BLIND_CATALOGUE: readonly BlindCatalogueEntry[] = buildBlindManifest();

const entryKey = (groupKey: string, label: string) => JSON.stringify([groupKey, label]);

const ORDER_INDEX = new Map<string, number>(
  BLIND_CATALOGUE.map((entry) => [entryKey(entry.groupKey, entry.label), entry.order]),
);
if (ORDER_INDEX.size !== BLIND_CATALOGUE.length) {
  throw new Error("Blind catalogue manifest contains a duplicate group+label row");
}

const ORDINAL_INDEX = new Map<string, number>();
{
  const counters = new Map<string, number>();
  for (const entry of BLIND_CATALOGUE) {
    const next = (counters.get(entry.groupKey) ?? 0) + 1;
    counters.set(entry.groupKey, next);
    ORDINAL_INDEX.set(entryKey(entry.groupKey, entry.label), next);
  }
}

export function blindCatalogueOrder(groupKey: string | null, label: string): number | undefined {
  if (!groupKey) return undefined;
  return ORDER_INDEX.get(entryKey(groupKey, label));
}

/** 1-based display ordinal within its catalogue group, if listed. */
export function blindCatalogueOrdinal(groupKey: string | null, label: string): number | undefined {
  if (!groupKey) return undefined;
  return ORDINAL_INDEX.get(entryKey(groupKey, label));
}

// Explicit, bounded Cedar Special aliases. Both the production row id AND the
// complete legacy label must match before one of these rows is reused. There
// is deliberately no alias for 391: exact Venetian Cedar-Wood 391 wins, and
// “391高端UV烤漆椴木” remains an unlisted Special row.
export const CEDAR_SPECIAL_ALIASES: Readonly<Record<string, { rowId: string; legacyLabel: string }>> = {
  "302-2": {
    rowId: "06e55272-5016-478e-9711-937e35a5b5c3",
    legacyLabel: "302-2木纹实木百叶窗",
  },
  "087": {
    rowId: "b75ebef8-0fdb-4614-9123-b1eb69d5acef",
    legacyLabel: "087木纹实木百叶窗",
  },
  "307-2": {
    rowId: "732c684a-b024-4c4f-b103-9552fb5e6fa1",
    legacyLabel: "307-2木纹实木百叶窗",
  },
  "302-1": {
    rowId: "f0f8fc6d-14ff-4c55-b89f-0a036c219af3",
    legacyLabel: "302-1木纹实木百叶窗",
  },
  "307": {
    rowId: "221314ce-f64f-498d-afea-7068427e3540",
    legacyLabel: "307木纹实木百叶窗",
  },
  "316": {
    rowId: "4585146d-8d73-4b5b-9785-143bd202b735",
    legacyLabel: "316木纹实木百叶窗",
  },
  "591": {
    rowId: "cb30e3f3-a6d9-4f45-812c-0e2512dbf09f",
    legacyLabel: "591高端UV烤漆椴木",
  },
  "807": {
    rowId: "4e770e0d-48c5-40ae-81a1-f1fdee789d13",
    legacyLabel: "807高端UV烤漆椴木",
  },
};

const CANONICAL_BY_ALIAS = new Map<string, string>(
  Object.entries(CEDAR_SPECIAL_ALIASES).map(([canonical, alias]) => [
    `${alias.rowId}\0${alias.legacyLabel}`,
    canonical,
  ]),
);

/**
 * Canonical customer/vendor-facing code for a grouped row. Database labels are
 * never rewritten; only these aliased historical rows display differently.
 */
export function blindCanonicalDisplayLabel({
  id,
  label,
}: {
  id?: string | null;
  label: string;
}): string {
  if (!id) return label;
  return CANONICAL_BY_ALIAS.get(`${id}\0${label}`) ?? label;
}

const DUPLICATE_LABELS = new Set<string>();
{
  const seen = new Set<string>();
  for (const entry of BLIND_CATALOGUE) {
    if (seen.has(entry.label)) DUPLICATE_LABELS.add(entry.label);
    seen.add(entry.label);
  }
}

/** Consultation-picker display: canonical supplier code plus sample-book page. */
export function blindOptionDisplayLabel({
  id,
  label,
  page,
}: {
  id?: string | null;
  label: string;
  page: string | null;
}): string {
  return `${blindCanonicalDisplayLabel({ id, label })}${page ? ` ${page}` : ""}`;
}

export function blindProcurementDisambiguator(
  groupKey: string | null,
  label: string,
): string | null {
  if (!groupKey || !DUPLICATE_LABELS.has(label)) return null;
  return GROUP_BY_KEY.get(groupKey)?.disambiguator ?? blindGroupLabel(groupKey);
}

export function blindProcurementLabel({
  id,
  groupKey,
  label,
}: {
  id?: string | null;
  groupKey: string | null;
  label: string;
}): string {
  const display = blindCanonicalDisplayLabel({ id, label });
  const disambiguator = blindProcurementDisambiguator(groupKey, display);
  return disambiguator ? `${display} (${disambiguator})` : display;
}

export type BlindCatalogueSortable = {
  groupKey: string | null;
  seriesName: string | null;
  seriesIndex: number | null;
  label: string;
};

// Manifest sequence first, in group order. Ungrouped/pre-refresh rows append
// in the deterministic physical-series order they already had; they are the
// migration-first compatibility path, not a re-sort of the new catalogue.
export function compareBlindCatalogueRows(
  a: BlindCatalogueSortable,
  b: BlindCatalogueSortable,
): number {
  const ia = blindCatalogueOrder(a.groupKey, a.label);
  const ib = blindCatalogueOrder(b.groupKey, b.label);
  if (ia !== undefined && ib !== undefined) return ia - ib;
  if (ia !== undefined) return -1;
  if (ib !== undefined) return 1;
  const ga = blindGroupOrder(a.groupKey) ?? Number.MAX_SAFE_INTEGER;
  const gb = blindGroupOrder(b.groupKey) ?? Number.MAX_SAFE_INTEGER;
  if (ga !== gb) return ga - gb;
  const seriesCmp = (a.seriesName ?? "").localeCompare(b.seriesName ?? "");
  if (seriesCmp !== 0) return seriesCmp;
  const idxCmp =
    (a.seriesIndex ?? Number.MAX_SAFE_INTEGER) -
    (b.seriesIndex ?? Number.MAX_SAFE_INTEGER);
  if (idxCmp !== 0) return idxCmp;
  return a.label.localeCompare(b.label);
}
