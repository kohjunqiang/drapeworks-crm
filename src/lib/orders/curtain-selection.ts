// Server-side guard for curtain/blind selections on order writes.
//
// The pickers only offer Active catalogue rows, but a payload can still name
// an archived id: a stale tab, a hand-built request, or a window the
// catalogue refresh just discontinued. The ONE allowed archived value is an
// unchanged selection on the persisted window it already sits on — anything
// else (new window, different window, changed value) is rejected.
//
// The series fields are transient picker state: when a payload declares one,
// it must be an ACTIVE curtain series that actually owns the chosen product
// — a mismatched or fabricated pair is rejected — and a chosen series with
// no product is an incomplete layer, also rejected. Payloads that omit the
// fields entirely are the legacy shape: the product's own series is implied
// and no series check applies.
//
// Pure so it is unit-testable; the caller does the lookups inside the write
// transaction, under the catalogue SHARE lock.

import { effectiveBlindGroupKey } from "@/lib/curtain-types/blind-manifest";

export type SelectionField =
  | "day_curtain_type_id"
  | "night_curtain_type_id"
  | "blind_type_id";

export type SeriesField = "day_series_id" | "night_series_id";

export type WindowSelectionInput = {
  id?: string;
  variant: "regular" | "blind" | "track";
  day_curtain_type_id?: string;
  night_curtain_type_id?: string;
  blind_type_id?: string;
  // Transient (not a windows column): the series the fabric was picked
  // under. Absent on legacy payloads — then the product's own series is
  // implied and there is nothing to cross-check.
  day_series_id?: string;
  night_series_id?: string;
  blind_series_key?: string;
};

export type PersistedSelections = {
  day_curtain_type_id: string | null;
  night_curtain_type_id: string | null;
  blind_type_id: string | null;
};

export type CurtainTypeFacts = {
  status: "Active" | "Archived";
  seriesId: string | null;
  catalogueGroupKey?: string | null;
  category: "Day" | "Night" | null;
  productLine: string | null;
};

export type SeriesFacts = {
  isActive: boolean;
  productLine: string | null;
};

export type SelectionViolation = {
  windowId?: string;
  field: SelectionField;
  curtainTypeId?: string;
  seriesId?: string;
  reason:
    | "archived"
    | "unknown"
    | "wrong_category"
    | "series_without_product"
    | "series_mismatch"
    | "inactive_series";
};

const FIELD_LABEL: Record<SelectionField, string> = {
  day_curtain_type_id: "day curtain",
  night_curtain_type_id: "night curtain",
  blind_type_id: "blind",
};

