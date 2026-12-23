import "server-only";

import { effectiveBlindGroupKey } from "@/lib/curtain-types/group-key";
import {
  CURTAIN_HEIGHT_PREFERENCES,
  type CurtainHeightPreference,
} from "@/lib/curtain-height-preference";
import { db } from "@/lib/db/kysely";
import { signRoomPhotoUrls, signWindowPhotoUrls } from "@/lib/db/photos";
import { loadWindowAddonIds } from "@/lib/db/window-addons";
import type { UploaderPhoto } from "@/components/orders/photo-uploader";
import { meshOpeningTypeOf } from "@/lib/orders/mesh-draw-rules";
import type { MeshOrderEditInput } from "@/lib/validation/mesh";
import { isToiletRoom, type OrderEditInput } from "@/lib/validation/order";

import { PRE_DEPOSIT_ORDER_STATUSES } from "./consultation-selection";

type TemplateResult<T> = {
  sourceDisplayId: string;
  defaults: T;
  roomPhotos: Record<string, UploaderPhoto[]>;
  /** Keyed by the SOURCE window id — the form reads it via template_window_id. */
  windowPhotos: Record<string, UploaderPhoto[]>;
};

async function loadTemplatePhotos(roomIds: string[]) {
  if (roomIds.length === 0) return {};
  const photos = await db
    .selectFrom("room_photos")
    .select(["id", "room_id", "storage_path", "original_name"])
    .where("room_id", "in", roomIds)
    .orderBy("position", "asc")
    .orderBy("created_at", "asc")
    .execute();
  const signed = await signRoomPhotoUrls(photos.map((photo) => photo.storage_path));
  const byRoom: Record<string, UploaderPhoto[]> = {};
  for (const photo of photos) {
    const signedUrl = signed.get(photo.storage_path);
    if (!signedUrl) continue;
    byRoom[photo.room_id] = [
      ...(byRoom[photo.room_id] ?? []),
      { id: photo.id, signedUrl, originalName: photo.original_name },
    ];
  }
  return byRoom;
}

async function loadTemplateWindowPhotos(windowIds: string[]) {
  if (windowIds.length === 0) return {};
  const photos = await db
    .selectFrom("window_photos")
    .select(["id", "window_id", "storage_path", "original_name"])
    .where("window_id", "in", windowIds)
    .orderBy("position", "asc")
    .orderBy("created_at", "asc")
    .execute();
  const signed = await signWindowPhotoUrls(
    photos.map((photo) => photo.storage_path),
  );
  const byWindow: Record<string, UploaderPhoto[]> = {};
  for (const photo of photos) {
    const signedUrl = signed.get(photo.storage_path);
    if (!signedUrl) continue;
    byWindow[photo.window_id] = [
      ...(byWindow[photo.window_id] ?? []),
      { id: photo.id, signedUrl, originalName: photo.original_name },
    ];
  }
  return byWindow;
}

async function loadTemplateOrder(
  customerId: string,
  productLine: "curtain" | "mesh",
) {
  return db
    .selectFrom("orders")
    .innerJoin("customers", "customers.id", "orders.customer_id")
    .select([
      "orders.id",
      "orders.display_id",
      "orders.property_type",
      "orders.development",
      "orders.site_address",
      "orders.unit_type",
      "orders.move_in_date",
      "orders.general_notes",
      "orders.freight_mode",
      "orders.channel",
      "orders.extra_install_sgd_cents",
      "customers.name as customer_name",
      "customers.salutation as customer_salutation",
      "customers.mobile as customer_mobile",
      "customers.email as customer_email",
    ])
    .where("orders.customer_id", "=", customerId)
    .where("orders.product_line", "=", productLine)
    // Measurements copy forward only from a consultation still awaiting
    // deposit. A paid order's rooms belong to a committed job; cloning them
    // would misquote the new site. A newer paid order therefore never eclipses
    // an older unpaid one of the same product.
    .where("orders.current_status", "in", PRE_DEPOSIT_ORDER_STATUSES)
    .where("orders.is_draft", "=", false)
    .orderBy("orders.updated_at", "desc")
    .executeTakeFirst();
}

function toDateInput(value: Date | string | null): string {
  if (!value) return "";
  return new Date(value).toISOString().slice(0, 10);
}

function orderDefaults(
  order: NonNullable<Awaited<ReturnType<typeof loadTemplateOrder>>>,
): OrderEditInput["order"] {
  return {
    property_type: order.property_type ?? undefined,
    development: order.development ?? "",
    site_address: order.site_address ?? "",
    unit_type: order.unit_type ?? "",
    move_in_date: toDateInput(order.move_in_date),
    // A repeat quote is a new commercial decision. Let the live calculator
    // derive its current price and deposit instead of copying old money.
    price_quoted_cents: 0,
    deposit_cents: 0,
    general_notes: order.general_notes ?? "",
    is_draft: false,
    freight_mode: order.freight_mode,
    channel: order.channel,
    extra_install_cents: order.extra_install_sgd_cents,
    discount_bps: 0,
    promo_label: undefined,
    curtain_package_id: "",
    curtain_package_tier: "essential",
    curtain_package_single_layer: "night",
  };
}

