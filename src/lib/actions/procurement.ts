"use server";

import "server-only";

import { revalidatePath } from "next/cache";
import { sql, type Transaction } from "kysely";
import { z } from "zod";

import { randomUUID } from "node:crypto";

import { requireRole } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import type { DB } from "@/lib/db/schema";
import { assertOrderIdVisible, orderVisibleTo } from "@/lib/orders/visibility";
import { poContentSuffix, poFileName } from "@/lib/po/file-name";
import { userMessage } from "@/lib/errors";
import { buildPos, type PoDocData } from "@/lib/po/build";
import { buildMeshPos } from "@/lib/po/mesh-build";
import { loadMeshPoInput, loadPoInput } from "@/lib/po/load";
import { renderPo } from "@/lib/po/render";
import { statusIndex } from "@/lib/status-flow";
import { adminClient } from "@/lib/supabase/admin";
import {
  deliveryVendorSchema,
  meshColourLabelSchema,
  meshPoLabelSchema,
  poCustomerReferenceSchema,
  poOpeningLabelSchema,
  poTypeLabelSchema,
  procurementSettingsSchema,
  roomTypeLabelSchema,
  seriesNameCnSchema,
} from "@/lib/validation/procurement";

// Same two pieces as manufacture.ts, for the same reason: a ZodError is masked
// by Next.js in production, so "Room code is required." would otherwise reach
// the toast as a generic server error and the admin would be left guessing
// which of forty fields on this screen it meant.
class AuthoredError extends Error {}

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

const PROCUREMENT_PATH = "/admin/procurement";

/** Document metadata may be corrected even after manufacturing is locked. */
export async function savePoCustomerReference(
  orderId: unknown,
  reference: unknown,
): Promise<void> {
  const session = await requireRole(["ops", "admin"]);
  const id = parseOrThrow(orderIdSchema, orderId, "That is not a valid order.");
  const value = parseOrThrow(poCustomerReferenceSchema, reference, "Invalid customer reference.");
  await assertOrderIdVisible(db, session, id);
  try {
    const result = await db.updateTable("orders")
      .set({ po_customer_reference: value })
      .where("id", "=", id)
      .executeTakeFirst();
    if (Number(result.numUpdatedRows) === 0) {
      throw new AuthoredError("That order no longer exists.");
    }
  } catch (e) {
    if (e instanceof AuthoredError) throw new Error(e.message);
    throw new Error(userMessage(e, "Could not save the customer reference."));
  }
  revalidatePath(`/orders/${id}/manufacture`);
}

/**
 * The singleton company + delivery row.
 *
 * updated_at is stamped by the procurement_settings_set_updated_at trigger, so
 * it is deliberately absent here — as everywhere else in this codebase.
 */
export async function saveProcurementSettings(input: unknown): Promise<void> {
  await requireRole(["admin"]);
  const parsed = parseOrThrow(
    procurementSettingsSchema,
    input,
    "Those procurement settings are not valid.",
  );

  try {
    // A pre-Phase-19 client does not know the drill fields exist. Omitted keys
    // are therefore left out of UPDATE entirely — never defaulted and never
    // nulled — so saving the letterhead cannot reset a spacing the admin set.
    const drillSettings: {
      mesh_drill_edge_mm?: number;
      mesh_drill_spacing_mm?: number;
    } = {};
    if (parsed.meshDrillEdgeMm !== undefined) {
      drillSettings.mesh_drill_edge_mm = parsed.meshDrillEdgeMm;
    }
    if (parsed.meshDrillSpacingMm !== undefined) {
      drillSettings.mesh_drill_spacing_mm = parsed.meshDrillSpacingMm;
    }

    const result = await db
      .updateTable("procurement_settings")
      .set({
        company_name: parsed.companyName,
        company_uen: parsed.companyUen,
        address_line1: parsed.addressLine1,
        address_line2: parsed.addressLine2,
        phone: parsed.phone,
        wechat: parsed.wechat,
        website: parsed.website,
        track_note_cn: parsed.trackNoteCn,
        curtain_style_cn: parsed.curtainStyleCn,
        heat_setting_cn: parsed.heatSettingCn,
        floor_clearance_cm: parsed.floorClearanceCm,
        ...drillSettings,
      })
      .where("singleton", "=", true)
      .execute();

    // The row is seeded by 202608181700_seed_procurement.ts. A zero-row update
    // means it is missing, and silently succeeding would leave every PO
    // refusing to generate with nothing on this screen to explain why.
    // Number(), not a bigint literal: the tsconfig target predates ES2020.
    if (Number(result[0]?.numUpdatedRows ?? 0) === 0) {
      throw new AuthoredError(
        "No procurement settings row exists. Re-run `npm run db:migrate`.",
      );
    }
  } catch (e) {
    if (e instanceof AuthoredError) throw new Error(e.message);
    throw new Error(userMessage(e, "Could not save the procurement settings."));
  }

  revalidatePath(PROCUREMENT_PATH);
}

