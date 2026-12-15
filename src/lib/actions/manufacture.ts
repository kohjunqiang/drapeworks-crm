"use server";

import "server-only";

import { sql } from "kysely";
import { revalidatePath } from "next/cache";
import { z } from "zod";

import { requireRole } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import { assertOrderIdVisible } from "@/lib/orders/visibility";
import { loadMeshDrawRules } from "@/lib/db/mesh-catalogue";
import { userMessage } from "@/lib/errors";
import {
  depositPaymentInFlight,
  PAYMENT_IN_FLIGHT_MESSAGE,
} from "@/lib/invoices/payment-guard";
import {
  applyAllowance,
  applyTrackAllowance,
  effectiveAllowance,
  finalManufacturingSize,
  resolveAllowance,
} from "@/lib/manufacture/allowance";
import {
  mfgConstrainingLeaf,
  scaleDoubleDrawSplit,
} from "@/lib/manufacture/double-draw-split";
import { beadShapeFor, defaultBeads } from "@/lib/manufacture/sfold-beads";
import {
  loadAllowanceBook,
  loadManufactureLines,
} from "@/lib/manufacture/load";
import { checkConfirmPreconditions } from "@/lib/manufacture/preconditions";
import { materializeShipmentManifest } from "@/lib/logistics/load";
import { checkMeshPanelRules } from "@/lib/orders/mesh-draw-rules";
import { meshPanelLabel, windowLabel } from "@/lib/orders/window-label";
import { STATUS_LABELS } from "@/lib/status-flow";
import {
  allowanceSchema,
  amendManufactureSchema,
  confirmManufactureSchema,
} from "@/lib/validation/manufacture";

import { generateOrderPos } from "./procurement";

/**
 * Reissue vendor documents after an amendment without undoing the amendment.
 *
 * Called OUTSIDE the transaction on purpose. By the time this runs the
 * measurements are frozen; a missing label, font, or storage failure must not
 * roll that back. The frozen screen explains the problem and allows retrying.
 */
async function generatePosQuietly(
  orderId: string,
): Promise<string | null> {
  try {
    await generateOrderPos(orderId);
    return null;
  } catch (e) {
    console.error("[po] generation failed after amend", e);
    // Returned, not thrown. The caller reports it to the person standing there
    // rather than only to a server log: a document that silently failed to
    // appear reads as "the app made me press an extra button", and the reason
    // — usually a label nobody has filled in — never reaches anyone who could
    // act on it.
    return e instanceof Error ? e.message : "The purchase orders were not generated.";
  }
}

// A message we wrote for a human, as opposed to something Postgres said. It
// survives the catch below unchanged; everything else is replaced by a
// fallback, since a constraint name in a toast helps nobody.
class AuthoredError extends Error {}

/**
 * Parse, turning a ZodError into something a human can act on.
 *
 * A bare `schema.parse()` throws a ZodError, which Next.js masks in production
 * to a generic server-error string — so "Allowance must be a whole number of
 * centimetres" never reaches the toast. Doing this here means the action is
 * self-sufficient: a caller that forgets to pre-validate still gets a readable
 * message, rather than the guarantee resting on one screen remembering to.
 */
function parseOrThrow<T>(
  schema: z.ZodType<T>,
  input: unknown,
  fallback: string,
): T {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const messages = result.error.issues.map((i) => i.message).filter(Boolean);
  throw new AuthoredError(messages.length ? messages.join(" ") : fallback);
}

