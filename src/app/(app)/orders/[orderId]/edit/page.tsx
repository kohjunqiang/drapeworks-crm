import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import { ConsultationForm } from "@/components/orders/consultation-form";
import { MeshConsultationForm } from "@/components/orders/mesh-form";
import type { UploaderPhoto } from "@/components/orders/photo-uploader";
import { requireRole } from "@/lib/auth/require-role";
import { effectiveBlindGroupKey } from "@/lib/curtain-types/group-key";
import type { CurtainHeightPreference } from "@/lib/curtain-height-preference";
import { loadActiveCombos } from "@/lib/db/combos";
import { loadActiveCurtainTypeOptions } from "@/lib/db/curtain-types";
import { loadActivePromotions } from "@/lib/db/promotions";
import { loadCurtainPackages } from "@/lib/db/product-pricing-settings";
import { readPackageContext } from "@/lib/pricing/curtain-package-rules";
import { loadCalcConfig, loadMeshCalcConfig } from "@/lib/pricing/order-quote";
import { db } from "@/lib/db/kysely";
import {
  loadActiveMeshSystemBands,
  loadActiveMeshSystemSpecs,
  loadMeshInstallationFlags,
} from "@/lib/db/mesh-catalogue";
import { signRoomPhotoUrls, signWindowPhotoUrls } from "@/lib/db/photos";
import { loadWindowAddonIds } from "@/lib/db/window-addons";
import {
  meshOpeningTypeOf,
  type MeshPanelRuleSnapshot,
} from "@/lib/orders/mesh-draw-rules";
import { isLocked } from "@/lib/status-flow";
import {
  isToiletRoom,
  type OrderEditInput,
} from "@/lib/validation/order";
import { meshInstallationSchema, type MeshOrderEditInput } from "@/lib/validation/mesh";

export const dynamic = "force-dynamic";

export const metadata = { title: "Edit order — Drapeworks CRM" };

type Params = { orderId: string };

function toDateInput(d: Date | string | null): string {
  if (!d) return "";
  const iso = new Date(d).toISOString();
  return iso.slice(0, 10);
}