/**
 * One room type's 房间 label.
 *
 * An UPSERT, because six of the ten room types have no row at all — Kitchen,
 * Balcony and the rest were never evidenced by the samples, so the seed left
 * them out rather than invent them. Filling one in on this screen is what
 * creates it.
 */
export async function saveRoomTypeLabel(input: unknown): Promise<void> {
  await requireRole(["admin"]);
  const parsed = parseOrThrow(
    roomTypeLabelSchema,
    input,
    "That room label is not valid.",
  );

  try {
    await db
      .insertInto("room_type_labels")
      .values({
        room_type: parsed.roomType,
        name_cn: parsed.nameCn,
        code: parsed.code,
      })
      .onConflict((oc) =>
        oc.column("room_type").doUpdateSet({
          name_cn: parsed.nameCn,
          code: parsed.code,
        }),
      )
      .execute();
  } catch (e) {
    throw new Error(
      userMessage(e, `Could not save the label for "${parsed.roomType}".`),
    );
  }

  revalidatePath(PROCUREMENT_PATH);
}

/**
 * One 窗帘款式 label.
 *
 * UPDATE, not upsert: the five keys are fixed by a CHECK constraint and all
 * five rows are seeded. A zero-row update therefore means the key does not
 * exist, which is worth saying rather than quietly inserting a sixth.
 */
export async function savePoTypeLabel(input: unknown): Promise<void> {
  await requireRole(["admin"]);
  const parsed = parseOrThrow(
    poTypeLabelSchema,
    input,
    "That type label is not valid.",
  );

  try {
    const result = await db
      .updateTable("po_type_labels")
      .set({ label_cn: parsed.labelCn })
      .where("key", "=", parsed.key)
      .execute();

    if (Number(result[0]?.numUpdatedRows ?? 0) === 0) {
      throw new AuthoredError(
        `No type label row exists for "${parsed.key}". Re-run \`npm run db:migrate\`.`,
      );
    }
  } catch (e) {
    if (e instanceof AuthoredError) throw new Error(e.message);
    throw new Error(userMessage(e, "Could not save the type label."));
  }

  revalidatePath(PROCUREMENT_PATH);
}

/**
 * One fixed mesh PO label. The key set is constrained in the database and
 * validated above, so an upsert can only restore or update an approved row —
 * never introduce a new vocabulary key. The value is stored verbatim: spaces
 * that are part of the business's wording are not ours to remove.
 */
export async function saveMeshPoLabel(input: unknown): Promise<void> {
  await requireRole(["admin"]);
  const parsed = parseOrThrow(
    meshPoLabelSchema,
    input,
    "That mesh PO label is not valid.",
  );

  try {
    await db
      .insertInto("mesh_po_labels")
      .values({ key: parsed.key, label_cn: parsed.labelCn })
      .onConflict((oc) =>
        oc.column("key").doUpdateSet({ label_cn: parsed.labelCn }),
      )
      .execute();
  } catch (e) {
    throw new Error(userMessage(e, "Could not save the mesh PO label."));
  }

  revalidatePath(PROCUREMENT_PATH);
}

