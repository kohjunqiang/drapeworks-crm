// Pure reconciliation planner for the blind-catalogue refresh.
// No I/O: scripts/refresh-blind-catalogue.ts loads state, prints this plan,
// and applies it inside one locked transaction.

import {
  BLIND_CATALOGUE,
  BLIND_GROUPS,
  blindCanonicalDisplayLabel,
  blindCatalogueOrder,
  blindGroupLabel,
  CEDAR_SPECIAL_ALIASES,
  type BlindCatalogueEntry,
  type BlindGroupKey,
} from "./blind-manifest";
import { nextSeriesIndex } from "./series";

export type Maple35PricingChoice = "standard" | "large";

export const BLIND_SERIES_NAMES = {
  combi: "Korean Combi Blind",
  roller: "Roller Blind",
  roman: "Roman Blind",
  cedarWood: "Venetian Cedar-Wood",
  cedarSpecial: "Venetian Cedar-Special",
  mapleStandard: "Venetian Maple-VB Polymer",
  mapleLarge: "Venetian Maple-VB Polymer Large",
  newVenetian: "New Venetian Polymer",
} as const;

export type ExistingBlindSeriesRow = {
  id: string;
  name: string;
  productLine: string;
  isActive: boolean;
};

export type ExistingBlindTypeRow = {
  id: string;
  label: string;
  status: "Active" | "Archived";
  seriesId: string | null;
  seriesIndex: number | null;
  page: string | null;
  catalogueGroupKey: string | null;
  /** Product line resolved via the row's pricing series. */
  productLine: string | null;
};

export type BlindPlannedUpdate = {
  id: string;
  label: string;
  groupKey: BlindGroupKey;
  assignGroup: boolean;
  reactivate: boolean;
  correctPage: boolean;
  page: string | null;
  reasons: string[];
};

export type BlindPlannedInsert = {
  groupKey: BlindGroupKey;
  groupLabel: string;
  label: string;
  page: string | null;
  seriesId: string;
  seriesName: string;
  seriesIndex: number;
};

export type BlindPlannedArchive = {
  id: string;
  label: string;
  seriesName: string | null;
};

export type BlindReconcilePlan = {
  conflicts: string[];
  unchanged: number;
  updates: BlindPlannedUpdate[];
  inserts: BlindPlannedInsert[];
  archives: BlindPlannedArchive[];
};

function isRoman(groupKey: BlindGroupKey): boolean {
  return groupKey.startsWith("roman-");
}

/**
 * Build the insert/update/archive plan. Matching is deliberately narrow:
 * exact labels only inside the intended physical pricing series, plus the
 * explicit Cedar Special row-id+full-label aliases. There is no prefix,
 * numeric-normalisation or cross-series matching — 67 never becomes 067 and
 * 竹502 never becomes 502.
 */
