"use server";

import "server-only";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import type { Kysely, Transaction } from "kysely";

import {
  applyCustomerContactEdit,
  completeAppointmentForOrder,
  resolveOrderCustomer,
} from "@/lib/actions/order-customer";
import { finaliseDraftJobLead, findSubmittedJob, isSubmissionKeyConflict, loadJobRoomIds, resolveJobLead } from "@/lib/orders/entry";
import { identityRefusal, type CustomerCollisionRefusal } from "@/lib/customers/collision";
import { requireRole } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import type { DB } from "@/lib/db/schema";
import {
  loadActiveMeshSystemBands,
  loadMeshDrawRules,
} from "@/lib/db/mesh-catalogue";
import {
  meshPanelValues,
  type MeshPanelColumnValues,
  type MeshInstallationFlags,
} from "@/lib/orders/mesh-panel-values";
import { meshOpeningTypeOf } from "@/lib/orders/mesh-draw-rules";
import { meshSystemProblems } from "@/lib/orders/mesh-system";
import { isLocked } from "@/lib/status-flow";
import {
  SEQ_PLACEHOLDERS,
  cloneTemplateRoomPhotos,
  collectOrphanPhotoPaths,
  deleteDroppedRooms,
  orderMetaColumns,
  stampQuoteBaseline,
  sweepPhotoStorage,
} from "@/lib/actions/order-shared";
import {
  meshOrderCreateSchema,
  meshOrderDraftSchema,
  meshOrderEditSchema,
  meshRoomNameErrors,
  type MeshDraw,
  type MeshOpeningType,
  type MeshOrderCreateInput,
  type MeshOrderDraftInput,
  type MeshOrderEditInput,
} from "@/lib/validation/mesh";
import { queueZohoSalutationSync, syncZohoSalutation } from "@/lib/zoho/salutation-sync";
import { syncAppointment } from "@/lib/calendar/sync";
import { liveLeadWriteError } from "@/lib/leads/job-band";
import { assertOrderAmountWritesOpen } from "@/lib/payments/amount-write-guard";

// Mesh consultations. Parallel to actions/orders.ts rather than branching
// inside it: the line-item half shares nothing with curtains, while the order
// shell obligations are shared through actions/order-shared.ts.
//
// `product_line: 'mesh'` is written here, in the insert. It appears in no Zod
// schema anywhere, so no request can set or change it.

type Executor = Kysely<DB> | Transaction<DB>;

function assertRoomNames(rooms: MeshOrderDraftInput["rooms"]) {
  const [error] = meshRoomNameErrors(rooms);
  if (error) throw new Error(error.message);
}

// Resolve the submitted category IDs once per transaction. Existing panels
// can still reference archived products, so do not filter on is_active.
async function loadInstallationFlags(
  trx: Transaction<DB>,
  rooms: MeshOrderDraftInput["rooms"],
  enabled: boolean,
): Promise<(categoryId?: string) => MeshInstallationFlags | null> {
  if (!enabled) return () => null;
  const ids = new Set<string>();
  for (const room of rooms) {
    for (const panel of room.panels) {
      if (panel.category_id) ids.add(panel.category_id.toLowerCase());
    }
  }
  if (!ids.size) return () => null;
  const categories = await trx.selectFrom("mesh_categories")
    .select([
      "id", "drill_holes", "allows_support_frame", "allows_track_choice",
      "allows_door_choice", "allows_invert", "po_requires_blind_choice",
    ])
    .where("id", "in", [...ids])
    .execute();
  const flags = new Map(categories.map(category => [category.id, category]));
  return categoryId => categoryId ? (flags.get(categoryId.toLowerCase()) ?? null) : null;
}

type BuildablePanel = {
  category_id?: string | null;
  width_cm: number | null;
  draw?: MeshDraw;
  split_left_cm?: number | null;
  split_right_cm?: number | null;
  opening_type?: MeshOpeningType | null;
  is_l_shape?: boolean | null;
  draw_rules_exempt?: boolean | null;
};