/**
 * One mesh colour's printed Chinese wording, keyed by id because the catalogue
 * name itself is editable. Null remains meaningful: the colour is not ready for
 * a generated PO until somebody supplies the wording.
 */
export async function saveMeshColourLabel(input: unknown): Promise<void> {
  await requireRole(["admin"]);
  const parsed = parseOrThrow(
    meshColourLabelSchema,
    input,
    "That mesh colour label is not valid.",
  );

  try {
    const result = await db
      .updateTable("mesh_colours")
      .set({ label_cn: parsed.labelCn })
      .where("id", "=", parsed.colourId)
      .execute();

    if (Number(result[0]?.numUpdatedRows ?? 0) === 0) {
      throw new AuthoredError(
        "That mesh colour no longer exists. Reload and try again.",
      );
    }
  } catch (e) {
    if (e instanceof AuthoredError) throw new Error(e.message);
    throw new Error(userMessage(e, "Could not save the mesh colour label."));
  }

  revalidatePath(PROCUREMENT_PATH);
}

/** One 开法 label. UPDATE only, for the same reason as the type labels. */
export async function savePoOpeningLabel(input: unknown): Promise<void> {
  await requireRole(["admin"]);
  const parsed = parseOrThrow(
    poOpeningLabelSchema,
    input,
    "That opening label is not valid.",
  );

  try {
    const result = await db
      .updateTable("po_opening_labels")
      .set({ label_cn: parsed.labelCn })
      .where("draw", "=", parsed.draw)
      .execute();

    if (Number(result[0]?.numUpdatedRows ?? 0) === 0) {
      throw new AuthoredError(
        `No opening label row exists for "${parsed.draw}".`,
      );
    }
  } catch (e) {
    if (e instanceof AuthoredError) throw new Error(e.message);
    throw new Error(userMessage(e, "Could not save the opening label."));
  }

  revalidatePath(PROCUREMENT_PATH);
}

/** A blind series' Chinese wording — 卷帘 for a roller, and so on. */
export async function saveSeriesNameCn(input: unknown): Promise<void> {
  await requireRole(["admin"]);
  const parsed = parseOrThrow(
    seriesNameCnSchema,
    input,
    "That series name is not valid.",
  );

  try {
    const result = await db
      .updateTable("curtain_series")
      .set({ name_cn: parsed.nameCn })
      .where("id", "=", parsed.seriesId)
      .execute();

    if (Number(result[0]?.numUpdatedRows ?? 0) === 0) {
      throw new AuthoredError(
        "That series no longer exists. Reload and try again.",
      );
    }
  } catch (e) {
    if (e instanceof AuthoredError) throw new Error(e.message);
    throw new Error(userMessage(e, "Could not save the series name."));
  }

  // The catalogue screens show the series too, so a rename there and a Chinese
  // name here must not disagree after a save.
  revalidatePath(PROCUREMENT_PATH);
  revalidatePath("/admin/product/blinds");
}

// ── 收货地址 ───────────────────────────────────────────────────────────────

/**
 * Create or update one delivery address.
 *
 * Making a row the default UNSETS the previous one in the same transaction. A
 * unique partial index refuses two defaults outright, so doing it in two
 * statements outside a transaction would fail against the database rather than
 * quietly leave the wrong one in force — but a failed save that had already
 * cleared the old default would leave the business with NO delivery address,
 * and every PO after it printing no block. Hence one transaction.
 */