export function findSelectionViolations(
  rooms: { windows: WindowSelectionInput[] }[],
  typeById: Map<string, CurtainTypeFacts>,
  seriesById: Map<string, SeriesFacts>,
  persistedByWindow: Map<string, PersistedSelections>,
): SelectionViolation[] {
  const violations: SelectionViolation[] = [];

  const checkProduct = (
    win: WindowSelectionInput,
    field: SelectionField,
    productId: string | undefined,
    declaredSeriesId: string | undefined,
    expected: { kind: "category"; category: "Day" | "Night" } | { kind: "line" },
  ) => {
    const persisted = win.id ? persistedByWindow.get(win.id) : undefined;

    if (!productId) {
      // A named series with no fabric is an incomplete layer — the UI blocks
      // the save on the field, this catches hand-built payloads.
      if (declaredSeriesId) {
        violations.push({
          windowId: win.id,
          field,
          seriesId: declaredSeriesId,
          reason: "series_without_product",
        });
      }
      return;
    }

    const facts = typeById.get(productId);
    if (!facts) {
      violations.push({
        windowId: win.id,
        field,
        curtainTypeId: productId,
        reason: "unknown",
      });
      return;
    }

    // The product must belong in this layer: Day fabric in the day slot,
    // Night in the night slot, a blind-line product in the blind slot.
    const wrongCategory =
      expected.kind === "category"
        ? facts.productLine === "blind" || facts.category !== expected.category
        : facts.productLine !== "blind";
    if (wrongCategory) {
      violations.push({
        windowId: win.id,
        field,
        curtainTypeId: productId,
        reason: "wrong_category",
      });
      return;
    }

    const isRetainedArchived =
      facts.status === "Archived" && persisted?.[field] === productId;
    if (facts.status === "Archived" && !isRetainedArchived) {
      // An archived type may only remain where it was already saved — the
      // database, not the payload, says what was persisted on the window.
      violations.push({
        windowId: win.id,
        field,
        curtainTypeId: productId,
        reason: "archived",
      });
    }

    if (!declaredSeriesId) return; // legacy payload — series implied by product
    if (expected.kind === "line") {
      // Blind groups are catalogue identity, not pricing-series identity. A
      // grouped row compares its catalogue key; a pre-refresh row compares
      // legacy-series:<pricing-series-id>. Parent pricing-series active state
      // deliberately does not gate either one.
      if (effectiveBlindGroupKey(facts.catalogueGroupKey, facts.seriesId) !== declaredSeriesId) {
        violations.push({
          windowId: win.id,
          field,
          curtainTypeId: productId,
          seriesId: declaredSeriesId,
          reason: "series_mismatch",
        });
      }
      return;
    }
    if (facts.seriesId !== declaredSeriesId) {
      violations.push({
        windowId: win.id,
        field,
        curtainTypeId: productId,
        seriesId: declaredSeriesId,
        reason: "series_mismatch",
      });
      return;
    }
    // A declared curtain series must be a live, pickable one — except when it is just
    // the home of an archived product legitimately retained on this window.
    const seriesFacts = seriesById.get(declaredSeriesId);
    if ((!seriesFacts || !seriesFacts.isActive) && !isRetainedArchived) {
      violations.push({
        windowId: win.id,
        field,
        curtainTypeId: productId,
        seriesId: declaredSeriesId,
        reason: "inactive_series",
      });
    }
  };

  for (const room of rooms) {
    for (const win of room.windows) {
      // A track-only window carries no covering: latent curtain/series ids
      // can linger in draft form state after the toggle, but they are
      // stripped by windowValues() and must not gate the save either.
      if (win.variant === "track") continue;
      if (win.variant === "blind") {
        checkProduct(win, "blind_type_id", win.blind_type_id, win.blind_series_key, { kind: "line" });
      } else {
        checkProduct(win, "day_curtain_type_id", win.day_curtain_type_id, win.day_series_id, {
          kind: "category",
          category: "Day",
        });
        checkProduct(win, "night_curtain_type_id", win.night_curtain_type_id, win.night_series_id, {
          kind: "category",
          category: "Night",
        });
      }
    }
  }
  return violations;
}

export function selectionViolationMessage(
  violations: SelectionViolation[],
): string {
  const by = (reason: SelectionViolation["reason"]) =>
    violations.filter((v) => v.reason === reason);
  const fields = (list: SelectionViolation[]) =>
    [...new Set(list.map((v) => FIELD_LABEL[v.field]))].join(", ");
  const parts: string[] = [];

  const archived = by("archived");
  if (archived.length > 0) {
    parts.push(
      `${archived.length} selection(s) (${fields(archived)}) reference a discontinued curtain type — discontinued types can only stay on the window where they were already saved`,
    );
  }
  const unknown = by("unknown");
  if (unknown.length > 0) {
    parts.push(
      `${unknown.length} selection(s) (${fields(unknown)}) reference a curtain type that no longer exists`,
    );
  }
  const wrongCategory = by("wrong_category");
  if (wrongCategory.length > 0) {
    parts.push(
      `${wrongCategory.length} selection(s) (${fields(wrongCategory)}) put a product in the wrong layer — Day fabrics go in the Day slot, Night in the Night slot, blinds in the blind slot`,
    );
  }
  const incomplete = by("series_without_product");
  if (incomplete.length > 0) {
    parts.push(
      `${incomplete.length} layer(s) (${fields(incomplete)}) have a series chosen but no curtain — pick a curtain or set the series back to None`,
    );
  }
  const mismatch = by("series_mismatch");
  if (mismatch.length > 0) {
    parts.push(
      `${mismatch.length} selection(s) (${fields(mismatch)}) name a series the chosen curtain does not belong to`,
    );
  }
  const inactive = by("inactive_series");
  if (inactive.length > 0) {
    parts.push(
      `${inactive.length} selection(s) (${fields(inactive)}) reference a series that is no longer active`,
    );
  }
  return parts.join("; ");
}
