// Authoritative curtain catalogue — the 2026-12 supplier refresh.
//
// Rows are verbatim: labels keep the supplier's original text (internal
// spacing, variant characters and all) and array order is the supplied
// DISPLAY order, not lexical/code ordering (e.g. Ultimate lists 104-11 and
// 104-12 before 104-8; Signature interleaves 1288/154/163 ranges).
//
// Single source of truth for:
//  - the operator reconciliation command (scripts/refresh-curtain-catalogue.ts)
//  - display ordering in the admin catalogue and the consultation pickers
//
// Deliberately NOT a migration or app-startup seed: the database is only
// reconciled to this list by the explicit operator command.
//
// Series names below are the EXISTING curtain_series.name values (Day series
// carry their "(Day)" suffix in the DB); prices and ids are untouched.

export type CurtainCategoryName = "Day" | "Night";

export type CatalogueEntry = {
  /** Position in the supplied list — the display order. */
  order: number;
  category: CurtainCategoryName;
  /** curtain_series.name, verbatim DB value (e.g. "Essential (Day)"). */
  series: string;
  /** Verbatim product label/code. */
  label: string;
  /** Sample-book page ("P25"). Supplied for Day products only; a Night row
      keeps whatever page it already holds. */
  page: string | null;
};

// Series per category in display order.
export const CURTAIN_SERIES: Record<CurtainCategoryName, readonly string[]> = {
  Night: ["Essential", "Performance", "Signature", "Ultimate"],
  Day: ["Essential (Day)", "Signature (day)", "Zen (day)"],
};

const NIGHT_ESSENTIAL = [
  "常青籐-1 轻经茉莉",
  "常青籐-2 杏仁奶盖",
  "常青藤-3栀子生椰",
  "常青藤-4 丝绒奶茶",
  "常青藤-5 榛果拿铁",
  "常青藤-6 芝士摩卡",
  "常青藤-7焦糖咖啡",
  "常青藤-8初夏麦田",
  "常青藤-9 抹茶贤春",
  "常青藤-10 复古墨绿",
  "常青藤-11 粉黛花墻",
  "帛青藤-12夏日冰蓝",
  "常青藤-13 冰丝雾蓝",
  "常青藤-14海岛灰蓝",
  "常青藤-15马耳他蓝",
  "常青藤-16 晨间云雾",
  "常青藤-17 月落银灰",
  "常青藤-18幻影岩灰",
];

const NIGHT_PERFORMANCE = [
  "世无双-1木棉白",
  "世无双-2枫叶米",
  "世龙双-3原木咖",
  "世无双-4栗棕色",
  "世无双-5麒麟褐",
  "世无双-6利群烟灰",
  "世无双-7提拉米灰",
  "世无双-8学院派灰",
  "世无双-9简影雅灰",
  "世无双-10冬日岩灰",
  "世无双-11茜茜公主",
  "世无双-12暖茶卡其",
  "世无双-13惠冰蓝",
  "世无双-14天空蓝",
  "世无双-15青青薄荷",
  "世无双-16复古绿",
];

const NIGHT_SIGNATURE = [
  "1288-3",
  "1288-5",
  "1288-6",
  "1288-7",
  "1288-8",
  "1288-9",
  "154-1",
  "154-2",
  "154-3",
  "154-4",
  "154-5",
  "154-6",
  "163-1",
  "163-2",
  "163-3",
  "163-4",
  "163-5",
  "1288-10",
  "1288-11",
  "1288-12",
  "1288-13",
  "1288-14",
  "1288-15",
  "154-7",
  "154-8",
  "154-9",
  "154-11",
  "154-12",
  "154-13",
  "163-6",
  "163-7",
  "163-8",
  "163-9",
];