export async function saveDeliveryVendor(input: unknown): Promise<void> {
  await requireRole(["admin"]);
  const parsed = parseOrThrow(
    deliveryVendorSchema,
    input,
    "That delivery address is not valid.",
  );

  const values = {
    label: parsed.label,
    shipping_mark_cn: parsed.shippingMarkCn,
    address_cn: parsed.addressCn,
    recipient_cn: parsed.recipientCn,
    phone: parsed.phone,
  };

  try {
    await db.transaction().execute(async (trx) => {
      if (parsed.isDefault) {
        await trx
          .updateTable("delivery_vendors")
          .set({ is_default: false })
          .where("is_default", "=", true)
          .execute();
      }

      if (parsed.id) {
        const result = await trx
          .updateTable("delivery_vendors")
          .set({ ...values, ...(parsed.isDefault ? { is_default: true } : {}) })
          .where("id", "=", parsed.id)
          .execute();
        if (Number(result[0]?.numUpdatedRows ?? 0) === 0) {
          throw new AuthoredError(
            "That delivery address no longer exists. Reload and try again.",
          );
        }
        return;
      }

      await trx
        .insertInto("delivery_vendors")
        // The first address anybody adds is the default, whether or not they
        // ticked the box: an address nothing uses is not an answer to "where
        // does this ship to".
        .values({ ...values, is_default: parsed.isDefault ?? false })
        .execute();
    });
  } catch (e) {
    if (e instanceof AuthoredError) throw new Error(e.message);
    throw new Error(userMessage(e, "Could not save the delivery address."));
  }

  revalidatePath(PROCUREMENT_PATH);
}

/**
 * Archive or restore one.
 *
 * The default cannot be archived. Archiving it would leave the documents with
 * no delivery block and nothing on this screen saying why — so the refusal
 * names the fix instead: make another one the default first.
 */
export async function toggleDeliveryVendorActive(id: unknown): Promise<void> {
  await requireRole(["admin"]);
  const parsedId = parseOrThrow(
    z.string().uuid(),
    id,
    "That is not a valid delivery address.",
  );

  const current = await db
    .selectFrom("delivery_vendors")
    .select(["is_active", "is_default"])
    .where("id", "=", parsedId)
    .executeTakeFirst();
  if (!current) throw new Error("That delivery address no longer exists.");

  if (current.is_active && current.is_default) {
    throw new Error(
      "That is the address orders ship to by default. Make another one the default before archiving it.",
    );
  }

  try {
    await db
      .updateTable("delivery_vendors")
      .set({ is_active: !current.is_active })
      .where("id", "=", parsedId)
      .execute();
  } catch (e) {
    throw new Error(userMessage(e, "Could not update the delivery address."));
  }

  revalidatePath(PROCUREMENT_PATH);
}

/**
 * Where one order ships to. Null puts it back on the default.
 *
 * Ops as well as admin: this is a logistics decision, made by whoever is
 * placing the order, and it changes no price and no dimension.
 *
 * Deliberately allowed on a LOCKED order — delivery_vendor_id is on the lock's
 * mutable allow-list beside order_reference, for the same reason. A forwarder
 * falling over mid-production is exactly when this needs changing, and nothing
 * about what is being cut depends on it. Documents already generated keep the
 * address they were generated with until they are regenerated.
 */
export async function setOrderDeliveryVendor(
  orderId: unknown,
  deliveryVendorId: unknown,
): Promise<void> {
  const session = await requireRole(["ops", "admin"]);
  const parsedOrderId = parseOrThrow(
    orderIdSchema,
    orderId,
    "That is not a valid order.",
  );
  await assertOrderIdVisible(db, session, parsedOrderId);
  const parsedVendorId = parseOrThrow(
    z.string().uuid().nullable(),
    deliveryVendorId ?? null,
    "That is not a valid delivery address.",
  );

  try {
    const result = await db
      .updateTable("orders")
      .set({ delivery_vendor_id: parsedVendorId })
      .where("id", "=", parsedOrderId)
      .execute();
    if (Number(result[0]?.numUpdatedRows ?? 0) === 0) {
      throw new AuthoredError("That order no longer exists.");
    }
  } catch (e) {
    if (e instanceof AuthoredError) throw new Error(e.message);
    // A foreign key violation here means the address was deleted between the
    // page rendering and the save — worth saying, rather than "could not save".
    throw new Error(userMessage(e, "Could not set the delivery address."));
  }

  revalidatePath(`/orders/${parsedOrderId}/manufacture`);
  revalidatePath(`/orders/${parsedOrderId}`);
}