export async function saveManufactureAllowance(input: unknown): Promise<void> {
  const session = await requireRole(["admin"]);
  const parsed = parseOrThrow(
    allowanceSchema,
    input,
    "That allowance is not valid.",
  );

  try {
    // updated_at is stamped by the manufacture_allowances_set_updated_at
    // trigger, so it is deliberately absent here. mfg_inset_deduction_cm is
    // absent too unless the payload explicitly carries it: omitting the key is
    // how an older admin client preserves the mesh setting it does not know
    // about. Zod has already rejected the key on curtain/blind rows.
    const values: {
      width_delta_cm: number;
      height_delta_cm: number;
      updated_by: string;
      mfg_inset_deduction_cm?: number;
    } = {
      width_delta_cm: parsed.widthDeltaCm,
      height_delta_cm: parsed.heightDeltaCm,
      updated_by: session.user.id,
    };
    if (parsed.mfgInsetDeductionCm !== undefined) {
      values.mfg_inset_deduction_cm = parsed.mfgInsetDeductionCm;
    }

    const result = await db
      .updateTable("manufacture_allowances")
      .set(values)
      .where("product_line", "=", parsed.productLine)
      .execute();

    // The three rows are seeded by the migration and there is no insert or
    // delete policy, so a zero-row update is unreachable today. It only stays
    // unreachable while the Zod enum, the CHECK constraint and the seed agree;
    // if they ever drift, the failure mode without this is a silent no-op
    // behind a success toast, which is the worst kind to track down.
    // Number(), not a bigint literal: this project's tsconfig target predates
    // ES2020 and 0n does not compile.
    if (Number(result[0]?.numUpdatedRows ?? 0) === 0) {
      throw new Error(
        `No allowance row exists for "${parsed.productLine}". The catalogue and the database disagree — tell an admin.`,
      );
    }
  } catch (e) {
    throw new Error(userMessage(e, "Could not save the allowance."));
  }

  revalidatePath("/admin/product/allowances");
}

/**
 * Freeze an order's manufacturing measurements for PO review.
 *
 * Everything happens in ONE transaction — the status re-read, the line-item
 * load, the precondition check, the measurement rows and the status advance —
 * so a failure part-way leaves no half-confirmed order. This deliberately does
 * not generate files or claim they were sent; that is a later human workflow.
 */
