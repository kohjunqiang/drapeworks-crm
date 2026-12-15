// Zod schemas for Mesh consultations (Phase 11).
//
// Deliberately parallel to validation/order.ts rather than folded into it: a
// mesh panel and a curtain window share no product attributes, so a
// discriminated union would be two disjoint halves. The customer and order-meta
// halves ARE shared and are imported, not duplicated.
//
// product_line appears nowhere in here, by design. Which product line an order
// belongs to is decided by which server action was called — createOrder takes
// the 'curtain' column default, createMeshOrder writes 'mesh'. No schema can
// express it, so no request can change it.
//
// See docs/specs/phase-11-mesh-product-line.md §7.

import { z } from "zod";

import { MESH_BLIND_CHOICES } from "@/lib/orders/mesh-blind-choices";
import { numberRooms, type PoRoom } from "@/lib/po/build";
import { canonicalizePhone } from "@/lib/phone";
import { salutationSchema } from "@/lib/salutation";
import {
  ROOM_TYPE_VALUES,
  customerSchema,
  optionalTypeId,
  orderMetaSchema,
  optionalAppointmentId,
  optionalCustomerId,
  optionalLeadId,
  requireSiteAddressWhenNotDraft,
  requiredSiteAddress,
  consultationEntryFields,
  draftSubmitEntryFields,
} from "./order";

// Mesh travels by sea unless a consultant explicitly selects air. Keep this
// override local to mesh so curtain orders retain their established air default.
const meshOrderMetaSchema = orderMetaSchema.extend({
  freight_mode: z.enum(["air", "sea"]).default("sea"),
});

const MESH_DRAWS = [
  "Single Left",
  "Single Right",
  "Single Top",
  "Single Bottom",
  "Double",
] as const;

export const MESH_DRAW_VALUES = MESH_DRAWS;

export type MeshDraw = (typeof MESH_DRAWS)[number];

export const MESH_OPENING_TYPE_VALUES = ["window", "sliding_door"] as const;
export type MeshOpeningType = (typeof MESH_OPENING_TYPE_VALUES)[number];

/** Only a double draw splits into two leaves. */
export function meshDrawIsDouble(draw: MeshDraw | undefined): boolean {
  return draw === "Double";
}

// Keep dimensions numeric for pricing, while rejecting precision we cannot save.
const optionalMeasurement = z.preprocess(
  (value) => value === "" || value == null ? null : typeof value === "string" ? Number(value) : value,
  z.number().finite().positive().multipleOf(0.01, "Use up to 2 decimal places").nullable(),
);

function optionalChoice<const T extends readonly string[]>(choices: T) {
  return z.enum(choices).or(z.literal("").transform(() => null)).nullish();
}

// Also used by the edit loader to narrow nullable text columns without
// inventing selections for unanswered questions.
export const meshInstallationSchema = z.object({
  top_track_install: optionalChoice(["front", "upward"]),
  bottom_track_install: optionalChoice(["front", "downward"]),
  top_track_concrete: z.boolean().nullish(),
  bottom_track_concrete: z.boolean().nullish(),
  has_support_frame: z.boolean().nullish(),
  frame_top_install: optionalChoice(["front", "upward"]),
  frame_bottom_install: optionalChoice(["front", "downward"]),
  frame_side_install: optionalChoice(["front", "outward"]),
  track_width: optionalChoice(["narrow", "wide"]),
  door_base: optionalChoice(["single", "double"]),
  is_inverted: z.boolean().nullish(),
  blind_code: optionalChoice(MESH_BLIND_CHOICES.map(choice => choice.code)),
});

export type MeshInstallationInput = z.infer<typeof meshInstallationSchema>;