// ── Generating the documents ───────────────────────────────────────────────

const PO_BUCKET = "manufacture-pos";

/** 5 minutes: long enough to click, short enough that a leaked link is dead. */
const SIGNED_URL_SECONDS = 300;

const orderIdSchema = z.string().uuid("That is not a valid order.");
const poIdSchema = z.string().uuid("That is not a valid document.");

type Connection = typeof db | Transaction<DB>;

type MeshGenerationSnapshot = {
  measurementsJson: string;
  currentPoIds: string[];
  orderReference: string | null;
  poCustomerReference: string | null;
  deliveryVendorId: string | null;
};

/**
 * A stable fingerprint of everything a flagged mesh generation must not outrun.
 *
 * The measurement timestamps are cast in Postgres rather than passed through a
 * JS Date so the comparison keeps the database's microsecond precision. The
 * current document ids are part of the fingerprint because they are the
 * generation lineage: if another publish lands first, this attempt is outdated
 * even when the measurements themselves have not moved. The three editable PO
 * details are included because they can legally change while the PDFs are being
 * rendered, and the document must not silently mix values from two moments.
 */
async function meshGenerationSnapshot(
  executor: Connection,
  orderId: string,
): Promise<MeshGenerationSnapshot> {
  const order = await executor
    .selectFrom("orders")
    .select(["order_reference", "po_customer_reference", "delivery_vendor_id"])
    .where("id", "=", orderId)
    .executeTakeFirst();
  if (!order) throw new AuthoredError("That order no longer exists.");

  const currentPos = await executor
    .selectFrom("manufacture_pos")
    .select("id")
    .where("order_id", "=", orderId)
    .where("superseded_at", "is", null)
    .orderBy("id", "asc")
    .execute();
  const measurements = await executor
    .selectFrom("manufacture_measurements")
    .select([
      "mesh_panel_id",
      "mfg_width_cm",
      "mfg_height_cm",
      "mfg_split_left_cm",
      "mfg_split_right_cm",
      sql<string>`confirmed_at::text`.as("confirmed_at_text"),
      sql<string>`updated_at::text`.as("updated_at_text"),
    ])
    .where("order_id", "=", orderId)
    .where("mesh_panel_id", "is not", null)
    .orderBy("mesh_panel_id", "asc")
    .execute();

  return {
    measurementsJson: JSON.stringify(measurements),
    currentPoIds: currentPos.map((row) => row.id).sort(),
    orderReference: order.order_reference ?? null,
    poCustomerReference: order.po_customer_reference ?? null,
    deliveryVendorId: order.delivery_vendor_id ?? null,
  };
}

function meshSnapshotDifference(
  before: MeshGenerationSnapshot,
  after: MeshGenerationSnapshot,
): "overlap" | "measurements" | "details" | null {
  if (before.measurementsJson !== after.measurementsJson) return "measurements";
  const sameCurrentPos =
    before.currentPoIds.length === after.currentPoIds.length &&
    before.currentPoIds.every((id, index) => id === after.currentPoIds[index]);
  if (!sameCurrentPos) return "overlap";
  if (
    before.orderReference !== after.orderReference ||
    before.poCustomerReference !== after.poCustomerReference ||
    before.deliveryVendorId !== after.deliveryVendorId
  ) return "details";
  return null;
}

/**
 * Generate one 采购订单 per vendor for an order, from its frozen measurements.
 *
 * REFUSES rather than producing a partial document. Every missing Chinese label,
 * every unset vendor, every window without a frozen dimension comes back as a
 * named problem and nothing is written — a blank cell on a cutting instruction
 * does not read as "not applicable" in Shenzhen, it reads as an omission, and
 * somebody fills it in by guessing. That refusal is the feature; see
 * lib/po/build.ts.
 *
 * Regenerating SUPERSEDES the previous documents instead of deleting them. A
 * vendor may already be cutting fabric from one, and "what did we actually send,
 * and when" is the only way to settle an argument about a wrong dimension.
 */