export function planBlindCatalogueReconcile(
  series: ExistingBlindSeriesRow[],
  rows: ExistingBlindTypeRow[],
  options: { maple35Pricing?: Maple35PricingChoice } = {},
  manifest: readonly BlindCatalogueEntry[] = BLIND_CATALOGUE,
): BlindReconcilePlan {
  const plan: BlindReconcilePlan = {
    conflicts: [],
    unchanged: 0,
    updates: [],
    inserts: [],
    archives: [],
  };

  // The user-confirmed production mapping is Polymer Large. Keep the explicit
  // operator confirmation (`--map-35=large`) but make the superseded Standard
  // choice a hard refusal rather than a silently different catalogue.
  if (options.maple35Pricing === "standard") {
    plan.conflicts.push(
      "Maple VB Polymer 3.5cm is confirmed for Venetian Maple-VB Polymer Large; --map-35=standard is rejected",
    );
    return plan;
  }

  const resolveSeries = (name: string): ExistingBlindSeriesRow | undefined => {
    const candidates = series.filter(
      (row) => row.name === name && row.productLine === "blind",
    );
    if (candidates.length === 0) {
      plan.conflicts.push(`Blind pricing series "${name}" does not exist`);
      return undefined;
    }
    if (candidates.length > 1) {
      plan.conflicts.push(
        `Blind pricing series "${name}" resolves to ${candidates.length} rows — refusing to guess`,
      );
      for (const candidate of candidates) protectedSeriesIds.add(candidate.id);
      return undefined;
    }
    return candidates[0];
  };

  const protectedSeriesIds = new Set<string>();
  const seriesByPurpose = new Map<string, ExistingBlindSeriesRow>();
  for (const name of Object.values(BLIND_SERIES_NAMES)) {
    const resolved = resolveSeries(name);
    if (resolved) seriesByPurpose.set(name, resolved);
  }

  const scoped = rows.filter((row) => row.productLine === "blind");
  const seriesNameOf = (seriesId: string | null) =>
    series.find((row) => row.id === seriesId)?.name ?? null;

  // Alias identity is exact and bounded. If the production id exists but its
  // label or pricing series has drifted, never guess: stop for review.
  const cedarSpecial = seriesByPurpose.get(BLIND_SERIES_NAMES.cedarSpecial);
  for (const [canonical, alias] of Object.entries(CEDAR_SPECIAL_ALIASES)) {
    const row = rows.find((candidate) => candidate.id === alias.rowId);
    if (
      row &&
      (row.label !== alias.legacyLabel || row.seriesId !== cedarSpecial?.id)
    ) {
      plan.conflicts.push(
        `Cedar alias for "${canonical}" expected row ${alias.rowId} to be "${alias.legacyLabel}" in ${BLIND_SERIES_NAMES.cedarSpecial}; found "${row.label}" — refusing to guess`,
      );
    }
  }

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

  const usedIds = new Set<string>();
  const missingMaple35Choice = new Set<string>();

  const sourceSeriesIds = (entry: BlindCatalogueEntry): string[] => {
    switch (entry.groupKey) {
      case "combi":
        return [seriesByPurpose.get(BLIND_SERIES_NAMES.combi)?.id ?? ""];
      case "roller":
        return [seriesByPurpose.get(BLIND_SERIES_NAMES.roller)?.id ?? ""];
      case "venetian-cedar-vb-wood":
        return [seriesByPurpose.get(BLIND_SERIES_NAMES.cedarWood)?.id ?? ""];
      case "venetian-maple-vb-polymer-2-5cm": {
        const standard = seriesByPurpose.get(BLIND_SERIES_NAMES.mapleStandard)?.id;
        const special = seriesByPurpose.get(BLIND_SERIES_NAMES.newVenetian)?.id;
        // New Venetian is ONLY a source for the one user-approved exact row.
        return entry.label === "YH25-S502"
          ? [standard, special].filter((id): id is string => !!id)
          : standard
            ? [standard]
            : [];
      }
      case "venetian-maple-vb-polymer-5-0cm":
        return [seriesByPurpose.get(BLIND_SERIES_NAMES.mapleLarge)?.id ?? ""];
      case "venetian-maple-vb-polymer-3-5cm":
        // Shared YH25 labels must become distinct 3.5cm products. Ungrouped
        // standard/large rows belong to other sizes and are never claimed.
        return [];
      default:
        return isRoman(entry.groupKey)
          ? [seriesByPurpose.get(BLIND_SERIES_NAMES.roman)?.id ?? ""]
          : [];
    }
  };

  const insertSeries = (entry: BlindCatalogueEntry): ExistingBlindSeriesRow | undefined => {
    if (entry.groupKey === "combi") return seriesByPurpose.get(BLIND_SERIES_NAMES.combi);
    if (entry.groupKey === "roller") return seriesByPurpose.get(BLIND_SERIES_NAMES.roller);
    if (entry.groupKey === "venetian-cedar-vb-wood") return seriesByPurpose.get(BLIND_SERIES_NAMES.cedarWood);
    if (entry.groupKey === "venetian-maple-vb-polymer-2-5cm") return seriesByPurpose.get(BLIND_SERIES_NAMES.mapleStandard);
    if (entry.groupKey === "venetian-maple-vb-polymer-5-0cm") return seriesByPurpose.get(BLIND_SERIES_NAMES.mapleLarge);
    if (entry.groupKey === "venetian-maple-vb-polymer-3-5cm") {
      return options.maple35Pricing === "large"
        ? seriesByPurpose.get(BLIND_SERIES_NAMES.mapleLarge)
        : options.maple35Pricing === "standard"
          ? seriesByPurpose.get(BLIND_SERIES_NAMES.mapleStandard)
          : undefined;
    }
    return isRoman(entry.groupKey)
      ? seriesByPurpose.get(BLIND_SERIES_NAMES.roman)
      : undefined;
  };

  for (const entry of manifest) {
    // Idempotence first: a row already carrying this exact catalogue identity
    // is its own stable match, regardless of which pricing series it was
    // assigned when first inserted.
    let candidates = scoped.filter(
      (row) =>
        !usedIds.has(row.id) &&
        row.catalogueGroupKey === entry.groupKey &&
        row.label === entry.label,
    );

    if (candidates.length === 0) {
      const sources = new Set(sourceSeriesIds(entry).filter(Boolean));
      const inScope = scoped.filter(
        (row) =>
          row.label === entry.label &&
          row.seriesId !== null &&
          sources.has(row.seriesId),
      );
      const foreign = inScope.filter(
        (row) => row.catalogueGroupKey !== null && row.catalogueGroupKey !== entry.groupKey,
      );
      if (foreign.length > 0) {
        for (const row of foreign) usedIds.add(row.id);
        plan.conflicts.push(
          `"${entry.label}" (${entry.groupKey}) already exists in scope grouped as ${foreign[0].catalogueGroupKey} — refusing to move or duplicate it`,
        );
        continue;
      }
      candidates = inScope.filter(
        (row) =>
          !usedIds.has(row.id) &&
          (row.catalogueGroupKey === null || row.catalogueGroupKey === entry.groupKey),
      );
    }

    if (candidates.length === 0 && entry.groupKey === "venetian-cedar-vb-wood") {
      const alias = CEDAR_SPECIAL_ALIASES[entry.label];
      if (alias) {
        candidates = scoped.filter(
          (row) =>
            !usedIds.has(row.id) &&
            row.id === alias.rowId &&
            row.label === alias.legacyLabel &&
            row.seriesId === cedarSpecial?.id &&
            (row.catalogueGroupKey === null || row.catalogueGroupKey === entry.groupKey),
        );
      }
    }

    if (candidates.length > 1) {
      for (const candidate of candidates) usedIds.add(candidate.id);
      plan.conflicts.push(
        `"${entry.label}" (${entry.groupKey}) matches ${candidates.length} existing blind rows — refusing to guess`,
      );
      continue;
    }

    if (candidates.length === 0) {
      const target = insertSeries(entry);
      if (!target) {
        if (entry.groupKey === "venetian-maple-vb-polymer-3-5cm" && !options.maple35Pricing) {
          if (!missingMaple35Choice.has(entry.groupKey)) {
            missingMaple35Choice.add(entry.groupKey);
            plan.conflicts.push(
              "Maple VB Polymer 3.5cm has new catalogue rows — pass the confirmed --map-35=large explicitly",
            );
          }
        }
        continue;
      }
      plan.inserts.push({
        groupKey: entry.groupKey,
        groupLabel: blindGroupLabel(entry.groupKey) ?? entry.groupKey,
        label: entry.label,
        page: entry.page,
        seriesId: target.id,
        seriesName: target.name,
        seriesIndex: allocateIndex(target.id),
      });
      continue;
    }

    const row = candidates[0];
    usedIds.add(row.id);
    if (row.catalogueGroupKey && row.catalogueGroupKey !== entry.groupKey) {
      plan.conflicts.push(
        `"${entry.label}" (${entry.groupKey}) matches row already grouped as ${row.catalogueGroupKey} — refusing to move it`,
      );
      continue;
    }

    const update: BlindPlannedUpdate = {
      id: row.id,
      label: row.label,
      groupKey: entry.groupKey,
      assignGroup: row.catalogueGroupKey !== entry.groupKey,
      reactivate: row.status === "Archived",
      correctPage: row.page !== entry.page,
      page: entry.page,
      reasons: [],
    };
    if (update.assignGroup) update.reasons.push(`assign group ${entry.groupKey}`);
    if (update.reactivate) update.reasons.push("reactivate");
    if (update.correctPage) {
      update.reasons.push(
        `correct page ${row.page ?? "∅"} → ${entry.page ?? "∅"}`,
      );
    }
    if (update.assignGroup || update.reactivate || update.correctPage) plan.updates.push(update);
    else plan.unchanged += 1;
  }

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

export type BlindCatalogueVerificationRow = {
  id: string;
  label: string;
  page: string | null;
  status: "Active" | "Archived";
  catalogueGroupKey: string | null;
  productLine: string | null;
};

/**
 * Post-apply proof that the ACTIVE blind catalogue is exactly the supplied
 * tuples, in supplied group and product order. A re-plan returning no writes is
 * necessary but not sufficient: it does not by itself prove that a group has
 * no extra active row or that rows are in manifest sequence.
 */
export function blindCatalogueVerificationProblems(
  rows: readonly BlindCatalogueVerificationRow[],
  manifest: readonly BlindCatalogueEntry[] = BLIND_CATALOGUE,
): string[] {
  const problems: string[] = [];
  const activeBlinds = rows.filter(
    (row) => row.productLine === "blind" && row.status === "Active",
  );
  const ungrouped = activeBlinds.filter((row) => row.catalogueGroupKey === null);
  if (ungrouped.length > 0) {
    problems.push(`${ungrouped.length} active blind row(s) still have no catalogue group`);
  }

  const canonicalKeys = new Set<string>(BLIND_GROUPS.map((group) => group.key));
  const unknownGroups = [
    ...new Set(
      activeBlinds
        .map((row) => row.catalogueGroupKey)
        .filter((key): key is string => !!key && !canonicalKeys.has(key)),
    ),
  ];
  for (const key of unknownGroups) {
    problems.push(`active blind row(s) use unknown catalogue group "${key}"`);
  }

  for (const group of BLIND_GROUPS) {
    const expected = manifest
      .filter((entry) => entry.groupKey === group.key)
      .map((entry) => ({ code: entry.label, page: entry.page }));
    const canonicalRows = activeBlinds
      .filter((row) => row.catalogueGroupKey === group.key)
      .map((row) => ({
        ...row,
        code: blindCanonicalDisplayLabel({ id: row.id, label: row.label }),
      }));
    const actualRows = canonicalRows.sort((a, b) => {
      const ai = blindCatalogueOrder(group.key, a.code);
      const bi = blindCatalogueOrder(group.key, b.code);
      if (ai !== undefined && bi !== undefined) return ai - bi;
      if (ai !== undefined) return -1;
      if (bi !== undefined) return 1;
      return a.code.localeCompare(b.code);
    });
    const unknown = actualRows.filter(
      (row) => blindCatalogueOrder(group.key, row.code) === undefined,
    );
    if (unknown.length > 0) {
      problems.push(
        `${group.label} has ${unknown.length} active row(s) not present in the manifest`,
      );
    }
    const actual = actualRows
      .filter((row) => blindCatalogueOrder(group.key, row.code) !== undefined)
      .map((row) => ({ code: row.code, page: row.page }));
    const tupleKey = (tuple: { code: string; page: string | null } | undefined) =>
      tuple ? `${tuple.code}\0${tuple.page ?? ""}` : "<missing>";
    if (
      actual.length !== expected.length ||
      actual.some((tuple, index) => tupleKey(tuple) !== tupleKey(expected[index]))
    ) {
      const firstMismatch = Array.from(
        { length: Math.max(actual.length, expected.length) },
        (_, index) => index,
      ).find((index) => tupleKey(actual[index]) !== tupleKey(expected[index])) ?? -1;
      const format = (tuple: { code: string; page: string | null } | undefined) =>
        tuple ? `${tuple.code}${tuple.page ? ` ${tuple.page}` : ""}` : "<missing>";
      problems.push(
        `${group.label} active tuple sequence mismatch (${actual.length}/${expected.length}${
          firstMismatch >= 0
            ? `, first at position ${firstMismatch + 1}: ${format(actual[firstMismatch])} != ${format(expected[firstMismatch])}`
            : ""
        })`,
      );
    }
  }

  const expectedTotal = manifest.length;
  const actualTotal = activeBlinds.filter(
    (row) => row.catalogueGroupKey && canonicalKeys.has(row.catalogueGroupKey),
  ).length;
  if (actualTotal !== expectedTotal) {
    problems.push(`active grouped blind count is ${actualTotal}, expected ${expectedTotal}`);
  }
  return problems;
}