const NIGHT_ULTIMATE = [
  "104-1",
  "104-2",
  "104-3",
  "104-4",
  "104-5",
  "104-6",
  "104-7",
  "104-11",
  "104-12",
  "104-8",
  "104-9",
  "104-10",
  "104-13",
  "104-14",
  "104-15",
  "173-1浅米麻",
  "173-2 灰棕",
  "173-3土棕咖",
  "173-4 浅麦",
  "173-5赭沙",
  "173-6奶米",
  "173-7 云絮灰",
  "173-8 烟灰",
  "173-9 陨灰",
  "173-10 岩石灰",
  "173-11 墨苔",
  "173-12 栗茶",
];

// Day rows carry their sample-book page as a trailing "Pnn" token. The code
// before it is the product label, preserved verbatim.
const DAY_ESSENTIAL = [
  "155333-02 P34",
  "19105-26 P29",
  "155301-02 P30",
  "155301-03 P31",
  "153505-01 P32",
  "19104-02 P13",
  "19107-02 P14",
  "19106-02 P18",
  "19105-21 P27",
  "19105-25 P28",
  "19205-02 P8",
  "19501-02 P9",
  "19502-02 P10",
  "19101-02 P11",
  "19102-02 P12",
  "19522-02 P3",
  "19523-02 P4",
  "19524-02 P5",
  "19109-02 P6",
  "19204-02 P7",
  "153505-02 P33",
  "19107-03 P15",
  "19507-02 P16",
  "19110-03 P20",
  "19105-02 P25",
  "19521-02 P2",
];

const DAY_SIGNATURE = [
  "201203-02 P9",
  "201202-02 P7",
  "201207-02 P14",
  "25201-02 P18",
  "25307-02 P48",
  "25308-02 P37",
  "25205-02 P32",
  "25203-02 P23",
  "25305-02 P42",
  "25302-02 P33",
  "201202-03 P8",
  "25201-03 P19",
  "25308-03 P38",
  "201207-03 P15",
  "25302-03 P34",
  "25307-03 P49",
  "201203-05 P12",
  "201203-03 P10",
  "201203-07 P13",
  "25201-05 P21",
  "25201-06 P22",
  "201207-05 P17",
  "201203-04 P11",
  "25308-06 P41",
  "25308-05 P40",
  "25204-03 P29",
  "25204-02 P28",
];

const DAY_ZEN = [
  "285233-02 P28",
  "285233-03 P29",
  "205204-01 P12",
  "205204-02 P13",
  "205289-01 P14",
  "205202-01 P16",
  "201108-02 P10",
  "285230-01 P26",
  "285233-01 P25",
  "285250-01 P30",
  "285251-01 P31",
  "285252-01 P32",
  "285270-01 P35",
  "285277-01 P36",
  "205260-01 P23",
  "205507-01 P19",
  "205200-10 P15",
  "201207-01 P11",
  "285288-01 P37",
  "285266-01 P34",
  "201102-02 P3",
  "205290-02 P21",
  "205290-01 P20",
  "205260-03 P24",
  "285255-01 P33",
  "201106-02 P8",
  "201101-03 P2",
  "201104-02 P5",
  "201105-02 P6",
  "205290-04 P22",
];

function splitDayRaw(raw: string): { label: string; page: string } {
  const m = /^(.*\S)\s+(P\d+)$/.exec(raw);
  if (!m) throw new Error(`Day catalogue row is missing its trailing page: "${raw}"`);
  return { label: m[1], page: m[2] };
}

function buildManifest(): CatalogueEntry[] {
  const out: CatalogueEntry[] = [];
  const push = (
    category: CurtainCategoryName,
    series: string,
    raws: string[],
    day: boolean,
  ) => {
    for (const raw of raws) {
      const { label, page } = day ? splitDayRaw(raw) : { label: raw, page: null };
      out.push({ order: out.length, category, series, label, page });
    }
  };
  push("Night", "Essential", NIGHT_ESSENTIAL, false);
  push("Night", "Performance", NIGHT_PERFORMANCE, false);
  push("Night", "Signature", NIGHT_SIGNATURE, false);
  push("Night", "Ultimate", NIGHT_ULTIMATE, false);
  push("Day", "Essential (Day)", DAY_ESSENTIAL, true);
  push("Day", "Signature (day)", DAY_SIGNATURE, true);
  push("Day", "Zen (day)", DAY_ZEN, true);
  return out;
}