export async function generateOrderPos(
  orderId: string,
): Promise<{ count: number }> {
  const session = await requireRole(["ops", "admin"]);
  const parsedId = parseOrThrow(
    orderIdSchema,
    orderId,
    "That is not a valid order.",
  );
  await assertOrderIdVisible(db, session, parsedId);

  // Passed in rather than read inside the builder, so the row we store, the
  // date on the page and the moment the previous documents stop being current
  // are all the same instant.
  const generatedAt = new Date();

  const order = await db
    .selectFrom("orders")
    .select(["product_line", "mesh_po_enabled"])
    .where("id", "=", parsedId)
    .executeTakeFirst();
  const useMeshPo = order?.product_line === "mesh" && order.mesh_po_enabled === true;

  // Take the mesh generation fingerprint BEFORE loading the rows that are
  // rendered. If an amendment, an overlapping generation, or an edit to the
  // printable order details lands anywhere after this point, the fingerprint
  // re-read under the final order lock cannot match, so a PDF rendered from
  // the old state is never published as current.
  const startingMeshSnapshot = useMeshPo
    ? await meshGenerationSnapshot(db, parsedId)
    : null;

  // PO numbering is manual for now. The loader rejects an unset number rather
  // than silently allocating a random reference.
  let pos: PoDocData[];
  if (useMeshPo) {
    const loaded = await loadMeshPoInput(parsedId, generatedAt);
    if (!loaded.input) throw new Error(refusal(loaded.problems));
    const built = buildMeshPos(loaded.input);
    if (built.problems.length > 0) throw new Error(refusal(built.problems));
    pos = built.pos;
  } else {
    const loaded = await loadPoInput(parsedId, generatedAt);
    if (!loaded.input) throw new Error(refusal(loaded.problems));
    const built = buildPos(loaded.input);
    if (built.problems.length > 0) throw new Error(refusal(built.problems));
    pos = built.pos;
  }
  if (pos.length === 0) {
    throw new Error(
      "There is nothing to put on a purchase order for this order.",
    );
  }

  // Render everything BEFORE anything is stored. A font that will not load or a
  // document that will not paginate should fail with no rows written and no
  // objects orphaned, rather than half-way through a set of three.
  //
  // The id is minted here rather than left to the column default because the
  // storage path contains it, and the row and the object have to agree.
  const documents = await Promise.all(
    pos.map(async (doc) => {
      const id = randomUUID();
      return {
        id,
        vendorId: doc.vendor.id,
        category: doc.category,
        // Snapshot: order_reference stays editable after the order locks, and a
        // document already in Shenzhen cannot be retroactively renamed by
        // somebody tidying up a reference in the CRM. The row has to keep
        // saying what the page says.
        poNumber: doc.poNumber,
        notes: doc.notes,
        path: `pos/${parsedId}/${id}.pdf`,
        bytes: await renderPo(doc),
      };
    }),
  );

  const uploadedPaths: string[] = [];
  // Set only after the transaction callback has completed every write. An
  // error before then is a definite pre-commit failure and the transaction is
  // rolled back; an error after it can be a lost COMMIT acknowledgement, in
  // which case the rows may exist and the storage objects must not be removed.
  let publishCallbackFinished = false;
  try {
    // The user's own session, not the service-role client: the bucket's RLS
    // The service-role client, deliberately, and NOT the user's session.
    //
    // The role `authenticated` holds no grants on any table in `public`, and
    // is_admin()/is_ops() are not SECURITY DEFINER — so any storage policy
    // evaluated as that role dies on "permission denied for table rooms" (the
    // room-photos INSERT policy on storage.objects is permissive and Postgres
    // evaluates it whatever bucket you are writing to) or, past that, on
    // profiles. This was the first code in the app to actually run as
    // `authenticated`, which is why nothing had hit it before.
    //
    // Authorization is not weakened: requireRole(["ops","admin"]) above is the
    // gate, which is how access control actually works in this codebase today.
    // sweepPhotoStorage already reaches for the same client for the same
    // reason. Making RLS real is a separate piece of work — see the note in
    // 202608181300_lock_blocks_delete.ts.
    //
    // These bytes do go through the Next.js process, which the upload rule
    // forbids for photos — but there is no client to upload from. The document
    // is generated on the server and is a couple of pages of vector PDF.
    const supabase = adminClient();
    for (const document of documents) {
      const { error } = await supabase.storage
        .from(PO_BUCKET)
        .upload(document.path, document.bytes, {
          contentType: "application/pdf",
          upsert: false,
        });
      if (error) {
        throw new Error(userMessage(error, "Could not store the purchase order."));
      }
      uploadedPaths.push(document.path);
    }

    // For a flagged mesh order, the order lock is deliberately taken only after
    // rendering and storage: external I/O must never run inside a database lock.
    // Publishing is then serialized with amendments, reverts, reconfirmations,
    // and another generation, and the fingerprint proves the PDFs rendered
    // above still describe the state in the database. Legacy generation keeps
    // its original narrower transaction — the lock and snapshot are mesh-only.
    await db.transaction().execute(async (trx) => {
      if (useMeshPo) {
        const lockedOrder = await trx
          .selectFrom("orders")
          .select(["current_status", "product_line", "mesh_po_enabled"])
          .where("id", "=", parsedId)
          .forUpdate()
          .executeTakeFirst();
        if (!lockedOrder) throw new AuthoredError("That order no longer exists.");

        const stillMeshPo =
          lockedOrder.product_line === "mesh" &&
          lockedOrder.mesh_po_enabled === true;
        if (
          !stillMeshPo ||
          statusIndex(lockedOrder.current_status) < statusIndex("po_ready")
        ) {
          throw new AuthoredError(
            "This mesh order changed while the purchase orders were being generated. Review it in the manufacturing workspace and generate again.",
          );
        }
        if (!startingMeshSnapshot) {
          throw new AuthoredError(
            "This mesh order changed while the purchase orders were being generated. Review it in the manufacturing workspace and generate again.",
          );
        }
        const currentMeshSnapshot = await meshGenerationSnapshot(trx, parsedId);
        const difference = meshSnapshotDifference(
          startingMeshSnapshot,
          currentMeshSnapshot,
        );
        if (difference === "overlap") {
          throw new AuthoredError(
            "Another purchase order generation finished while these were being generated. Refresh, review the current files, and generate again only if they are not the files you expected.",
          );
        }
        if (difference === "measurements") {
          throw new AuthoredError(
            "The frozen mesh measurements changed while the purchase orders were being generated. Review the current measurements and generate again.",
          );
        }
        if (difference === "details") {
          throw new AuthoredError(
            "The PO details changed while the purchase orders were being generated. Refresh and review the order before generating again.",
          );
        }
      }

      // Supersede, never delete. Same instant as the new documents' generated_at,
      // so the record never shows a gap with no document in force.
      await trx
        .updateTable("manufacture_pos")
        .set({ superseded_at: generatedAt })
        .where("order_id", "=", parsedId)
        .where("superseded_at", "is", null)
        .execute();

      await trx
        .insertInto("manufacture_pos")
        .values(
          documents.map((document) => ({
            id: document.id,
            order_id: parsedId,
            vendor_id: document.vendorId,
            category: document.category,
            po_number: document.poNumber,
            storage_path: document.path,
            notes: document.notes,
            generated_at: generatedAt,
            generated_by: session.user.id,
          })),
        )
        .execute();
      publishCallbackFinished = true;
    });
  } catch (e) {
    // Cleanup is safe only for a definite pre-commit failure of THIS flagged
    // mesh attempt. Once the transaction callback has finished, a failure can
    // be a lost commit acknowledgement: the rows may already exist, and removing
    // the objects would orphan the published documents. Non-mesh generation
    // keeps its previous no-cleanup behaviour exactly.
    if (
      useMeshPo &&
      !publishCallbackFinished &&
      uploadedPaths.length > 0
    ) {
      try {
        const { error: cleanupError } = await adminClient().storage
          .from(PO_BUCKET)
          .remove(uploadedPaths);
        if (cleanupError) {
          console.error("purchase-order orphan cleanup failed:", cleanupError.message);
        }
      } catch (cleanupError) {
        console.error(
          "purchase-order orphan cleanup failed:",
          cleanupError instanceof Error ? cleanupError.message : cleanupError,
        );
      }
    }
    if (e instanceof AuthoredError) throw new Error(e.message);
    throw new Error(userMessage(e, "Could not generate the purchase orders."));
  }

  revalidatePath(`/orders/${parsedId}/manufacture`);
  revalidatePath(`/orders/${parsedId}`);
  return { count: documents.length };
}

