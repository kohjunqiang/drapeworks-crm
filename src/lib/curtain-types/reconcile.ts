// Pure reconciliation planner for the curtain-catalogue refresh.
//
// Given the authoritative manifest, the existing curtain_series rows and the
// existing curtain_types rows, produce a plan of inserts / updates / archives.
// No I/O — the operator script (scripts/refresh-curtain-catalogue.ts) loads
// the state, runs this, prints the plan, and applies it in one transaction.
//
// Matching rules (user-confirmed):
//  - Exact category + series + label matches retain the row's id and photo.
//  - Ultimate "104-n" entries map onto rows carrying the SAME code with old
//    Chinese descriptions (bare-code labels are written on update). The code
//    token is extracted, never prefix-matched, so "104-1" cannot eat "104-10".
//  - Day entries match on their exact code label; the supplied page is
//    written when it differs (285233-01 P27 -> P25).
//  - NO fuzzy matching anywhere else: "163-1W" is a different product from
//    "163-1", "1188-3" is different from "1288-3", and Chinese text is never
//    normalised.
//  - Active Day/Night curtain rows not matched by the manifest are ARCHIVED
//    (soft — no hard deletes). Blind-line rows are never touched.
//  - A matched row that is currently Archived is reactivated.

import {
  CURTAIN_CATALOGUE,
  CURTAIN_SERIES,
  type CatalogueEntry,
  type CurtainCategoryName,
} from "./manifest";
import { nextSeriesIndex } from "./series";

export type ExistingSeriesRow = {
  id: string;
  name: string;
  productLine: string;
  isActive: boolean;
};

export type ExistingCurtainRow = {
  id: string;
  label: string;
  category: CurtainCategoryName | null;
  status: "Active" | "Archived";
  seriesId: string | null;
  seriesIndex: number | null;
  page: string | null;
  /** Product line resolved via the row's series; null when it has none. */
  productLine: string | null;
};

export type PlannedUpdate = {
  id: string;
  label?: string;
  page?: string;
  reactivate: boolean;
  reasons: string[];
};

export type PlannedInsert = {
  category: CurtainCategoryName;
  seriesId: string;
  seriesName: string;
  label: string;
  page: string | null;
  seriesIndex: number;
};

export type PlannedArchive = {
  id: string;
  label: string;
  seriesName: string | null;
};

export type ReconcilePlan = {
  /** Blocking problems. Apply must refuse to run while this is non-empty. */
  conflicts: string[];
  /** Matched rows needing no write. */
  unchanged: number;
  updates: PlannedUpdate[];
  inserts: PlannedInsert[];
  archives: PlannedArchive[];
};

// JSON-encoded tuples as composite keys: labels and series ids can contain
// spaces, so a plain delimiter join could collide distinct rows.
const rowKey = (category: string | null, seriesId: string | null, label: string) =>
  JSON.stringify([category, seriesId, label]);

// Leading "<digits>-<digits>" code token, e.g. "104-1" from "104-1 旧描述" or
// "104-1旧描述". The code must terminate at a word boundary — a digit or a
// latin letter ends the match, so "104-1W" (a different product, like the
// Signature 163-*W lines) never maps onto "104-1", while a Chinese
// description suffix still does. Used ONLY for the user-approved Ultimate
// 104-* code mapping.
function codeToken(label: string): string | null {
  return /^\s*(\d+-\d+)(?![\dA-Za-z])/.exec(label)?.[1] ?? null;
}

const ULTIMATE_CODE_RE = /^104-\d+$/;

// The code fallback is scoped exactly: Night / Ultimate / bare "104-n" rows.
function isUltimateCodeEntry(entry: CatalogueEntry): boolean {
  return (
    entry.category === "Night" &&
    entry.series === "Ultimate" &&
    ULTIMATE_CODE_RE.test(entry.label)
  );
}