export default async function EditOrderPage({
  params,
}: {
  params: Promise<Params>;
}) {
  const { orderId } = await params;
  const session = await requireRole(["consultant", "admin"]);

  const order = await db
    .selectFrom("orders")
    .innerJoin("customers", "customers.id", "orders.customer_id")
    .select([
      "orders.id as id",
      "orders.display_id as display_id",
      "orders.consultant_id as consultant_id",
      "orders.current_status as current_status",
      "orders.declined_at as declined_at",
      "orders.product_line as product_line",
      "orders.mesh_po_enabled as mesh_po_enabled",
      "orders.property_type as property_type",
      "orders.development as development",
      "orders.site_address as site_address",
      "orders.unit_type as unit_type",
      "orders.move_in_date as move_in_date",
      "orders.price_quoted_cents as price_quoted_cents",
      "orders.deposit_cents as deposit_cents",
      "orders.general_notes as general_notes",
      "orders.is_draft as is_draft",
      "orders.stage as stage",
      "orders.freight_mode as freight_mode",
      "orders.channel as channel",
      "orders.extra_install_sgd_cents as extra_install_sgd_cents",
      "orders.discount_bps as discount_bps",
      "orders.promo_label as promo_label",
      "orders.curtain_package_id as curtain_package_id",
      "orders.curtain_package_tier as curtain_package_tier",
      "orders.curtain_package_sale_sgd_cents as curtain_package_sale_sgd_cents",
      "orders.curtain_package_rules as curtain_package_rules",
      "customers.name as customer_name",
      "customers.mobile as customer_mobile",
      "customers.email as customer_email",
      "customers.salutation as customer_salutation",
    ])
    .where("orders.id", "=", orderId)
    .executeTakeFirst();
  if (!order) notFound();

  // Once the order has gone to the vendor its measurements are being cut, and
  // the consultation behind them is frozen. The Server Action and RLS both
  // refuse the write; this exists so nobody spends ten minutes retyping a room
  // before finding that out.
  // A declined quote refuses edits until an admin un-declines it (Phase 18).
  if (isLocked(order.current_status) || order.declined_at) {
    redirect(`/orders/${orderId}`);
  }

  const isOwner = order.consultant_id === session.user.id;
  const isAdmin = session.profile.role === "admin";
  if (!isOwner && !isAdmin) notFound();

  const rooms = await db
    .selectFrom("rooms")
    .select(["id", "type", "label", "position"])
    .where("order_id", "=", order.id)
    .orderBy("position", "asc")
    .execute();

  const roomIds = rooms.map((r) => r.id);

  const isMesh = order.product_line === "mesh";

  const windows =
    roomIds.length === 0 || isMesh
      ? []
      : await db
          .selectFrom("windows")
          .select([
            "id",
            "room_id",
            "position",
            "label",
            "track_only",
            "track_kind",
            "width_cm",
            "height_cm",
            "notes",
            "side_installation",
            "no_installation",
            "overlap_tracks_attachment",
            "day_track_required",
            "night_track_required",
            "day_curtain_type_id",
            "night_curtain_type_id",
            "blind_type_id",
            "draw",
            "split_left_cm",
            "split_right_cm",
            "combo_id",
            "curtain_height_preference",
          ])
          .where("room_id", "in", roomIds)
          .orderBy("position", "asc")
          .execute();

  const windowsByRoom = new Map<string, typeof windows>();
  for (const w of windows) {
    const list = windowsByRoom.get(w.room_id) ?? [];
    list.push(w);
    windowsByRoom.set(w.room_id, list);
  }

  // updateOrder delete-then-inserts the RESOLVED add-on set, so anything this
  // page fails to load, the next save deletes. Loading it is not optional.
  const persistedAddonIdsByWindow = Object.fromEntries(
    await loadWindowAddonIds(windows.map((w) => w.id)),
  );

  const photos =
    roomIds.length === 0
      ? []
      : await db
          .selectFrom("room_photos")
          .select([
            "id",
            "room_id",
            "storage_path",
            "original_name",
            "position",
            "created_at",
          ])
          .where("room_id", "in", roomIds)
          .orderBy("position", "asc")
          .orderBy("created_at", "asc")
          .execute();

  const signed = await signRoomPhotoUrls(photos.map((p) => p.storage_path));

  const roomPhotos: Record<string, UploaderPhoto[]> = {};
  for (const p of photos) {
    const url = signed.get(p.storage_path);
    if (!url) continue;
    const list = roomPhotos[p.room_id] ?? [];
    list.push({ id: p.id, signedUrl: url, originalName: p.original_name });
    roomPhotos[p.room_id] = list;
  }

  const windowPhotoRows =
    windows.length === 0
      ? []
      : await db
          .selectFrom("window_photos")
          .select([
            "id",
            "window_id",
            "storage_path",
            "original_name",
            "position",
            "created_at",
          ])
          .where("window_id", "in", windows.map((w) => w.id))
          .orderBy("position", "asc")
          .orderBy("created_at", "asc")
          .execute();

  const windowSigned = await signWindowPhotoUrls(
    windowPhotoRows.map((p) => p.storage_path),
  );

  const windowPhotos: Record<string, UploaderPhoto[]> = {};
  for (const p of windowPhotoRows) {
    const url = windowSigned.get(p.storage_path);
    if (!url) continue;
    const list = windowPhotos[p.window_id] ?? [];
    list.push({ id: p.id, signedUrl: url, originalName: p.original_name });
    windowPhotos[p.window_id] = list;
  }

  // ── mesh orders take a different form, schema and action ───────────────
  // Everything above (order, rooms, photos) is shared; only the line items and
  // the form differ. Without this branch, editing a mesh order would render
  // curtain fields against panels that aren't there.
  if (isMesh) {
    const panels =
      roomIds.length === 0
        ? []
        : await db
            .selectFrom("mesh_panels")
            .select([
              "id",
              "room_id",
              "position",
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
              "draw_rules_exempt",
              "top_track_install",
              "bottom_track_install",
              "top_track_concrete",
              "bottom_track_concrete",
              "has_support_frame",
              "frame_top_install",
              "frame_bottom_install",
              "frame_side_install",
              "track_width",
              "door_base",
              "is_inverted",
              "blind_code",
              "notes",
            ])
            .where("room_id", "in", roomIds)
            .orderBy("position", "asc")
            .execute();

    const panelsByRoom = new Map<string, typeof panels>();
    for (const p of panels) {
      const list = panelsByRoom.get(p.room_id) ?? [];
      list.push(p);
      panelsByRoom.set(p.room_id, list);
    }

    // Pass the ids this order already uses so archived categories, colours and
    // bands still resolve — otherwise their selects render blank and the value
    // is silently dropped on save.
    const categoryIds = panels.map(p => p.category_id).filter((id): id is string => !!id);
    const [meshConfig, meshPromotions, meshSystemBands, meshSystemSpecs, installationFlags] =
      await Promise.all([
        loadMeshCalcConfig({
          categoryIds,
          colourIds: panels.map((p) => p.colour_id).filter((x): x is string => !!x),
        }),
        loadActivePromotions(),
        loadActiveMeshSystemBands(),
        loadActiveMeshSystemSpecs(),
        order.mesh_po_enabled ? loadMeshInstallationFlags(categoryIds) : null,
      ]);

    const meshDefaults: MeshOrderEditInput = {
      customer: {
        name: order.customer_name,
        salutation: order.customer_salutation ?? "",
        mobile: order.customer_mobile ?? "",
        email: order.customer_email ?? "",
      },
      order: {
        property_type: order.property_type ?? undefined,
        development: order.development ?? "",
        site_address: order.site_address ?? "",
        unit_type: order.unit_type ?? "",
        move_in_date: toDateInput(order.move_in_date),
        price_quoted_cents: order.price_quoted_cents,
        deposit_cents: order.deposit_cents,
        general_notes: order.general_notes ?? "",
        is_draft: order.is_draft,
        freight_mode: order.freight_mode,
        channel: order.channel,
        extra_install_cents: order.extra_install_sgd_cents,
        discount_bps: order.discount_bps,
        promo_label: order.promo_label ?? undefined,
        curtain_package_id: order.curtain_package_id ?? "",
        curtain_package_single_layer: "night",
        curtain_package_tier:
          (order.curtain_package_tier as "essential" | "tier2" | null) ?? "essential",
      },
      rooms: rooms.map((r, rIdx) => ({
        id: r.id,
        type: r.type,
        label: r.label,
        position: rIdx,
        panels: (panelsByRoom.get(r.id) ?? []).map((p, pIdx) => ({
          id: p.id,
          position: pIdx,
          label: p.label ?? "",
          category_id: p.category_id ?? "",
          colour_id: p.colour_id ?? "",
          width_cm: p.width_cm ?? null,
          height_cm: p.height_cm ?? null,
          has_window: p.has_window,
          has_inset_horizontal: p.has_inset_horizontal,
          has_inset_vertical: p.has_inset_vertical,
          draw: p.draw ?? undefined,
          split_left_cm: p.split_left_cm ?? null,
          split_right_cm: p.split_right_cm ?? null,
          opening_type: meshOpeningTypeOf(p.opening_type),
          is_l_shape: p.is_l_shape,
          ...(order.mesh_po_enabled ? meshInstallationSchema.parse(p) : {}),
          notes: p.notes ?? "",
        })),
      })),
    };

    const meshPanelSnapshots: Record<string, MeshPanelRuleSnapshot> =
      Object.fromEntries(
        panels.map((p) => [
          p.id,
          {
            exempt: p.draw_rules_exempt,
            categoryId: p.category_id,
            widthCm: p.width_cm,
            draw: p.draw,
            splitLeftCm: p.draw === "Double" ? p.split_left_cm : null,
            splitRightCm: p.draw === "Double" ? p.split_right_cm : null,
            openingType: meshOpeningTypeOf(p.opening_type),
            isLShape: p.is_l_shape,
          },
        ]),
      );

    return (
      <EditShell order={order}>
        {meshConfig ? (
          <MeshConsultationForm
            mode="edit"
            orderId={order.id}
            savedNoun={order.stage === "order" ? "Order" : "Quote"}
            meshConfig={meshConfig}
            installationFlags={installationFlags}
            systemBands={meshSystemBands}
            systemSpecs={meshSystemSpecs}
            promotions={meshPromotions}
            defaultValues={meshDefaults}
            panelRuleSnapshots={meshPanelSnapshots}
            roomPhotos={roomPhotos}
          />
        ) : (
          <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            Mesh pricing isn&rsquo;t configured, so this order can&rsquo;t be
            edited safely.
          </div>
        )}
      </EditShell>
    );
  }

  // Pass the order's own persisted selections so a since-archived curtain or
  // blind still renders (as Discontinued) on the window holding it instead of
  // dropping to a blank select that silently loses the value on save.
  const persistedTypeIds = [
    ...new Set(
      windows.flatMap((w) =>
        [w.day_curtain_type_id, w.night_curtain_type_id, w.blind_type_id].filter(
          (id): id is string => !!id,
        ),
      ),
    ),
  ];
  const [curtainTypes, calcConfig, promotions, combos, curtainPackages] = await Promise.all([
    loadActiveCurtainTypeOptions(persistedTypeIds),
    loadCalcConfig(),
    loadActivePromotions(),
    loadActiveCombos(),
    loadCurtainPackages(),
  ]);
  // The series pickers are form state, not a windows column — seed each
  // layer's series from the persisted product so a loaded window shows the
  // series its fabric belongs to.
  const seriesByTypeId = new Map(
    curtainTypes.map((item) => [item.id, item.catalogueGroupKey ?? item.seriesId]),
  );
  const blindGroupByTypeId = new Map(
    curtainTypes.map((item) => [
      item.id,
      effectiveBlindGroupKey(item.catalogueGroupKey, item.seriesId) ?? "",
    ]),
  );

  const defaultValues: OrderEditInput = {
    customer: {
      name: order.customer_name,
      mobile: order.customer_mobile ?? "",
      email: order.customer_email ?? "",
      salutation: order.customer_salutation ?? "",
    },
    order: {
      property_type: order.property_type ?? undefined,
      development: order.development ?? "",
      site_address: order.site_address ?? "",
      unit_type: order.unit_type ?? "",
      move_in_date: toDateInput(order.move_in_date),
      price_quoted_cents: order.price_quoted_cents,
      deposit_cents: order.deposit_cents,
      general_notes: order.general_notes ?? "",
      is_draft: order.is_draft,
      freight_mode: order.freight_mode,
      channel: order.channel,
      extra_install_cents: order.extra_install_sgd_cents,
      discount_bps: order.discount_bps,
      promo_label: order.promo_label ?? undefined,
      curtain_package_id: order.curtain_package_id ?? "",
      curtain_package_single_layer: readPackageContext(order.curtain_package_rules)?.singleLayer ?? "night",
      curtain_package_tier:
        (order.curtain_package_tier as "essential" | "tier2" | null) ?? "essential",
    },
    rooms: rooms.map((r, rIdx) => {
      const isToilet = isToiletRoom(r.type);
      const wins = windowsByRoom.get(r.id) ?? [];
      return {
        id: r.id,
        type: r.type,
        label: r.label,
        position: rIdx,
        windows: wins.map((w, wIdx) => {
          // Track-only is checked FIRST: it is an explicit variant with no
          // covering, and the blind/curtain branches must never claim it.
          if (w.track_only) {
            return {
              id: w.id,
              variant: "track" as const,
              position: wIdx,
              no_installation: false as const,
              track_kind:
                w.track_kind === "double" ? ("double" as const) : ("single" as const),
              label: w.label ?? "",
              width_cm: w.width_cm ?? null,
              height_cm: w.height_cm ?? null,
              notes: w.notes ?? "",
              side_installation: w.side_installation,
              overlap_tracks_attachment: w.overlap_tracks_attachment,
              addon_ids: persistedAddonIdsByWindow[w.id] ?? [],
            };
          }
          // A blind is checked FIRST and never derived from the room type: it
          // is valid in every room, and deriving would drop the saved blind on
          // load and re-save the window as an empty curtain.
          //
          // A toilet room's window is a blind whether or not one has been
          // picked yet. Hydrating an empty one as `regular` would be rejected
          // by updateOrder's shape guard the moment the form was saved.
          if (w.blind_type_id || isToilet) {
            return {
              id: w.id,
              variant: "blind" as const,
              position: wIdx,
              label: w.label ?? "",
              blind_type_id: w.blind_type_id ?? "",
              blind_series_key:
                blindGroupByTypeId.get(w.blind_type_id ?? "") ?? "",
              // Control side. "Double" can't occur on a blind (the schema and
              // the trigger both reject it), so no coercion is needed.
              draw: w.draw === "Double" ? undefined : (w.draw ?? undefined),
              width_cm: w.width_cm ?? null,
              height_cm: w.height_cm ?? null,
              notes: w.notes ?? "",
              side_installation: w.side_installation,
              no_installation: w.no_installation,
              addon_ids: persistedAddonIdsByWindow[w.id] ?? [],
            };
          }
          return {
            id: w.id,
            variant: "regular" as const,
            position: wIdx,
            label: w.label ?? "",
            day_curtain_type_id: w.day_curtain_type_id ?? "",
            night_curtain_type_id: w.night_curtain_type_id ?? "",
            day_series_id: seriesByTypeId.get(w.day_curtain_type_id ?? "") ?? "",
            night_series_id:
              seriesByTypeId.get(w.night_curtain_type_id ?? "") ?? "",
            draw: w.draw ?? "Double",
            split_left_cm: w.split_left_cm ?? null,
            split_right_cm: w.split_right_cm ?? null,
            width_cm: w.width_cm ?? null,
            height_cm: w.height_cm ?? null,
            notes: w.notes ?? "",
            side_installation: w.side_installation,
            no_installation: w.no_installation,
            overlap_tracks_attachment: w.overlap_tracks_attachment,
            day_track_required: w.day_track_required,
            night_track_required: w.night_track_required,
            combo_id: w.combo_id ?? "",
            // NULL stays null — the legacy window keeps the configured
            // allowance (the "Standard allowance" select option).
            curtain_height_preference:
              w.curtain_height_preference as CurtainHeightPreference | null,
            addon_ids: persistedAddonIdsByWindow[w.id] ?? [],
          };
        }),
      };
    }),
  };

  return (
    <EditShell order={order}>
      <ConsultationForm
        mode="edit"
        orderId={order.id}
        savedNoun={order.stage === "order" ? "Order" : "Quote"}
        curtainTypes={curtainTypes}
        calcConfig={calcConfig}
        promotions={promotions}
        combos={combos}
        curtainPackages={curtainPackages.filter(
          (item) => item.isActive || (!order.is_draft && item.id === order.curtain_package_id),
        )}
        savedPackageSnapshot={
          !order.is_draft && order.curtain_package_id && order.curtain_package_tier &&
          order.curtain_package_sale_sgd_cents != null
            ? {
                id: order.curtain_package_id,
                tier: order.curtain_package_tier as "essential" | "tier2",
                saleSgdCents: order.curtain_package_sale_sgd_cents,
                rules: readPackageContext(order.curtain_package_rules),
              }
            : undefined
        }
        defaultValues={defaultValues}
        roomPhotos={roomPhotos}
        windowPhotos={windowPhotos}
        persistedAddonIdsByWindow={persistedAddonIdsByWindow}
      />
    </EditShell>
  );
}