/** Every reason, in one sentence, so nothing has to be discovered twice. */
function refusal(problems: string[]): string {
  return problems.length > 0
    ? `The purchase orders were not generated. ${problems.join(" ")}`
    : "The purchase orders could not be generated.";
}

/** How the browser should treat the document behind a signed URL. */
const poUrlModeSchema = z.enum(["download", "inline"]);

/**
 * A short-lived signed URL for one generated document.
 *
 * The bucket is private and stays private: this is the only way to reach a
 * document, and it costs a role check every time.
 *
 * `mode` decides the Content-Disposition. "download" saves the file under a
 * name a vendor can read; "inline" lets the browser's own PDF viewer render it,
 * which is what the preview needs — the same bytes, not a second rendering that
 * could disagree with the one the vendor was sent.
 */
export async function getPoDownloadUrl(
  poId: string,
  mode: "download" | "inline" = "download",
): Promise<{ url: string; fileName: string }> {
  const session = await requireRole(["ops", "admin"]);
  const parsedId = parseOrThrow(
    poIdSchema,
    poId,
    "That is not a valid document.",
  );
  const parsedMode = parseOrThrow(
    poUrlModeSchema,
    mode,
    "That is not a way to open a document.",
  );

  const row = await db
    .selectFrom("manufacture_pos")
    .leftJoin("vendors", "vendors.id", "manufacture_pos.vendor_id")
    .innerJoin("orders", "orders.id", "manufacture_pos.order_id")
    .innerJoin("customers", "customers.id", "orders.customer_id")
    .select([
      "manufacture_pos.storage_path as storage_path",
      "manufacture_pos.po_number as po_number",
      "manufacture_pos.category as category",
      "manufacture_pos.order_id as order_id",
      "orders.stage as stage",
      "vendors.name as vendor_name",
      "customers.name as customer_name",
    ])
    .where("manufacture_pos.id", "=", parsedId)
    .executeTakeFirst();
  if (!row || !orderVisibleTo(session, row)) throw new Error("That purchase order no longer exists.");

  // The name's content suffix describes the WHOLE order — every window's
  // day/night/blind flags, not just the subset this document's vendor or
  // category happens to cover — so all of an order's POs sort together.
  const windows = await db
    .selectFrom("windows")
    .innerJoin("rooms", "rooms.id", "windows.room_id")
    .select([
      "windows.day_curtain_type_id as day_curtain_type_id",
      "windows.night_curtain_type_id as night_curtain_type_id",
      "windows.blind_type_id as blind_type_id",
    ])
    .where("rooms.order_id", "=", row.order_id)
    .execute();

  const fileName = poFileName(
    row.po_number,
    row.customer_name,
    row.category,
    row.vendor_name,
    poContentSuffix(windows),
  );

  // Service-role for the same reason as the upload above: the bucket is
  // private, the role guard on this action is the access control, and a
  // session-scoped client cannot evaluate storage policies at all here.
  const supabase = adminClient();
  const { data, error } = await supabase.storage
    .from(PO_BUCKET)
    .createSignedUrl(
      row.storage_path,
      SIGNED_URL_SECONDS,
      parsedMode === "download" ? { download: fileName } : {},
    );
  if (error || !data) {
    throw new Error(userMessage(error, "Could not open that purchase order."));
  }

  return { url: data.signedUrl, fileName };
}