export const CURTAIN_CATALOGUE: readonly CatalogueEntry[] = buildManifest();

// JSON-encoded tuples as composite keys: series names and labels contain
// spaces (e.g. "Essential (Day)"), so a plain delimiter join could collide
// distinct rows — stringified arrays can't.
const entryKey = (
  category: CurtainCategoryName,
  series: string,
  label: string,
): string => JSON.stringify([category, series, label]);

const ORDER_INDEX = new Map<string, number>(
  CURTAIN_CATALOGUE.map((e) => [entryKey(e.category, e.series, e.label), e.order]),
);
if (ORDER_INDEX.size !== CURTAIN_CATALOGUE.length) {
  throw new Error("Curtain catalogue manifest contains a duplicate row");
}

/** Manifest position for an exact category+series+label key, if listed. */
export function catalogueOrder(
  category: CurtainCategoryName | null,
  seriesName: string | null,
  label: string,
): number | undefined {
  if (!category || !seriesName) return undefined;
  return ORDER_INDEX.get(entryKey(category, seriesName, label));
}

// Per-series 1..N ordinal following the supplied row order. The DB keeps its
// own stable series_index (never renumbered — it is row identity); the ordinal
// is purely what the pickers and admin catalogue DISPLAY, so the visible
// numbering tracks the supplied sequence.
const ORDINAL_INDEX = new Map<string, number>();
{
  const counters = new Map<string, number>();
  for (const e of CURTAIN_CATALOGUE) {
    const skey = JSON.stringify([e.category, e.series]);
    const next = (counters.get(skey) ?? 0) + 1;
    counters.set(skey, next);
    ORDINAL_INDEX.set(entryKey(e.category, e.series, e.label), next);
  }
}

/** 1-based display ordinal within its series, if the row is in the manifest. */
export function catalogueOrdinal(
  category: CurtainCategoryName | null,
  seriesName: string | null,
  label: string,
): number | undefined {
  if (!category || !seriesName) return undefined;
  return ORDINAL_INDEX.get(entryKey(category, seriesName, label));
}

export type CatalogueSortable = {
  category: CurtainCategoryName | null;
  seriesName: string | null;
  seriesIndex: number | null;
  label: string;
};

// Comparator implementing "supplied sequence first, unknown products append in
// the deterministic existing order". Manifest rows sort by their supplied
// position; anything not in the manifest falls back to the historical
// (series name, series_index, label) ordering and lands after listed rows.
export function compareCatalogueRows(
  a: CatalogueSortable,
  b: CatalogueSortable,
): number {
  const ia = catalogueOrder(a.category, a.seriesName, a.label);
  const ib = catalogueOrder(b.category, b.seriesName, b.label);
  if (ia !== undefined && ib !== undefined) return ia - ib;
  if (ia !== undefined) return -1;
  if (ib !== undefined) return 1;
  const seriesCmp = (a.seriesName ?? "").localeCompare(b.seriesName ?? "");
  if (seriesCmp !== 0) return seriesCmp;
  const idxCmp =
    (a.seriesIndex ?? Number.MAX_SAFE_INTEGER) -
    (b.seriesIndex ?? Number.MAX_SAFE_INTEGER);
  if (idxCmp !== 0) return idxCmp;
  return a.label.localeCompare(b.label);
}

// Consultation-form display name for a series: Day series keep their
// "(Day)" suffix in the DB but render as plain Essential/Signature/Zen —
// the Day/Night half of the form already says which it is.
export function friendlySeriesName(name: string): string {
  return name.replace(/\s*\(day\)\s*$/i, "");
}