export async function loadCurtainOrderTemplate(
  customerId: string,
): Promise<TemplateResult<OrderEditInput> | undefined> {
  const order = await loadTemplateOrder(customerId, "curtain");
  if (!order) return undefined;

  const rooms = await db
    .selectFrom("rooms")
    .select(["id", "type", "label"])
    .where("order_id", "=", order.id)
    .orderBy("position", "asc")
    .execute();
  const roomIds = rooms.map((room) => room.id);
  const windows = roomIds.length === 0
    ? []
    : await db
        .selectFrom("windows")
        // The copied window's series picker state derives from the persisted
        // products — the series ids are joined, not stored on the window.
        .leftJoin(
          "curtain_types as day_type",
          "day_type.id",
          "windows.day_curtain_type_id",
        )
        .leftJoin(
          "curtain_types as night_type",
          "night_type.id",
          "windows.night_curtain_type_id",
        )
        .leftJoin(
          "curtain_types as blind_type",
          "blind_type.id",
          "windows.blind_type_id",
        )
        .select([
          "windows.id",
          "windows.room_id",
          "windows.label",
          "windows.track_only",
          "windows.track_kind",
          "windows.width_cm",
          "windows.height_cm",
          "windows.notes",
          "windows.side_installation",
          "windows.no_installation",
          "windows.overlap_tracks_attachment",
          "windows.day_track_required",
          "windows.night_track_required",
          "windows.day_curtain_type_id",
          "windows.night_curtain_type_id",
          "windows.blind_type_id",
          "windows.curtain_height_preference",
          "windows.draw",
          "windows.split_left_cm",
          "windows.split_right_cm",
          "windows.combo_id",
          "day_type.series_id as day_series_id",
          "night_type.series_id as night_series_id",
          "day_type.catalogue_group_key as day_group_key",
          "night_type.catalogue_group_key as night_group_key",
          "blind_type.series_id as blind_pricing_series_id",
          "blind_type.catalogue_group_key as blind_catalogue_group_key",
        ])
        .where("room_id", "in", roomIds)
        .orderBy("position", "asc")
        .execute();
  const windowsByRoom = new Map<string, typeof windows>();
  for (const window of windows) {
    windowsByRoom.set(window.room_id, [
      ...(windowsByRoom.get(window.room_id) ?? []),
      window,
    ]);
  }
  const addonIdsByWindow = await loadWindowAddonIds(
    windows.map((window) => window.id),
  );
  const [roomPhotos, windowPhotos] = await Promise.all([
    loadTemplatePhotos(roomIds),
    loadTemplateWindowPhotos(windows.map((window) => window.id)),
  ]);

  return {
    sourceDisplayId: order.display_id,
    roomPhotos,
    windowPhotos,
    defaults: {
      customer: {
        name: order.customer_name,
        salutation: order.customer_salutation ?? "",
        mobile: order.customer_mobile ?? "",
        email: order.customer_email ?? "",
      },
      order: orderDefaults(order),
      rooms: rooms.map((room, roomIndex) => ({
        template_room_id: room.id,
        type: room.type,
        label: room.label,
        position: roomIndex,
        windows: (windowsByRoom.get(room.id) ?? []).map((window, windowIndex) => {
          // Track-only copies as track-only, even in a toilet room — the
          // schema allows it there and the alternative (a blind with no
          // covering cost) misstates what was quoted.
          if (window.track_only) {
            return {
              variant: "track" as const,
              position: windowIndex,
              no_installation: false as const,
              template_window_id: window.id,
              label: window.label ?? "",
              track_kind:
                window.track_kind === "double"
                  ? ("double" as const)
                  : ("single" as const),
              width_cm: window.width_cm ?? null,
              height_cm: window.height_cm ?? null,
              notes: window.notes ?? "",
              side_installation: window.side_installation,
              overlap_tracks_attachment: window.overlap_tracks_attachment,
              addon_ids: addonIdsByWindow.get(window.id) ?? [],
            };
          }
          if (window.blind_type_id || isToiletRoom(room.type)) {
            return {
              variant: "blind" as const,
              position: windowIndex,
              template_window_id: window.id,
              label: window.label ?? "",
              blind_type_id: window.blind_type_id ?? "",
              blind_series_key:
                effectiveBlindGroupKey(
                  window.blind_catalogue_group_key,
                  window.blind_pricing_series_id,
                ) ?? "",
              draw: window.draw === "Double" ? undefined : (window.draw ?? undefined),
              width_cm: window.width_cm ?? null,
              height_cm: window.height_cm ?? null,
              notes: window.notes ?? "",
              side_installation: window.side_installation,
              no_installation: window.no_installation,
              addon_ids: addonIdsByWindow.get(window.id) ?? [],
            };
          }
          return {
            variant: "regular" as const,
            position: windowIndex,
            template_window_id: window.id,
            label: window.label ?? "",
            day_curtain_type_id: window.day_curtain_type_id ?? "",
            night_curtain_type_id: window.night_curtain_type_id ?? "",
            day_series_id: window.day_group_key ?? window.day_series_id ?? "",
            night_series_id: window.night_group_key ?? window.night_series_id ?? "",
            draw: window.draw ?? "Double",
            split_left_cm: window.split_left_cm ?? null,
            split_right_cm: window.split_right_cm ?? null,
            width_cm: window.width_cm ?? null,
            height_cm: window.height_cm ?? null,
            notes: window.notes ?? "",
            side_installation: window.side_installation,
            no_installation: window.no_installation,
            overlap_tracks_attachment: window.overlap_tracks_attachment,
            day_track_required: window.day_track_required,
            night_track_required: window.night_track_required,
            // Any stored value outside the current enum degrades to null —
            // "no saved drop, use the configured allowance" — instead of
            // failing the copied consultation.
            curtain_height_preference: (
              CURTAIN_HEIGHT_PREFERENCES as readonly string[]
            ).includes(window.curtain_height_preference ?? "")
              ? (window.curtain_height_preference as CurtainHeightPreference)
              : null,
            combo_id: window.combo_id ?? "",
            addon_ids: addonIdsByWindow.get(window.id) ?? [],
          };
        }),
      })),
    },
  };
}