/**
 * Reject any panel the category rules or the track-system matrix block.
 *
 * This cannot live in the Zod schema: resolution needs catalogue state the
 * schema has no access to. The form performs the same check for immediate
 * feedback, but the form is not the only writer and this is the guarantee.
 *
 * Deliberately blocking, unlike every other mesh check. An unpriced panel is a
 * quote that needs attention; an unbuildable or prohibited one is an order the
 * factory cannot fulfil, and it must not be possible to place. Drafts skip the
 * check entirely — a half-measured panel is the normal state of a draft.
 */
async function assertBuildable(
  rooms: { panels: BuildablePanel[] }[],
  executor: Executor = db,
): Promise<void> {
  // Sequential on purpose: inside a transaction both queries share one pg
  // client, and concurrent use of that client is not safe.
  const bands = await loadActiveMeshSystemBands(executor);
  const rules = await loadMeshDrawRules(executor);
  const problems = meshSystemProblems(
    rooms.map((r) => ({
      panels: r.panels.map((p) => ({
        categoryId: p.category_id ?? null,
        widthCm: p.width_cm,
        draw: p.draw,
        splitLeftCm: p.split_left_cm ?? null,
        splitRightCm: p.split_right_cm ?? null,
        openingType: p.opening_type ?? "window",
        isLShape: p.is_l_shape ?? false,
        exempt: p.draw_rules_exempt ?? false,
      })),
    })),
    bands,
    rules,
  );

  if (problems.length > 0) {
    throw new Error(problems[0].message);
  }
}

type SavedPanelRuleRow = {
  id: string;
  position: number;
  category_id: string | null;
  width_cm: number | null;
  draw: MeshDraw | null;
  split_left_cm: number | null;
  split_right_cm: number | null;
  opening_type: string;
  is_l_shape: boolean;
  draw_rules_exempt: boolean;
};

const RULE_SHAPE_FIELDS = [
  "category_id",
  "width_cm",
  "draw",
  "split_left_cm",
  "split_right_cm",
  "opening_type",
  "is_l_shape",
] as const;

function savedPanelValues(
  saved: SavedPanelRuleRow,
): MeshPanelColumnValues {
  return meshPanelValues(
    {
      category_id: saved.category_id ?? undefined,
      width_cm: saved.width_cm,
      draw: saved.draw ?? undefined,
      split_left_cm: saved.split_left_cm,
      split_right_cm: saved.split_right_cm,
      opening_type: meshOpeningTypeOf(saved.opening_type),
      is_l_shape: saved.is_l_shape,
    },
    saved.position,
    null,
  );
}

/**
 * Grandfathering is panel-specific and shape-specific. The normalised mapping
 * is compared rather than the request object so absent fields, stale splits on
 * a non-double draw and database defaults cannot look like meaningful edits.
 */
function savedExemptionStillApplies(
  panel: MeshOrderEditInput["rooms"][number]["panels"][number],
  saved: SavedPanelRuleRow | undefined,
): boolean {
  if (!panel.id || !saved || saved.draw_rules_exempt !== true) return false;
  const incoming = meshPanelValues(panel, panel.position, null);
  const existing = savedPanelValues(saved);
  return RULE_SHAPE_FIELDS.every(
    (field) => incoming[field] === existing[field],
  );
}