// Breadcrumb + heading, shared by both product lines so only the form differs.
function EditShell({
  order,
  children,
}: {
  order: { id: string; display_id: string; customer_name: string };
  children: React.ReactNode;
}) {
  return (
    <main className="max-w-5xl mx-auto px-4 sm:px-6 py-6 sm:py-8">
      <div className="text-xs text-slate-500 mb-3">
        <Link href="/orders" className="hover:text-slate-700">
          Orders
        </Link>
        <span className="mx-1">/</span>
        <Link href={`/orders/${order.id}`} className="hover:text-slate-700">
          {order.display_id}
        </Link>
        <span className="mx-1">/</span>
        <span className="text-slate-700">Edit</span>
      </div>

      <div className="flex items-start justify-between gap-3 mb-6">
        <div className="min-w-0">
          <h1 className="text-xl sm:text-2xl font-bold text-slate-900">
            Edit consultation
          </h1>
          <p className="text-sm text-slate-500 mt-1 truncate">
            {order.display_id} — {order.customer_name}
          </p>
        </div>
        <Link
          href={`/orders/${order.id}`}
          className="px-3 py-1.5 text-sm border border-slate-300 rounded hover:bg-white whitespace-nowrap"
        >
          Back to order
        </Link>
      </div>

      {children}
    </main>
  );
}