export function planCatalogueReconcile(
  series: ExistingSeriesRow[],
  rows: ExistingCurtainRow[],
  manifest: readonly CatalogueEntry[] = CURTAIN_CATALOGUE,
): ReconcilePlan {
  const plan: ReconcilePlan = {
    conflicts: [],
    unchanged: 0,
    updates: [],
    inserts: [],
    archives: [],
  };

  // ── Guarded series resolution: every manifest series must exist exactly
  // once on the curtain product line, and be active. ──────────────────────
  const seriesByName = new Map<string, ExistingSeriesRow>();
  // Series that exist but failed resolution: their rows are PROTECTED from
  // the archive sweep — an unplannable series must not silently archive
  // every product it holds.
  const protectedSeriesIds = new Set<string>();
  const seen = new Set<string>();
  for (const category of Object.keys(CURTAIN_SERIES) as CurtainCategoryName[]) {
    for (const name of CURTAIN_SERIES[category]) {
      if (seen.has(name)) continue;
      seen.add(name);
      const candidates = series.filter(
        (s) => s.name === name && s.productLine === "curtain",
      );
      if (candidates.length === 0) {
        plan.conflicts.push(
          `Curtain series "${name}" (${category}) does not exist on the curtain product line — create it first`,
        );
        continue;
      }
      if (candidates.length > 1) {
        plan.conflicts.push(
          `Curtain series "${name}" (${category}) resolves to ${candidates.length} rows — refusing to guess`,
        );
        for (const c of candidates) protectedSeriesIds.add(c.id);
        continue;
      }
      const found = candidates[0];
      if (!found.isActive) {
        plan.conflicts.push(
          `Curtain series "${name}" (${category}) is archived — reactivate it first`,
        );
        protectedSeriesIds.add(found.id);
        continue;
      }
      seriesByName.set(name, found);
    }
  }

  // ── Index existing rows by exact category+series+label. ────────────────
  const scoped = rows.filter(
    (r) =>
      r.productLine !== "blind" &&
      (r.category === "Day" || r.category === "Night"),
  );
  const byKey = new Map<string, ExistingCurtainRow[]>();
  for (const row of scoped) {
    const key = rowKey(row.category, row.seriesId, row.label);
    const list = byKey.get(key) ?? [];
    list.push(row);
    byKey.set(key, list);
  }

  const usedIds = new Set<string>();
  // Running per-series index occupancy: existing values (archived rows hold
  // their slot too — the partial unique index covers them) plus planned ones.
  const takenIndexes = new Map<string, Set<number>>();
  for (const row of rows) {
    if (row.seriesId && row.seriesIndex != null) {
      const set = takenIndexes.get(row.seriesId) ?? new Set<number>();
      set.add(row.seriesIndex);
      takenIndexes.set(row.seriesId, set);
    }
  }
  const allocateIndex = (seriesId: string): number => {
    const set = takenIndexes.get(seriesId) ?? new Set<number>();
    const next = nextSeriesIndex([...set]);
    set.add(next);
    takenIndexes.set(seriesId, set);
    return next;
  };

  const seriesNameOf = (seriesId: string | null) =>
    series.find((s) => s.id === seriesId)?.name ?? null;

  for (const entry of manifest) {
    const seriesRow = seriesByName.get(entry.series);
    if (!seriesRow) continue; // conflict already recorded above

    const key = rowKey(entry.category, seriesRow.id, entry.label);
    let candidates = (byKey.get(key) ?? []).filter((r) => !usedIds.has(r.id));
    let codeMapped = false;

    if (candidates.length === 0 && isUltimateCodeEntry(entry)) {
      // Ultimate 104-*: explicit code-based mapping onto rows whose labels
      // carry the same code plus old Chinese descriptions.
      const wanted = codeToken(entry.label)!;
      candidates = scoped.filter(
        (r) =>
          !usedIds.has(r.id) &&
          r.seriesId === seriesRow.id &&
          r.category === entry.category &&
          codeToken(r.label) === wanted,
      );
      codeMapped = candidates.length > 0;
    }

    if (candidates.length > 1) {
      // Never guess between duplicates — flag for a human and leave every
      // candidate untouched (usedIds prevents the archive sweep below).
      for (const c of candidates) usedIds.add(c.id);
      plan.conflicts.push(
        `"${entry.label}" (${entry.category} / ${entry.series}) matches ${candidates.length} existing rows — deduplicate manually before applying`,
      );
      continue;
    }

    if (candidates.length === 0) {
      plan.inserts.push({
        category: entry.category,
        seriesId: seriesRow.id,
        seriesName: seriesRow.name,
        label: entry.label,
        page: entry.page,
        seriesIndex: allocateIndex(seriesRow.id),
      });
      continue;
    }

    const row = candidates[0];
    usedIds.add(row.id);

    const update: PlannedUpdate = { id: row.id, reactivate: false, reasons: [] };
    if (row.label !== entry.label) {
      update.label = entry.label;
      update.reasons.push(
        codeMapped
          ? `label "${row.label}" -> "${entry.label}" (104-* code mapping)`
          : `label "${row.label}" -> "${entry.label}"`,
      );
    }
    // A supplied page is authoritative; an unsupplied (Night) page keeps the
    // row's existing metadata.
    if (entry.page !== null && row.page !== entry.page) {
      update.page = entry.page;
      update.reasons.push(`page "${row.page ?? ""}" -> "${entry.page}"`);
    }
    if (row.status === "Archived") {
      update.reactivate = true;
      update.reasons.push("reactivate");
    }

    if (update.label !== undefined || update.page !== undefined || update.reactivate) {
      plan.updates.push(update);
    } else {
      plan.unchanged += 1;
    }
  }

  // ── Archive every unlisted Active Day/Night curtain row. Blinds and rows
  // already archived are untouched; conflicted rows were marked used above
  // and are also skipped. ─────────────────────────────────────────────────
  for (const row of scoped) {
    if (usedIds.has(row.id) || row.status !== "Active") continue;
    if (row.seriesId && protectedSeriesIds.has(row.seriesId)) continue;
    plan.archives.push({
      id: row.id,
      label: row.label,
      seriesName: seriesNameOf(row.seriesId),
    });
  }

  return plan;
}