export async function confirmManufactureMeasurements(
  input: unknown,
): Promise<{ poWarning: string | null }> {
  const session = await requireRole(["ops", "admin"]);
  const parsed = parseOrThrow(
    confirmManufactureSchema,
    input,
    "Those manufacturing measurements are not valid.",
  );
  await assertOrderIdVisible(db, session, parsed.orderId);

  try {
    await db.transaction().execute(async (trx) => {
      const order = await trx
        .selectFrom("orders")
        .select("current_status")
        .where("id", "=", parsed.orderId)
        .forUpdate()
        .executeTakeFirst();
      if (!order) throw new AuthoredError("Order not found");
      if (await depositPaymentInFlight(trx, parsed.orderId)) {
        throw new AuthoredError(PAYMENT_IN_FLIGHT_MESSAGE);
      }

      // Read through the transaction, so the lines that are checked are exactly
      // the lines that get written — not a snapshot from a second ago.
      const lines = await loadManufactureLines(parsed.orderId, trx);
      const book = await loadAllowanceBook(trx);
      const meshRules = await loadMeshDrawRules(trx);

      const overrides = new Map(parsed.lines.map((l) => [l.lineId, l]));

      // The payload and the order must describe exactly the same set of pieces.
      //
      // An EXTRA id means the page was built against a version of the order
      // that has since lost a line, and that person's override would be
      // silently dropped. A MISSING id is worse: rows are built by iterating
      // `lines`, so a window added after the page loaded would be manufactured
      // at its computed default and sent to the vendor without anyone having
      // looked at it. Comparing sizes as well as membership also rejects a
      // payload carrying the same lineId twice, which `overrides` would
      // otherwise resolve last-wins.
      const known = new Set(lines.map((l) => l.lineId));
      const sameSet =
        parsed.lines.length === known.size &&
        overrides.size === known.size &&
        parsed.lines.every((l) => known.has(l.lineId));
      if (!sameSet) {
        throw new AuthoredError(
          "This order has changed since the page was loaded. Reload and check the measurements again.",
        );
      }

      const check = checkConfirmPreconditions(
        lines,
        book,
        order.current_status,
        overrides,
        meshRules,
      );
      if (!check.ok) throw new AuthoredError(check.reasons.join(" "));

      const rows = lines.map((line) => {
        const allowance = resolveAllowance(book, line.line);
        // A track-only rail freezes on width alone: there is no fabric panel
        // to cut, so no curtain drop applies to it and its snapshot preference
        // stays null. Every other line derives its height from the window's
        // saved drop, which replaces the configured height delta; the same
        // effectiveAllowance the screen and preconditions used, so the frozen
        // row is the number the human was shown.
        const effective = allowance
          ? effectiveAllowance(
              line.line,
              line.trackOnly ? null : line.curtainHeightPreference,
              allowance,
              {
                meshPoEnabled: line.meshPoEnabled,
                hasInsetHorizontal: line.hasInsetHorizontal,
                hasInsetVertical: line.hasInsetVertical,
                mfgInsetDeductionCm: allowance.mfgInsetDeductionCm,
              },
            )
          : null;
        const applied = line.trackOnly
          ? allowance
            ? applyTrackAllowance(
                { widthCm: line.widthCm, heightCm: line.heightCm },
                allowance,
              )
            : null
          : effective
            ? applyAllowance(
                { widthCm: line.widthCm, heightCm: line.heightCm },
                effective.allowance,
              )
            : null;
        // Unreachable: the precondition check above rejects both cases. It
        // stays because the alternative is a non-null assertion that would go
        // quietly wrong if the two ever drifted apart.
        if (!applied) {
          throw new AuthoredError(
            "Could not derive the manufacturing measurements for this order.",
          );
        }

        const override = overrides.get(line.lineId);
        const finalSize = finalManufacturingSize({
          sourceWidthCm: applied.sourceWidthCm,
          sourceHeightCm: applied.sourceHeightCm,
          calculatedWidthCm: applied.mfgWidthCm,
          calculatedHeightCm: applied.mfgHeightCm,
          overrideWidthCm: override?.overrideWidthCm,
          overrideHeightCm: override?.overrideHeightCm,
          roundDeltasToHundredths:
            line.kind === "mesh_panel" && line.meshPoEnabled === true,
        });
        const mfgWidthCm = finalSize.mfgWidthCm;
        const mfgHeightCm = finalSize.mfgHeightCm;
        const defaultSplit = scaleDoubleDrawSplit(
          mfgWidthCm,
          line.splitLeftCm,
          line.splitRightCm,
        );
        const isSplitOverridden = defaultSplit != null && (
          override?.mfgSplitLeftCm !== defaultSplit.leftCm ||
          override?.mfgSplitRightCm !== defaultSplit.rightCm
        );
        // Bead counts are governed by the line's own facts — the s_fold
        // add-on join and windows.draw — never by the payload's say-so. A
        // non-S-fold line carrying a count, or a pair on a single draw, is
        // rejected rather than quietly stored.
        const submittedSingle = override?.sFoldBeadCount ?? null;
        const submittedLeft = override?.sFoldBeadLeft ?? null;
        const submittedRight = override?.sFoldBeadRight ?? null;
        if (
          !line.sFold &&
          (submittedSingle != null ||
            submittedLeft != null ||
            submittedRight != null)
        ) {
          throw new AuthoredError(
            `${line.roomLabel} ${windowLabel(line.position, line.windowName)} is not an S-fold curtain, so it cannot carry a bead count.`,
          );
        }
        let beadColumns = {
          sfold_bead_count: null as number | null,
          sfold_bead_count_left: null as number | null,
          sfold_bead_count_right: null as number | null,
        };
        let beadsOverridden = false;
        if (line.sFold) {
          // Same measured-width default the screen seeded. Confirming without
          // a typed count freezes that default — it is still a real count the
          // vendor can cut to, recorded rather than recomputed downstream.
          const beadDefault = defaultBeads({
            draw: line.draw,
            widthCm: applied.sourceWidthCm,
            splitLeftCm: line.splitLeftCm,
            splitRightCm: line.splitRightCm,
          });
          if (beadShapeFor(line.draw) === "pair") {
            if (submittedSingle != null) {
              throw new AuthoredError(
                `${line.roomLabel} ${windowLabel(line.position, line.windowName)} is a double draw and takes a left and a right bead count, not a single count.`,
              );
            }
            const left =
              submittedLeft ??
              (beadDefault.kind === "pair" ? beadDefault.left : 0);
            const right =
              submittedRight ??
              (beadDefault.kind === "pair" ? beadDefault.right : 0);
            beadColumns = {
              sfold_bead_count: null,
              sfold_bead_count_left: left,
              sfold_bead_count_right: right,
            };
            beadsOverridden =
              beadDefault.kind === "pair" &&
              (submittedLeft != null || submittedRight != null) &&
              (left !== beadDefault.left || right !== beadDefault.right);
          } else {
            if (submittedLeft != null || submittedRight != null) {
              throw new AuthoredError(
                `${line.roomLabel} ${windowLabel(line.position, line.windowName)} is a single draw and takes one bead count, not a left/right pair.`,
              );
            }
            const count =
              submittedSingle ??
              (beadDefault.kind === "single" ? beadDefault.count : 0);
            beadColumns = {
              sfold_bead_count: count,
              sfold_bead_count_left: null,
              sfold_bead_count_right: null,
            };
            beadsOverridden =
              beadDefault.kind === "single" &&
              submittedSingle != null &&
              count !== beadDefault.count;
          }
        }

        const isOverridden =
          override?.overrideWidthCm != null ||
          override?.overrideHeightCm != null ||
          isSplitOverridden ||
          beadsOverridden;

        return {
          order_id: parsed.orderId,
          window_id: line.kind === "window" ? line.lineId : null,
          mesh_panel_id: line.kind === "mesh_panel" ? line.lineId : null,
          source_width_cm: applied.sourceWidthCm,
          source_height_cm: applied.sourceHeightCm,
          // Derived from the stored result, not copied from the allowance, so
          // source + delta = mfg holds on an overridden row too. A reader must
          // never have to wonder why the three numbers disagree.
          width_delta_cm: finalSize.widthDeltaCm,
          height_delta_cm: finalSize.heightDeltaCm,
          mfg_width_cm: mfgWidthCm,
          mfg_height_cm: mfgHeightCm,
          // The preference that produced the height — null for a legacy window
          // on the configured allowance. Snapshotted so the frozen row still
          // explains its own delta after the window can no longer be read.
          curtain_height_preference: effective?.heightPreference ?? null,
          mfg_split_left_cm:
            line.kind === "window" ? (override?.mfgSplitLeftCm ?? null) : null,
          mfg_split_right_cm:
            line.kind === "window" ? (override?.mfgSplitRightCm ?? null) : null,
          ...beadColumns,
          is_overridden: isOverridden,
          override_reason: isOverridden
            ? (override?.overrideReason?.trim() || null)
            : null,
          confirmed_by: session.user.id,
        };
      });

      // UPSERT, not a plain insert. A revert to Deposit Received leaves the
      // first confirmation's rows in place — they are keyed by line item
      // (the partial unique indexes), and the consultation edit reuses the
      // same window ids, so re-confirming meets the old row head-on. The
      // table's contract is one row per line item, updated in place; this is
      // that update, expressed as a conflict target per kind because one
      // INSERT can only carry one. A kind with no rows skips its statement
      // entirely — Kysely refuses an empty values list.
      const upsertLines = (
        conflictColumn: "window_id" | "mesh_panel_id",
        subset: typeof rows,
      ) =>
        subset.length === 0
          ? Promise.resolve()
          : trx
              .insertInto("manufacture_measurements")
              .values(subset)
              .onConflict((oc) =>
                oc
                  .column(conflictColumn)
                  // The index predicate is part of the target: Postgres needs
                  // `WHERE window_id IS NOT NULL` to match the partial index.
                  .where(conflictColumn, "is not", null)
                  .doUpdateSet((eb) => ({
                    order_id: eb.ref("excluded.order_id"),
                    source_width_cm: eb.ref("excluded.source_width_cm"),
                    source_height_cm: eb.ref("excluded.source_height_cm"),
                    width_delta_cm: eb.ref("excluded.width_delta_cm"),
                    height_delta_cm: eb.ref("excluded.height_delta_cm"),
                    mfg_width_cm: eb.ref("excluded.mfg_width_cm"),
                    mfg_height_cm: eb.ref("excluded.mfg_height_cm"),
                    curtain_height_preference: eb.ref(
                      "excluded.curtain_height_preference",
                    ),
                    mfg_split_left_cm: eb.ref("excluded.mfg_split_left_cm"),
                    mfg_split_right_cm: eb.ref("excluded.mfg_split_right_cm"),
                    sfold_bead_count: eb.ref("excluded.sfold_bead_count"),
                    sfold_bead_count_left: eb.ref(
                      "excluded.sfold_bead_count_left",
                    ),
                    sfold_bead_count_right: eb.ref(
                      "excluded.sfold_bead_count_right",
                    ),
                    is_overridden: eb.ref("excluded.is_overridden"),
                    override_reason: eb.ref("excluded.override_reason"),
                    confirmed_by: eb.ref("excluded.confirmed_by"),
                    // The column default only fires on insert; on the update
                    // path the new confirmation time must be set explicitly.
                    confirmed_at: sql`now()`,
                  })),
              )
              .execute();

      await upsertLines(
        "window_id",
        rows.filter((row) => row.window_id != null),
      );
      await upsertLines(
        "mesh_panel_id",
        rows.filter((row) => row.mesh_panel_id != null),
      );

      // POs generated before a revert describe the order as it was — fabric,
      // dimensions, everything. If they stayed current, markOrderSentToVendor
      // would accept them and the vendor could be sent the pre-edit order.
      // Supersede, never delete (same pattern as generateOrderPos). A first
      // confirmation has no current POs, so this is a no-op there.
      await trx
        .updateTable("manufacture_pos")
        .set({ superseded_at: new Date() })
        .where("order_id", "=", parsed.orderId)
        .where("superseded_at", "is", null)
        .execute();

      // The ordinary status-events path: the validate_status_transition trigger
      // and the RLS advance policy apply unchanged, orders.current_status is
      // updated by that trigger rather than written here, and the move is
      // recorded with an actor and a timestamp like any other.
      await trx
        .insertInto("order_status_events")
        .values({
          order_id: parsed.orderId,
          status: "po_ready",
          note: null,
          created_by: session.user.id,
        })
        .execute();
    });
  } catch (e) {
    if (e instanceof AuthoredError) throw new Error(e.message);
    throw new Error(
      userMessage(e, "Could not confirm the manufacturing measurements."),
    );
  }

  revalidatePath(`/orders/${parsed.orderId}`);
  revalidatePath(`/orders/${parsed.orderId}/manufacture`);
  revalidatePath("/orders");

  return { poWarning: null };
}