export const meshPanelSchema = meshInstallationSchema.extend({
  position: z.number().int().min(0),
  // Consultant-written window name ("Window 1 (smaller window)") that tells
  // two openings in one room apart. Stored verbatim apart from the trim; blank
  // stores null (meshPanelValues) and every display falls back to "Panel N".
  label: z
    .string()
    .trim()
    .max(200, "Window name must be 200 characters or fewer")
    .optional(),
  category_id: optionalTypeId,
  colour_id: optionalTypeId,
  width_cm: optionalMeasurement,
  height_cm: optionalMeasurement,
  // What the frame is screwed to. The mesh fixes to the window grille; an
  // opening with no window has no grille, so it goes to the wall instead.
  // Defaults to true because that is the overwhelmingly common case, and
  // unlike the measurements there is no meaningful "unset". Never affects
  // price — install is per panel regardless of mount surface.
  has_window: z.boolean().default(true),
  // The opening is set into the wall, so the panel has to fit within it — it
  // may match the measured size exactly but never exceed it. Flags, not
  // measurements: the lengths change nothing, "make it to size, no overhang"
  // does. Neither affects price.
  //
  // Split by axis because they constrain different things. Wall to the LEFT
  // and RIGHT shortens the track by the system's clearance so the panel can be
  // tilted in; wall ABOVE and BELOW constrains the height and leaves the track
  // alone.
  has_inset_horizontal: z.boolean().default(false),
  has_inset_vertical: z.boolean().default(false),
  // What kind of opening the panel covers, and whether it turns a corner.
  // Neither affects price; category draw rules decide whether the combination
  // may be used at all. Defaults keep pre-rule local drafts parseable.
  opening_type: z.enum(MESH_OPENING_TYPE_VALUES).default("window"),
  is_l_shape: z.boolean().default(false),
  draw: z.enum(MESH_DRAWS).optional(),
  // Double draw only. Recorded as two cm measurements rather than a preset
  // ratio so every split is expressible and the factory gets exact numbers.
  //
  // These SHOULD sum to width_cm, but a mismatch is deliberately not a
  // validation error — a consultant must never be blocked on site by a 1 cm
  // discrepancy. The form shows an amber hint; the schema accepts the values.
  //
  // Same measurement rules as width/height: a leaf can fall on a fraction of
  // a centimetre (e.g. 120 + 119.5 across a 239.5 opening), and the DB column
  // is double precision.
  split_left_cm: optionalMeasurement,
  split_right_cm: optionalMeasurement,
  notes: z.string().max(2000).optional(),
});

// The caller gates this check using the saved order flag. Keep the shared
// schemas compatible with legacy orders and check current array positions,
// including draft rooms with no panels or persisted identifiers.
export function meshRoomNameErrors(
  rooms: readonly Pick<PoRoom, "type" | "label">[],
): { path: `rooms.${number}.label`; message: string }[] {
  const roster = rooms.map(({ type, label }, position) => ({
    type, label, position, id: String(position),
  }));
  const { indexes, problems } = numberRooms(roster);
  const names = new Map<string, number>();
  const bedrooms = new Map<number, number>();
  const messages = new Map<number, string>();

  for (const { type, label, id, position } of roster) {
    const key = label.trim().replace(/\s+/g, " ").toLowerCase();
    const first = names.get(key);
    if (!key) {
      messages.set(position, "Enter a room name.");
    } else if (first != null) {
      messages.set(first, `Choose a different room name. Room ${position + 1} uses this name.`);
      messages.set(position, `Choose a different room name. Room ${first + 1} uses this name.`);
    } else {
      names.set(key, position);
    }

    // numberRooms reserves explicit numbers first. Only invalid numbers can
    // remain null with problems, and only explicit claims can collide.
    if (type !== "Bedroom" || !problems.length) continue;
    const number = indexes.get(id);
    if (number == null) {
      messages.set(position, "Use a positive whole bedroom number or rename the room.");
    } else {
      const other = bedrooms.get(number);
      if (other != null) {
        const message = `Bedroom number ${number} is used more than once. Give each bedroom a different number.`;
        messages.set(other, message);
        messages.set(position, message);
      }
      bedrooms.set(number, position);
    }
  }

  return roster.flatMap(({ position }) => {
    const message = messages.get(position);
    return message ? [{ path: `rooms.${position}.label` as const, message }] : [];
  });
}