export async function loadMeshOrderTemplate(
  customerId: string,
): Promise<TemplateResult<MeshOrderEditInput> | undefined> {
  const order = await loadTemplateOrder(customerId, "mesh");
  if (!order) return undefined;

  const rooms = await db
    .selectFrom("rooms")
    .select(["id", "type", "label"])
    .where("order_id", "=", order.id)
    .orderBy("position", "asc")
    .execute();
  const roomIds = rooms.map((room) => room.id);
  const panels = roomIds.length === 0
    ? []
    : await db
        .selectFrom("mesh_panels")
        .select([
          "room_id",
          "label",
          "category_id",
          "colour_id",
          "width_cm",
          "height_cm",
          "has_window",
          "has_inset_horizontal",
          "has_inset_vertical",
          "draw",
          "split_left_cm",
          "split_right_cm",
          "opening_type",
          "is_l_shape",
          "notes",
        ])
        .where("room_id", "in", roomIds)
        .orderBy("position", "asc")
        .execute();
  const panelsByRoom = new Map<string, typeof panels>();
  for (const panel of panels) {
    panelsByRoom.set(panel.room_id, [
      ...(panelsByRoom.get(panel.room_id) ?? []),
      panel,
    ]);
  }
  const roomPhotos = await loadTemplatePhotos(roomIds);

  return {
    sourceDisplayId: order.display_id,
    roomPhotos,
    windowPhotos: {},
    defaults: {
      customer: {
        name: order.customer_name,
        salutation: order.customer_salutation ?? "",
        mobile: order.customer_mobile ?? "",
        email: order.customer_email ?? "",
      },
      order: orderDefaults(order),
      rooms: rooms.map((room, roomIndex) => ({
        template_room_id: room.id,
        type: room.type,
        label: room.label,
        position: roomIndex,
        panels: (panelsByRoom.get(room.id) ?? []).map((panel, panelIndex) => ({
          position: panelIndex,
          label: panel.label ?? "",
          category_id: panel.category_id ?? "",
          colour_id: panel.colour_id ?? "",
          width_cm: panel.width_cm ?? null,
          height_cm: panel.height_cm ?? null,
          has_window: panel.has_window,
          has_inset_horizontal: panel.has_inset_horizontal,
          has_inset_vertical: panel.has_inset_vertical,
          draw: panel.draw ?? undefined,
          split_left_cm: panel.split_left_cm ?? null,
          split_right_cm: panel.split_right_cm ?? null,
          opening_type: meshOpeningTypeOf(panel.opening_type),
          is_l_shape: panel.is_l_shape,
          // Installation details and blind code belong to the previous
          // job. Omit them from both the template query and these defaults.
          // draw_rules_exempt is deliberately not copied: a template copy is a
          // new panel and must satisfy the rules in force when it is saved.
          notes: panel.notes ?? "",
        })),
      })),
    },
  };
}