const markSentInputSchema = z.object({
  orderId: z.string().uuid("That is not a valid order."),
  reviewedPoIds: z
    .array(z.string().uuid("That is not a valid purchase order."))
    .optional(),
}).superRefine((input, ctx) => {
  const ids = input.reviewedPoIds;
  if (ids && new Set(ids).size !== ids.length) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["reviewedPoIds"],
      message: "The reviewed purchase-order list contains a duplicate.",
    });
  }
});

/** Record the human handoff only after the generated documents were reviewed. */
export async function markOrderSentToVendor(
  orderId: unknown,
  reviewedPoIds?: unknown,
): Promise<void> {
  const session = await requireRole(["ops", "admin"]);
  const parsed = parseOrThrow(
    markSentInputSchema,
    { orderId, reviewedPoIds },
    "That vendor handoff is not valid.",
  );
  const parsedId = parsed.orderId;
  await assertOrderIdVisible(db, session, parsedId);

  try {
    await db.transaction().execute(async (trx) => {
      const order = await trx.selectFrom("orders")
        .select(["current_status", "product_line", "mesh_po_enabled"])
        .where("id", "=", parsedId)
        .forUpdate()
        .executeTakeFirst();
      if (!order) throw new AuthoredError("Order not found");
      if (order.current_status !== "po_ready") {
        throw new AuthoredError(
          `This order is at "${STATUS_LABELS[order.current_status]}". Only a PO Ready order can be marked as sent.`,
        );
      }

      const current = await trx.selectFrom("manufacture_pos")
        .select(["id", "category"])
        .where("order_id", "=", parsedId)
        .where("superseded_at", "is", null)
        .execute();
      const flaggedMeshPo =
        order.product_line === "mesh" && order.mesh_po_enabled === true;
      if (flaggedMeshPo) {
        const currentMeshPoIds = current
          .filter((po) => po.category === "mesh")
          .map((po) => po.id);
        if (currentMeshPoIds.length === 0) {
          throw new AuthoredError(
            "Generate and review the mesh purchase order before marking this order as sent.",
          );
        }
        if (!parsed.reviewedPoIds) {
          throw new AuthoredError(
            "Refresh and review the current mesh purchase orders, then confirm the handoff again.",
          );
        }
        const currentIds = new Set(currentMeshPoIds);
        const exactReviewedSet =
          parsed.reviewedPoIds.length === currentIds.size &&
          parsed.reviewedPoIds.every((id) => currentIds.has(id));
        if (!exactReviewedSet) {
          throw new AuthoredError(
            "The current mesh purchase orders changed since this handoff was opened. Refresh, review the current files, and confirm again.",
          );
        }
      }
      if (order.product_line !== "mesh" &&
        (current.length === 0 || current.some((po) => po.category == null))) {
        throw new AuthoredError(
          "Generate and review the Day, Night, or Blinds purchase orders before marking this order as sent.",
        );
      }

      const shipmentCategories = await materializeShipmentManifest(trx, parsedId);
      if (shipmentCategories.length === 0) {
        throw new AuthoredError(
          "No shipment orders were found. Review the order items before marking it as sent.",
        );
      }

      await trx.insertInto("order_status_events").values({
        order_id: parsedId,
        status: "sent_to_vendor",
        note: "Purchase orders manually sent to vendor",
        created_by: session.user.id,
      }).execute();
    });
  } catch (error) {
    if (error instanceof AuthoredError) throw new Error(error.message);
    throw new Error(userMessage(error, "Could not mark the order as sent to vendor."));
  }

  revalidatePath(`/orders/${parsedId}`);
  revalidatePath(`/orders/${parsedId}/manufacture`);
  revalidatePath("/orders");
}