export const meshRoomSchema = z.object({
  template_room_id: z.string().uuid().optional(),
  type: z.enum(ROOM_TYPE_VALUES),
  label: z.string().min(1, "Required").max(200),
  position: z.number().int().min(0),
  panels: z.array(meshPanelSchema).min(1, "At least one panel"),
});

export const meshOrderCreateSchema = z.object({
  customer: customerSchema,
  order: meshOrderMetaSchema.extend({ site_address: requiredSiteAddress }),
  rooms: z.array(meshRoomSchema).min(1, "Add at least one room"),
  appointment_id: optionalAppointmentId,
  lead_id: optionalLeadId,
  customer_id: optionalCustomerId,
  link_customer_id: optionalCustomerId,
  lead_expected_updated_at: z.coerce.date().optional(),
  ...consultationEntryFields,
});

// Draft variant — mirrors orderDraftSchema: only the customer name is
// required, rooms and panels may be empty.
const customerDraftSchema = z.object({
  name: z.string().min(1, "Customer name is required").max(200),
  salutation: salutationSchema,
  mobile: z
    .string()
    .max(30)
    .optional()
    .transform((v) => (v ? canonicalizePhone(v) ?? v : "")),
  email: z
    .string()
    .max(254)
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
});

const meshDraftRoom = z.object({
  template_room_id: z.string().uuid().optional(),
  type: z.enum(ROOM_TYPE_VALUES),
  label: z.string().min(1).max(200),
  position: z.number().int().min(0),
  panels: z.array(meshPanelSchema),
});

export const meshOrderDraftSchema = z.object({
  customer: customerDraftSchema,
  order: meshOrderMetaSchema,
  rooms: z.array(meshDraftRoom),
  appointment_id: optionalAppointmentId,
  lead_id: optionalLeadId,
  customer_id: optionalCustomerId,
  link_customer_id: optionalCustomerId,
  lead_expected_updated_at: z.coerce.date().optional(),
  ...consultationEntryFields,
});

// Edit variants — rooms and panels carry an optional id so the action can
// upsert existing rows and insert new ones.
//
// NOTE: the optional id enables upsert but does NOT handle removal. Deleting a
// panel in the edit form requires the keep-list reconciliation in
// actions/mesh-orders.ts, matching updateOrder's handling of `windows`.
const optionalUuid = z.string().uuid().optional();

export const meshPanelEditSchema = meshPanelSchema.extend({ id: optionalUuid });

export const meshRoomEditSchema = z.object({
  id: optionalUuid,
  template_room_id: optionalUuid,
  type: z.enum(ROOM_TYPE_VALUES),
  label: z.string().min(1, "Required").max(200),
  position: z.number().int().min(0),
  panels: z.array(meshPanelEditSchema).min(1, "At least one panel"),
});

export const meshOrderEditSchema = z
  .object({
    customer: customerSchema,
    order: meshOrderMetaSchema,
    rooms: z.array(meshRoomEditSchema).min(1, "Add at least one room"),
    link_customer_id: optionalCustomerId,
    lead_expected_updated_at: z.coerce.date().optional(),
    ...draftSubmitEntryFields,
  })
  .superRefine(requireSiteAddressWhenNotDraft);

export type MeshPanelInput = z.infer<typeof meshPanelSchema>;
export type MeshRoomInput = z.infer<typeof meshRoomSchema>;
export type MeshOrderCreateInput = z.infer<typeof meshOrderCreateSchema>;
export type MeshOrderDraftInput = z.infer<typeof meshOrderDraftSchema>;
export type MeshPanelEditInput = z.infer<typeof meshPanelEditSchema>;
export type MeshRoomEditInput = z.infer<typeof meshRoomEditSchema>;
export type MeshOrderEditInput = z.infer<typeof meshOrderEditSchema>;