export async function createMeshOrder(input: unknown, returnRoomIds = false): Promise<{ orderId: string; roomIds: string[] } | CustomerCollisionRefusal> {
  const session = await requireRole(["consultant", "admin"]);
  const parsed: MeshOrderCreateInput = meshOrderCreateSchema.parse(input);
  // Phase 18 §C: a repeated submit (same form mount) returns the first job.
  const repeated = await findSubmittedJob(db, parsed.submission_key);
  if (repeated) {
    if (returnRoomIds) return { orderId: repeated, roomIds: (await loadJobRoomIds(db, repeated, "mesh")).roomIds };
    redirect(`/orders/${repeated}`);
  }
  assertRoomNames(parsed.rooms);
  await assertBuildable(parsed.rooms);

  const copiedPhotoPaths: string[] = [];
  let orderId: string;
  let customerIdForSync: string | null = null;
  const resyncAppointmentIds: string[] = [];
  const roomIds: string[] = [];
  try {
    orderId = await db.transaction().execute(async (trx) => {
    const flagsFor = await loadInstallationFlags(trx, parsed.rooms, true);
    const customer = await resolveOrderCustomer(
      trx,
      parsed.appointment_id,
      parsed.lead_id,
      parsed.customer,
      session.user.id,
      parsed.customer_id,
      {
        linkCustomerId: parsed.link_customer_id,
        leadExpectedUpdatedAt: parsed.lead_expected_updated_at,
        actorRole: session.profile.role === "admin" ? "admin" : "consultant",
      },
    );
    customerIdForSync = customer.customerId;
    resyncAppointmentIds.push(...customer.resyncAppointmentIds);
    // Phase 18 §C: the job joins the customer's lead (its current enquiry),
    // or the action refuses with an offer (Reopen, Add / New, same line).
    const jobLeadId = await resolveJobLead(trx, {
      customerId: customer.customerId,
      leadId: customer.leadId,
      userId: session.user.id,
      customerName: parsed.customer.name,
      mobile: parsed.customer.mobile?.trim() ? parsed.customer.mobile : null,
      enquiryChoice: parsed.enquiry_choice ?? null,
      leadSource: parsed.lead_source ?? null,
      productLine: "mesh",
      isDraft: parsed.order.is_draft,
      confirmSameLine: parsed.confirm_same_line,
    });

    const order = await trx
      .insertInto("orders")
      .values({
        customer_id: customer.customerId,
        appointment_id: customer.appointmentId,
        lead_id: jobLeadId,
        submission_key: parsed.submission_key ?? null,
        consultant_id: session.user.id,
        product_line: "mesh",
        mesh_po_enabled: true,
        ...orderMetaColumns(parsed.order),
        ...SEQ_PLACEHOLDERS,
      })
      .returning(["id", "display_id"])
      .executeTakeFirstOrThrow();

    for (let r = 0; r < parsed.rooms.length; r++) {
      const room = parsed.rooms[r];
      const insertedRoom = await trx
        .insertInto("rooms")
        .values({
          order_id: order.id,
          type: room.type,
          label: room.label,
          position: r,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      roomIds.push(insertedRoom.id);

      for (let p = 0; p < room.panels.length; p++) {
        await trx
          .insertInto("mesh_panels")
          .values({
            room_id: insertedRoom.id,
            ...meshPanelValues(
              room.panels[p], p, flagsFor(room.panels[p].category_id),
            ),
          })
          .execute();
      }

      if (room.template_room_id) {
        await cloneTemplateRoomPhotos(trx, {
          sourceRoomId: room.template_room_id,
          targetRoomId: insertedRoom.id,
          targetOrderId: order.id,
          customerId: customer.customerId,
          productLine: "mesh",
          uploadedBy: session.user.id,
          copiedPaths: copiedPhotoPaths,
        });
      }
    }

    // Seeds the status timeline. Without it the order detail page shows an
    // empty history.
    await trx
      .insertInto("order_status_events")
      .values({
        order_id: order.id,
        status: "order_recorded",
        note: "Mesh order created from consultation",
        created_by: session.user.id,
      })
      .execute();

    if (!parsed.order.is_draft) {
      await completeAppointmentForOrder(
        trx,
        customer.appointmentId,
        customer.leadId,
        session.user.id,
      );
    }

      return order.id;
    });
  } catch (error) {
    await sweepPhotoStorage(copiedPhotoPaths, "createMeshOrder template rollback");
    const refusal = identityRefusal(error);
    if (refusal) return refusal;
    const liveLead = liveLeadWriteError(error);
    if (liveLead) return { refused: true, error: liveLead, collision: null };
    if (isSubmissionKeyConflict(error)) {
      const first = await findSubmittedJob(db, parsed.submission_key);
      if (first) {
        if (returnRoomIds) return { orderId: first, roomIds: (await loadJobRoomIds(db, first, "mesh")).roomIds };
        redirect(`/orders/${first}`);
      }
    }
    throw error;
  }

  await stampQuoteBaseline(orderId);
  for (const appointmentId of [...new Set(resyncAppointmentIds)]) await syncAppointment(appointmentId);

  if (customerIdForSync) {
    await syncZohoSalutation(customerIdForSync);
  }

  revalidatePath("/orders");
  if (returnRoomIds) return { orderId, roomIds };
  redirect(`/orders/${orderId}`);
}

export async function updateMeshOrder(
  orderId: string,
  input: unknown,
  returnRoomIds = false,
): Promise<{ roomIds: string[] } | CustomerCollisionRefusal> {
  if (typeof orderId !== "string" || orderId.length === 0) {
    throw new Error("Invalid order id");
  }

  const session = await requireRole(["consultant", "admin"]);
  const parsed: MeshOrderEditInput = meshOrderEditSchema.parse(input);

  const orphanStoragePaths: string[] = [];
  const resyncAppointmentIds: string[] = [];

  let customerIdForSync: string | null = null;
  let roomIds: string[];
  try {
  roomIds = await db.transaction().execute(async (trx) => {
    const order = await trx
      .selectFrom("orders")
      .select([
        "id",
        "customer_id",
        "consultant_id",
        "product_line",
        "mesh_po_enabled",
        "current_status",
        "is_draft",
        "appointment_id",
        "lead_id",
      ])
      .where("id", "=", orderId)
      .forUpdate()
      .executeTakeFirst();
    if (!order) throw new Error("Order not found");
    if (order.product_line !== "mesh") {
      throw new Error("Not a mesh order");
    }

    const isOwner = order.consultant_id === session.user.id;
    const isAdmin = session.profile.role === "admin";
    if (!isOwner && !isAdmin) throw new Error("Forbidden");

    customerIdForSync = order.customer_id;

    if (isLocked(order.current_status)) {
      throw new Error(
        "This order is locked — it has been sent to the vendor. Ask an admin to amend the manufacturing measurements instead.",
      );
    }

    await assertOrderAmountWritesOpen(trx, orderId, {
      priceQuotedCents: parsed.order.price_quoted_cents,
      depositCents: parsed.order.deposit_cents,
    });

    if (order.mesh_po_enabled) assertRoomNames(parsed.rooms);
    const flagsFor = await loadInstallationFlags(trx, parsed.rooms, order.mesh_po_enabled);

    // Grandfathering is evaluated under the order lock, before any row is
    // rewritten. A panel keeps its exemption only while every rule-relevant
    // field is unchanged; a copied, new or unknown panel never inherits it.
    const savedPanels = await trx
      .selectFrom("mesh_panels")
      .innerJoin("rooms", "rooms.id", "mesh_panels.room_id")
      .select([
        "mesh_panels.id as id",
        "mesh_panels.position as position",
        "mesh_panels.category_id as category_id",
        "mesh_panels.width_cm as width_cm",
        "mesh_panels.draw as draw",
        "mesh_panels.split_left_cm as split_left_cm",
        "mesh_panels.split_right_cm as split_right_cm",
        "mesh_panels.opening_type as opening_type",
        "mesh_panels.is_l_shape as is_l_shape",
        "mesh_panels.draw_rules_exempt as draw_rules_exempt",
      ])
      .where("rooms.order_id", "=", orderId)
      .execute();
    const savedPanelById = new Map(savedPanels.map((panel) => [panel.id, panel]));
    const exemptionByPanel = new Map<
      MeshOrderEditInput["rooms"][number]["panels"][number],
      boolean
    >();
    for (const room of parsed.rooms) {
      for (const panel of room.panels) {
        exemptionByPanel.set(
          panel,
          savedExemptionStillApplies(
            panel,
            panel.id ? savedPanelById.get(panel.id) : undefined,
          ),
        );
      }
    }
    const roomsForRuleCheck = parsed.rooms.map((room) => ({
      panels: room.panels.map((panel) => ({
        ...panel,
        draw_rules_exempt: exemptionByPanel.get(panel) ?? false,
      })),
    }));
    // A payload cannot talk a submitted order back into the draft bypass:
    // the check is skipped only while the locked, saved row is still a draft
    // AND this save keeps it one. Submitting that draft — or saving anything
    // over a non-draft — gets the full blocking rules.
    if (!(order.is_draft === true && parsed.order.is_draft === true)) {
      await assertBuildable(roomsForRuleCheck, trx);
    }

    // Payload ids are untrusted and RLS is not enforced, so verify ownership before any write.
    const ownedRooms = await trx
      .selectFrom("rooms")
      .select("id")
      .where("order_id", "=", orderId)
      .execute();
    const ownedPanels = await trx
      .selectFrom("mesh_panels")
      .innerJoin("rooms", "rooms.id", "mesh_panels.room_id")
      .select("mesh_panels.id as id")
      .where("rooms.order_id", "=", orderId)
      .execute();
    const ownedRoomIds = new Set(ownedRooms.map((room) => room.id));
    const ownedPanelIds = new Set(ownedPanels.map((panel) => panel.id));
    for (const room of parsed.rooms) {
      if (room.id && !ownedRoomIds.has(room.id)) {
        throw new Error("Room does not belong to this order");
      }
      for (const panel of room.panels) {
        if (panel.id && !ownedPanelIds.has(panel.id)) {
          throw new Error("Panel does not belong to this order");
        }
      }
    }

    // Explicit contact edit through the order form: a mobile that belongs to
    // another customer is a collision (Link or ask an admin), never a silent
    // overwrite. Refusals roll the transaction back and return readably.
    const edited = await applyCustomerContactEdit(trx, {
      customerId: order.customer_id,
      leadId: order.lead_id,
      customer: parsed.customer,
      salutation: parsed.customer.salutation?.trim() || null,
      userId: session.user.id,
      options: {
        linkCustomerId: parsed.link_customer_id,
        leadExpectedUpdatedAt: parsed.lead_expected_updated_at,
        actorRole: isAdmin ? "admin" : "consultant",
      },
    });
    const effectiveCustomerId = edited.customerId;
    customerIdForSync = effectiveCustomerId;
    resyncAppointmentIds.push(...edited.resyncAppointmentIds);

    // Queue the title push atomically with the save — the post-commit sync
    // then confirms or leaves this marker visible for retry.
    if (edited.nameOrSalutationChanged) {
      await queueZohoSalutationSync(trx, effectiveCustomerId, parsed.customer.salutation?.trim() || null);
    }

    // E-S2: submitting a draft joins the lead's current enquiry — or refuses
    // with the Reopen / Add-or-New / second-quote offer (form keeps its input).
    if (order.is_draft && !parsed.order.is_draft) {
      const linked = await trx.selectFrom("orders").select("lead_id").where("id", "=", orderId).executeTakeFirstOrThrow();
      await finaliseDraftJobLead(trx, orderId, {
        customerId: effectiveCustomerId,
        leadId: linked.lead_id,
        userId: session.user.id,
        customerName: parsed.customer.name,
        mobile: parsed.customer.mobile?.trim() ? parsed.customer.mobile : null,
        enquiryChoice: parsed.enquiry_choice ?? null,
        productLine: "mesh",
        confirmSameLine: parsed.confirm_same_line,
      });
    }

    // product_line is deliberately absent — an order's product line is
    // immutable, and no edit schema can express it.
    await trx
      .updateTable("orders")
      .set(orderMetaColumns(parsed.order))
      .where("id", "=", orderId)
      .execute();

    const keepRoomIds: string[] = [];

    for (let r = 0; r < parsed.rooms.length; r++) {
      const room = parsed.rooms[r];
      let roomId = room.id;

      if (roomId) {
        await trx
          .updateTable("rooms")
          .set({ type: room.type, label: room.label, position: r })
          .where("id", "=", roomId)
          .where("order_id", "=", orderId)
          .execute();
      } else {
        const inserted = await trx
          .insertInto("rooms")
          .values({
            order_id: orderId,
            type: room.type,
            label: room.label,
            position: r,
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        roomId = inserted.id;
      }
      keepRoomIds.push(roomId);

      const keepPanelIds: string[] = [];

      for (let p = 0; p < room.panels.length; p++) {
        const panel = room.panels[p];
        const values = meshPanelValues(
          {
            ...panel,
            draw_rules_exempt: exemptionByPanel.get(panel) ?? false,
          },
          p,
          flagsFor(panel.category_id),
        );

        if (panel.id) {
          await trx
            .updateTable("mesh_panels")
            .set(values)
            .where("id", "=", room.panels[p].id!)
            .where("room_id", "=", roomId)
            .execute();
          keepPanelIds.push(room.panels[p].id!);
        } else {
          const inserted = await trx
            .insertInto("mesh_panels")
            .values({ room_id: roomId, ...values })
            .returning("id")
            .executeTakeFirstOrThrow();
          keepPanelIds.push(inserted.id);
        }
      }

      // Reconciliation, not just upsert: a panel the consultant removed in the
      // form has no id in the payload, so without this delete the row survives
      // and the order keeps quoting AND installing a panel that isn't there.
      let delPanels = trx
        .deleteFrom("mesh_panels")
        .where("room_id", "=", roomId);
      if (keepPanelIds.length > 0) {
        delPanels = delPanels.where("id", "not in", keepPanelIds);
      }
      await delPanels.execute();
    }

    // Capture photo paths BEFORE the room cascade fires; sweep after commit.
    orphanStoragePaths.push(
      ...(await collectOrphanPhotoPaths(trx, orderId, keepRoomIds)),
    );
    await deleteDroppedRooms(trx, orderId, keepRoomIds);

    if (order.is_draft && !parsed.order.is_draft) {
      await completeAppointmentForOrder(
        trx,
        order.appointment_id,
        order.lead_id,
        session.user.id,
      );
    }

    return keepRoomIds;
  });
  } catch (error) {
    const refusal = identityRefusal(error);
    if (refusal) return refusal;
    throw error;
  }

  await sweepPhotoStorage(orphanStoragePaths, "updateMeshOrder");
  await stampQuoteBaseline(orderId);
  for (const appointmentId of [...new Set(resyncAppointmentIds)]) await syncAppointment(appointmentId);

  if (customerIdForSync) {
    await syncZohoSalutation(customerIdForSync);
  }

  revalidatePath(`/orders/${orderId}`);
  revalidatePath(`/orders/${orderId}/edit`);
  revalidatePath("/orders");

  if (returnRoomIds !== true) redirect(`/orders/${orderId}`);
  return { roomIds };
}

// Saves a partially-filled mesh consultation. Only customer.name is required;
// rooms and panels can be empty.
export async function createMeshOrderDraft(input: unknown, returnRoomIds = false): Promise<{ orderId: string; roomIds: string[] } | CustomerCollisionRefusal> {
  const session = await requireRole(["consultant", "admin"]);
  const parsed: MeshOrderDraftInput = meshOrderDraftSchema.parse(input);
  // Phase 18 §C: a repeated submit (same form mount) returns the first job.
  const repeated = await findSubmittedJob(db, parsed.submission_key);
  if (repeated) {
    if (returnRoomIds) return { orderId: repeated, roomIds: (await loadJobRoomIds(db, repeated, "mesh")).roomIds };
    redirect(`/orders/${repeated}`);
  }
  assertRoomNames(parsed.rooms);

  const copiedPhotoPaths: string[] = [];
  let orderId: string;
  let customerIdForSync: string | null = null;
  const resyncAppointmentIds: string[] = [];
  const roomIds: string[] = [];
  try {
    orderId = await db.transaction().execute(async (trx) => {
    const flagsFor = await loadInstallationFlags(trx, parsed.rooms, true);
    const customer = await resolveOrderCustomer(
      trx,
      parsed.appointment_id,
      parsed.lead_id,
      parsed.customer,
      session.user.id,
      parsed.customer_id,
      {
        linkCustomerId: parsed.link_customer_id,
        leadExpectedUpdatedAt: parsed.lead_expected_updated_at,
        actorRole: session.profile.role === "admin" ? "admin" : "consultant",
      },
    );
    customerIdForSync = customer.customerId;
    resyncAppointmentIds.push(...customer.resyncAppointmentIds);
    // Phase 18 §C: the job joins the customer's lead (its current enquiry),
    // or the action refuses with an offer (Reopen, Add / New, same line).
    const jobLeadId = await resolveJobLead(trx, {
      customerId: customer.customerId,
      leadId: customer.leadId,
      userId: session.user.id,
      customerName: parsed.customer.name,
      mobile: parsed.customer.mobile?.trim() ? parsed.customer.mobile : null,
      enquiryChoice: parsed.enquiry_choice ?? null,
      leadSource: parsed.lead_source ?? null,
      productLine: "mesh",
      isDraft: true,
      confirmSameLine: parsed.confirm_same_line,
    });

    const order = await trx
      .insertInto("orders")
      .values({
        customer_id: customer.customerId,
        appointment_id: customer.appointmentId,
        lead_id: jobLeadId,
        submission_key: parsed.submission_key ?? null,
        consultant_id: session.user.id,
        product_line: "mesh",
        mesh_po_enabled: true,
        ...orderMetaColumns({ ...parsed.order, is_draft: true }),
        ...SEQ_PLACEHOLDERS,
      })
      .returning(["id", "display_id"])
      .executeTakeFirstOrThrow();

    for (let r = 0; r < parsed.rooms.length; r++) {
      const room = parsed.rooms[r];
      const insertedRoom = await trx
        .insertInto("rooms")
        .values({
          order_id: order.id,
          type: room.type,
          label: room.label,
          position: r,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      roomIds.push(insertedRoom.id);

      for (let p = 0; p < room.panels.length; p++) {
        await trx
          .insertInto("mesh_panels")
          .values({
            room_id: insertedRoom.id,
            ...meshPanelValues(
              room.panels[p], p, flagsFor(room.panels[p].category_id),
            ),
          })
          .execute();
      }

      if (room.template_room_id) {
        await cloneTemplateRoomPhotos(trx, {
          sourceRoomId: room.template_room_id,
          targetRoomId: insertedRoom.id,
          targetOrderId: order.id,
          customerId: customer.customerId,
          productLine: "mesh",
          uploadedBy: session.user.id,
          copiedPaths: copiedPhotoPaths,
        });
      }
    }

    await trx
      .insertInto("order_status_events")
      .values({
        order_id: order.id,
        status: "order_recorded",
        note: "Mesh draft created from consultation",
        created_by: session.user.id,
      })
      .execute();

      return order.id;
    });
  } catch (error) {
    await sweepPhotoStorage(copiedPhotoPaths, "createMeshOrderDraft template rollback");
    const refusal = identityRefusal(error);
    if (refusal) return refusal;
    const liveLead = liveLeadWriteError(error);
    if (liveLead) return { refused: true, error: liveLead, collision: null };
    if (isSubmissionKeyConflict(error)) {
      const first = await findSubmittedJob(db, parsed.submission_key);
      if (first) {
        if (returnRoomIds) return { orderId: first, roomIds: (await loadJobRoomIds(db, first, "mesh")).roomIds };
        redirect(`/orders/${first}`);
      }
    }
    throw error;
  }

  await stampQuoteBaseline(orderId);
  for (const appointmentId of [...new Set(resyncAppointmentIds)]) await syncAppointment(appointmentId);

  if (customerIdForSync) {
    await syncZohoSalutation(customerIdForSync);
  }

  revalidatePath("/orders");
  if (returnRoomIds) return { orderId, roomIds };
  redirect(`/orders/${orderId}`);
}