/**
 * Correct frozen manufacturing measurements before or just after vendor handoff.
 *
 * The order stays at its current PO Ready or Sent to Vendor status.
 *
 * Rows are UPDATED, never re-inserted — there is exactly one measurement row
 * per line item (two partial unique indexes enforce it), and the history of
 * what changed lives in the status timeline, which the whole team already
 * reads, rather than in a pile of superseded rows nobody looks at.
 */
export async function amendManufactureMeasurements(
  input: unknown,
): Promise<{ poWarning: string | null }> {
  const session = await requireRole(["admin"]);
  const parsed = parseOrThrow(
    amendManufactureSchema,
    input,
    "That amendment is not valid.",
  );
  let reissuePos = false;

  try {
    await db.transaction().execute(async (trx) => {
      const order = await trx
        .selectFrom("orders")
        .select(["current_status", "product_line", "mesh_po_enabled"])
        .where("id", "=", parsed.orderId)
        .forUpdate()
        .executeTakeFirst();
      if (!order) throw new AuthoredError("Order not found");

      // PO Ready is frozen but unsent; Sent to Vendor may need a documented
      // correction. Later means the goods have shipped and is too late.
      if (order.current_status !== "po_ready" && order.current_status !== "sent_to_vendor") {
        throw new AuthoredError(
          `This order is at "${STATUS_LABELS[order.current_status]}". Manufacturing measurements can only be amended while it is PO Ready or Sent to Vendor.`,
        );
      }

      const flaggedMeshPo =
        order.product_line === "mesh" && order.mesh_po_enabled === true;
      // Unflagged mesh orders are hand-typed: there is no generated document
      // to reissue, and surfacing the loader's deliberate refusal as a warning
      // would read as though the manual workflow had broken.
      reissuePos = order.product_line !== "mesh" || flaggedMeshPo;

      // Last-wins on a repeated id would silently drop one of the two edits.
      const ids = new Set(parsed.lines.map((l) => l.lineId));
      if (ids.size !== parsed.lines.length) {
        throw new AuthoredError(
          "The same line item was submitted twice. Reload and try again.",
        );
      }

      const existing = await trx
        .selectFrom("manufacture_measurements")
        .select([
          "id",
          "window_id",
          "mesh_panel_id",
          "source_width_cm",
          "source_height_cm",
          "mfg_split_left_cm",
          "mfg_split_right_cm",
        ])
        .where("order_id", "=", parsed.orderId)
        .execute();

      const byLine = new Map(
        existing.map((r) => [(r.window_id ?? r.mesh_panel_id) as string, r]),
      );

      // The authoritative S-fold flag and draw for each line, read inside the
      // transaction — a submitted bead count is validated against THESE, so
      // the payload cannot talk a plain curtain into carrying beads.
      const lineFacts = new Map(
        (await loadManufactureLines(parsed.orderId, trx)).map((l) => [
          l.lineId,
          l,
        ]),
      );
      const meshRules = await loadMeshDrawRules(trx);

      for (const line of parsed.lines) {
        const row = byLine.get(line.lineId);
        // No insert fallback on purpose: a line with no frozen row was never
        // sent to the vendor, and inventing one here would put a measurement
        // into the record that no reconciliation screen ever showed a human.
        if (!row) {
          throw new AuthoredError(
            "That line item has no confirmed measurement on this order. Reload and try again.",
          );
        }

        // Deltas are recomputed from the STORED source, never re-snapshotted
        // from the window: source records what the set was originally derived
        // from, and the order is locked so it cannot have moved.
        const facts = lineFacts.get(line.lineId);
        const hasStoredSplit =
          row.mfg_split_left_cm != null && row.mfg_split_right_cm != null;
        const hasSubmittedSplit =
          line.mfgSplitLeftCm != null && line.mfgSplitRightCm != null;
        if (!hasStoredSplit && hasSubmittedSplit) {
          throw new AuthoredError(
            "A left/right split can only be amended on a window that already has a confirmed split.",
          );
        }
        const resizedSplit = facts?.kind === "mesh_panel"
          ? null
          : hasSubmittedSplit
            ? {
                leftCm: line.mfgSplitLeftCm!,
                rightCm: line.mfgSplitRightCm!,
              }
            : scaleDoubleDrawSplit(
                line.mfgWidthCm,
                row.mfg_split_left_cm,
                row.mfg_split_right_cm,
              );

        // A track-only rail confirms with no height (stored 0) and amends
        // with null. Any COVERED line must carry a real height — keyed on the
        // window's actual trackOnly identity, not the stored source height,
        // so a legacy 0-height covered row can't shed its height here.
        const isTrackRail = facts?.trackOnly === true;
        if (!isTrackRail && line.mfgHeightCm == null) {
          throw new AuthoredError(
            "That line item needs a manufacturing height — only a track-only rail amends without one.",
          );
        }
        const amendedHeightCm = line.mfgHeightCm ?? 0;
        const finalSize = finalManufacturingSize({
          sourceWidthCm: row.source_width_cm,
          sourceHeightCm: row.source_height_cm,
          calculatedWidthCm: line.mfgWidthCm,
          calculatedHeightCm: amendedHeightCm,
          roundDeltasToHundredths:
            facts?.kind === "mesh_panel" && facts.meshPoEnabled === true,
        });

        // Amending width can move a mesh panel outside its category rules even
        // though the order itself is locked. Apply the same manufacturing-width
        // check as confirmation: the measured opening chooses the constraining
        // leaf, then the leaf scales to the amended width. Warnings remain
        // notes and never stop the correction.
        if (facts?.kind === "mesh_panel") {
          const leafOverride = mfgConstrainingLeaf(
            row.source_width_cm,
            line.mfgWidthCm,
            facts.meshSplitLeftCm,
            facts.meshSplitRightCm,
          );
          for (const issue of checkMeshPanelRules(
            {
              categoryId: facts.meshCategoryId ?? null,
              widthCm: line.mfgWidthCm,
              draw: facts.meshDraw ?? null,
              splitLeftCm: null,
              splitRightCm: null,
              openingType: facts.openingType ?? "window",
              isLShape: facts.isLShape ?? false,
              exempt: facts.drawRulesExempt ?? false,
            },
            meshRules,
            { leafOverride },
          )) {
            if (issue.level === "block") {
              throw new AuthoredError(
                `${facts.roomLabel} ${meshPanelLabel(facts.position, facts.windowName)}: ${issue.message}`,
              );
            }
          }
        }

        // Bead fields are OPT-IN on an amendment: omitted columns are left
        // untouched, so a dimensional edit never recalculates a stored count
        // and a legacy null row stays null until beads are set deliberately.
        const submittedSingle = line.sFoldBeadCount ?? null;
        const submittedLeft = line.sFoldBeadLeft ?? null;
        const submittedRight = line.sFoldBeadRight ?? null;
        const beadsSubmitted =
          submittedSingle != null ||
          submittedLeft != null ||
          submittedRight != null;
        let beadSet:
          | {
              sfold_bead_count: number | null;
              sfold_bead_count_left: number | null;
              sfold_bead_count_right: number | null;
            }
          | Record<string, never> = {};
        if (beadsSubmitted) {
          if (!facts?.sFold) {
            throw new AuthoredError(
              "That line item is not an S-fold curtain, so it cannot carry a bead count.",
            );
          }
          if (beadShapeFor(facts.draw) === "pair") {
            if (submittedLeft == null || submittedRight == null) {
              throw new AuthoredError(
                "A double-draw window takes a left and a right bead count, not a single count.",
              );
            }
            beadSet = {
              sfold_bead_count: null,
              sfold_bead_count_left: submittedLeft,
              sfold_bead_count_right: submittedRight,
            };
          } else {
            if (submittedSingle == null) {
              throw new AuthoredError(
                "That window takes one bead count, not a left/right pair.",
              );
            }
            beadSet = {
              sfold_bead_count: submittedSingle,
              sfold_bead_count_left: null,
              sfold_bead_count_right: null,
            };
          }
        }

        await trx
          .updateTable("manufacture_measurements")
          .set({
            mfg_width_cm: finalSize.mfgWidthCm,
            mfg_height_cm: finalSize.mfgHeightCm,
            mfg_split_left_cm:
              facts?.kind === "mesh_panel" ? null : (resizedSplit?.leftCm ?? null),
            mfg_split_right_cm:
              facts?.kind === "mesh_panel" ? null : (resizedSplit?.rightCm ?? null),
            width_delta_cm: finalSize.widthDeltaCm,
            height_delta_cm: finalSize.heightDeltaCm,
            ...beadSet,
            is_overridden: true,
            override_reason: parsed.reason,
          })
          .where("id", "=", row.id)
          .execute();
      }

      // A flagged mesh PO is generated from these measurements, so the
      // correction itself is what makes the old document stale. Mark it
      // superseded in the same transaction: if reissue fails after commit the
      // vendor-facing record is honestly "no current mesh PO" rather than a
      // current file carrying dimensions we no longer intend. History stays
      // downloadable; nothing is deleted.
      if (flaggedMeshPo) {
        await trx
          .updateTable("manufacture_pos")
          .set({ superseded_at: new Date() })
          .where("order_id", "=", parsed.orderId)
          .where("category", "=", "mesh")
          .where("superseded_at", "is", null)
          .execute();
      }

      // Same status, so validate_status_transition's "new = current" branch
      // and the ose_insert_advance_or_note RLS policy both allow it. The
      // amendment lands in the timeline the whole team already reads instead
      // of in a log only a developer would find.
      await trx
        .insertInto("order_status_events")
        .values({
          order_id: parsed.orderId,
          status: order.current_status,
          note: `[MEASUREMENTS AMENDED] ${parsed.reason}`,
          created_by: session.user.id,
        })
        .execute();
    });
  } catch (e) {
    if (e instanceof AuthoredError) throw new Error(e.message);
    throw new Error(
      userMessage(e, "Could not amend the manufacturing measurements."),
    );
  }

  // An amendment supersedes and reissues: the vendor's copy now states a
  // dimension we no longer intend, and the corrected document is the whole
  // point of having amended. This is outside the measurement transaction on
  // purpose — see generatePosQuietly — so a document failure cannot roll back
  // the correction. The warning crosses to the UI because the files may now
  // be missing or stale even though the measurement save succeeded.
  const poWarning = reissuePos ? await generatePosQuietly(parsed.orderId) : null;

  revalidatePath(`/orders/${parsed.orderId}`);
  revalidatePath(`/orders/${parsed.orderId}/manufacture`);
  return { poWarning };
}
