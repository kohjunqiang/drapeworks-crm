"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useForm, useFieldArray, FormProvider } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { toast } from "sonner";

import { FormActionBar } from "@/components/forms/form-action-bar";
import type { UploaderPhoto } from "@/components/orders/photo-uploader";
import { formDraftKey, useFormDraft } from "./use-form-draft";
import { usePendingRoomPhotos } from "./use-pending-room-photos";
import { usePendingWindowPhotos } from "./use-pending-window-photos";
import { asFinalOrder } from "./final-order";
import {
  createOrder,
  createOrderDraft,
  updateOrder,
} from "@/lib/actions/orders";
import type { RoomType } from "@/lib/db/schema";
import {
  isToiletRoom,
  orderCreateSchema,
  orderEditSchema,
  seriesIncompleteMessage,
  type OrderEditInput,
} from "@/lib/validation/order";

import type { CalcConfig } from "@/lib/pricing/order-quote";
import type { ActivePromotion } from "@/lib/db/promotions";
import type { ActiveCombo } from "@/lib/db/combos";
import type { CurtainPackageRow } from "@/lib/db/product-pricing-settings";

import {
  CustomerSection,
  type CustomerLeadOption,
  type ExistingCustomerOption,
} from "./customer-section";
import { CustomerCollisionNotice } from "@/components/customers/customer-collision-notice";
import { defaultEnquiryChoice, type EntryLead } from "@/lib/orders/entry-rules";
import type { SgDate } from "@/lib/leads/sg-date";
import {
  EntryOfferNotice,
  ExistingCustomerEntry,
  WalkInLeadSource,
  useConsultationEntry,
  type EntryOfferState,
} from "./entry-controls";
import { isCustomerCollisionRefusal, type CustomerCollisionRefusal } from "@/lib/customers/collision-types";
import { isStaleDeployError, STALE_DEPLOY_MESSAGE } from "@/lib/action-errors";
import { LiveQuote } from "./live-quote";
import { PricingSection } from "./pricing-section";
import { QuickAddRoomBar, type RoomTemplate } from "./quick-add-room-bar";
import { RoomCard } from "./room-card";
import type { CurtainTypeOption } from "./window-fields";

type Mode = "create" | "edit";

/**
 * A consultation started from a booked appointment (Phase 15).
 *
 * The customer was captured once at booking; it seeds the form's defaults here
 * so nobody retypes it, and the id rides along on save so the order records
 * which appointment it came from. `id` is deliberately not a form field — it is
 * where the consultation came from, not something the consultant fills in.
 */
export type AppointmentPrefill = {
  id?: string;
  leadId?: string;
  customerId?: string;
  customer: {
    name: string;
    salutation?: string;
    mobile: string;
    email?: string;
  };
  development?: string | null;
  address?: string | null;
};

type Props = {
  mode: Mode;
  curtainTypes: CurtainTypeOption[];
  calcConfig?: CalcConfig | null;
  promotions?: ActivePromotion[];
  combos?: ActiveCombo[];
  curtainPackages?: CurtainPackageRow[];
  savedPackageSnapshot?: import("@/lib/pricing/curtain-package-rules").SavedPackageSnapshot;
  orderId?: string;
  defaultValues?: OrderEditInput;
  /**
   * Create mode only: seeds `defaultValues` from the booked appointment. An
   * edit always has its own saved values, so this is ignored there.
   */
  appointment?: AppointmentPrefill;
  /** Eligible Attend Appointment leads shown in the Customer Name selector. */
  leadOptions?: CustomerLeadOption[];
  /** Customers with a pre-deposit order who can be reused for another quote. */
  customerOptions?: ExistingCustomerOption[];
  /** Customers whose orders all took a deposit, starting a fresh quote. */
  pastCustomerOptions?: ExistingCustomerOption[];
  roomPhotos?: Record<string, UploaderPhoto[]>;
  /**
   * windowId → persisted detail photos. On a template-seeded create the map
   * is keyed by template_window_id instead, so each card reads the source
   * order's photos read-only while the server clones them on save.
   */
  windowPhotos?: Record<string, UploaderPhoto[]>;
  /**
   * windowId → the add-on ids that window had on load. Fixed for the life of
   * the edit: it is what lets a since-archived add-on stay listed (and
   * clearable) rather than vanishing. Empty on a new consultation.
   */
  persistedAddonIdsByWindow?: Record<string, string[]>;
  /** Phase 18 §C: the loaded customer's / lead's live lead (UI 13/14). */
  entryLead?: EntryLead | null;
  /** Today in Singapore, for the Add / New 30-day default. */
  today?: SgDate;
  /** PM 5: what this form saves — a quote until the deposit makes it an order. */
  savedNoun?: "Quote" | "Order";
};

function makeWindow(roomType: RoomType, position: number) {
  // A toilet takes a blind and nothing else (Phase 14).
  if (isToiletRoom(roomType)) {
    return {
      variant: "blind" as const,
      position,
      blind_type_id: "",
      blind_series_key: "",
      width_cm: null,
      height_cm: null,
      notes: "",
      label: "",
      client_key: crypto.randomUUID(),
      addon_ids: [] as string[],
      side_installation: false,
      no_installation: false,
    };
  }
  return {
    variant: "regular" as const,
    position,
    day_curtain_type_id: "",
    night_curtain_type_id: "",
    day_series_id: "",
    night_series_id: "",
    draw: "Double" as const,
    split_left_cm: null,
    split_right_cm: null,
    width_cm: null,
    height_cm: null,
    notes: "",
    label: "",
    client_key: crypto.randomUUID(),
    combo_id: "",
    // New curtain windows select the Default drop (−4 cm); only windows saved
    // before the field existed stay on the configured allowance.
    curtain_height_preference: "default" as const,
    addon_ids: [] as string[],
    side_installation: false,
    no_installation: false,
    overlap_tracks_attachment: false,
  };
}

const EMPTY_DEFAULTS: OrderEditInput = {
  customer: { name: "", mobile: "", email: "" },
  order: {
    property_type: "HDB",
    development: "",
    site_address: "",
    unit_type: "",
    move_in_date: "",
    price_quoted_cents: 0,
    deposit_cents: 0,
    general_notes: "",
    is_draft: false,
    freight_mode: "air",
    channel: "standard",
    extra_install_cents: 0,
    discount_bps: 0,
    promo_label: undefined,
    curtain_package_id: "",
    curtain_package_tier: "essential",
    curtain_package_single_layer: "night",
  },
  rooms: [
    {
      type: "Living Room",
      label: "Living Room",
      position: 0,
      windows: [makeWindow("Living Room", 0)],
    },
  ],
};

// Server-hydrated windows (template seeds, recovered drafts saved before this
// field existed) may lack the form-local key pending window photos are keyed
// by. Stamp one on every window that has no persisted id yet.
function withWindowClientKeys(input: OrderEditInput): OrderEditInput {
  return {
    ...input,
    rooms: input.rooms.map((room) => ({
      ...room,
      windows: room.windows.map((win) =>
        win.id || win.client_key
          ? win
          : { ...win, client_key: crypto.randomUUID() },
      ),
    })),
  };
}

// Submitted order → the server stamps window ids positionally per room. Pair
// each window's client_key with its new id so pending detail photos resolve.
function windowKeyToId(
  rooms: OrderEditInput["rooms"],
  windowIds: string[][],
): Map<string, string> {
  const map = new Map<string, string>();
  rooms.forEach((room, rIdx) => {
    room.windows.forEach((win, wIdx) => {
      const id = windowIds[rIdx]?.[wIdx];
      if (id && win.client_key) map.set(win.client_key, id);
    });
  });
  return map;
}

// The booked customer replaces the blank one; everything else is an ordinary
// new consultation. `development` only fills in when the appointment recorded
// one — a blank booking must not blank out the form's default.
function withAppointment(
  base: OrderEditInput,
  appointment: AppointmentPrefill,
): OrderEditInput {
  return {
    ...base,
    customer: {
      name: appointment.customer.name,
      salutation: appointment.customer.salutation ?? "",
      mobile: appointment.customer.mobile,
      email: appointment.customer.email ?? "",
    },
    order: {
      ...base.order,
      development: appointment.development || base.order.development,
      site_address: appointment.address || base.order.site_address,
    },
  };
}

export function ConsultationForm({
  mode,
  curtainTypes,
  calcConfig,
  promotions = [],
  combos = [],
  curtainPackages = [],
  savedPackageSnapshot,
  orderId,
  defaultValues,
  appointment,
  leadOptions,
  customerOptions,
  pastCustomerOptions,
  roomPhotos,
  windowPhotos,
  persistedAddonIdsByWindow = {},
  entryLead = null,
  today,
  savedNoun = "Quote",
}: Props) {
  const [pending, startTransition] = useTransition();
  const router = useRouter();
  // Phase 18 §C: idempotency key, enquiry choice, walk-in source, same-line.
  const entry = useConsultationEntry(today ? defaultEnquiryChoice(entryLead, today) : null);
  const walkIn = mode === "create" && !appointment?.leadId && !appointment?.customerId;

  const schema = mode === "create" ? orderCreateSchema : orderEditSchema;
  const initial = withWindowClientKeys(
    defaultValues ??
      (appointment
        ? withAppointment(EMPTY_DEFAULTS, appointment)
        : EMPTY_DEFAULTS),
  );

  const form = useForm<OrderEditInput>({
    // The Zod schema's transforms produce a slightly different output shape;
    // the resolver is fine at runtime but the static types diverge. We accept
    // a single any cast here rather than threading the transform types.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    resolver: zodResolver(schema) as any,
    defaultValues: initial,
  });

  const {
    register,
    control,
    handleSubmit,
    getValues,
    setValue,
    formState: { errors },
  } = form;

  // Survive an accidental refresh mid-consultation. Keyed per order so a create
  // and each edited order keep separate drafts.
  // Keyed by the appointment on a create too, so a recovery draft left over
  // from an unrelated consultation in this tab cannot restore itself over the
  // customer we just prefilled from the booking.
  const draftKey = formDraftKey(
    "curtain",
    mode,
    orderId ?? appointment?.id ?? appointment?.leadId ?? appointment?.customerId,
  );
  const { clearDraft } = useFormDraft(form, draftKey);
  const pendingPhotos = usePendingRoomPhotos();
  const pendingWindowPhotos = usePendingWindowPhotos();
  const [savedWithPhotos, setSavedWithPhotos] = useState<{
    orderId: string;
    roomIds: string[];
    roomKeys: string[];
    windowKeyToId: Map<string, string>;
  } | null>(null);

  async function finishPhotoUpload(saved: {
    orderId: string;
    roomIds: string[];
    roomKeys: string[];
    windowKeyToId: Map<string, string>;
  }) {
    const roomFailures = await pendingPhotos.upload(
      saved.roomKeys,
      saved.roomIds,
    );
    const windowFailures = await pendingWindowPhotos.upload(
      saved.windowKeyToId,
    );
    const failures = roomFailures + windowFailures;
    if (failures > 0) {
      toast.error(
        `Consultation saved, but ${failures} photo(s) did not upload. Retry below.`,
      );
      return;
    }
    clearDraft();
    router.push(`/orders/${saved.orderId}`);
  }

  // Identity collision on the customer block: the server refused and saved
  // nothing. Link re-submits the same save with the confirmed customer id.
  // `draft` remembers which save was refused, so Link repeats that save.
  const [collision, setCollision] = useState<{ refusal: CustomerCollisionRefusal; draft: boolean } | null>(null);
  // An edited customer block is a different submission: drop the stale match
  // so Link can never confirm a customer the user is no longer submitting.
  useEffect(() => form.subscribe({
    name: ["customer.name", "customer.mobile", "customer.email", "customer.salutation"],
    formState: { values: true },
    // Only a field edit names the field; submit/reset state updates do not,
    // so the refusal a submit just produced is never cleared by that submit.
    callback: ({ name }) => { if (name?.startsWith("customer.")) setCollision(null); },
  }), [form]);

  function refused(result: unknown, draft: boolean, linkCustomerId?: string): result is CustomerCollisionRefusal {
    if (!isCustomerCollisionRefusal(result)) return false;
    if (result.entry) {
      // Disposition A: the form keeps every measurement; the notice (or the
      // same-line dialog) resolves the enquiry and repeats this save.
      entry.setOffer({ offer: result.entry, error: result.error, draft, linkCustomerId });
      if (result.entry.kind !== "same-line") toast.error(result.error);
      return true;
    }
    setCollision({ refusal: result, draft });
    toast.error(result.error);
    return true;
  }

  async function createWithPhotos(payload: unknown, draft: boolean, linkCustomerId?: string) {
    const roomKeys = rooms.map((room) => room.id);
    const action = draft ? createOrderDraft : createOrder;
    const result = await action({
      ...(payload as Record<string, unknown>),
      link_customer_id: linkCustomerId,
      ...entry.payload(walkIn),
    }, true);
    if (refused(result, draft, linkCustomerId)) return;
    setCollision(null);
    entry.setOffer(null);
    const saved = {
      ...result,
      roomKeys,
      windowKeyToId: windowKeyToId(
        (payload as OrderEditInput).rooms ?? [],
        result.windowIds,
      ),
    };
    // Retain the committed order before uploading; a retry must never recreate it.
    setSavedWithPhotos(saved);
    clearDraft();
    await finishPhotoUpload(saved);
  }

  const {
    fields: rooms,
    append: appendRoom,
    remove: removeRoom,
  } = useFieldArray({ control, name: "rooms" });

  function handleQuickAdd(template: RoomTemplate) {
    const current = getValues("rooms") ?? [];
    const sameType = current.filter((r) => r.type === template.type).length;
    const label =
      sameType > 0 && template.type === "Bedroom"
        ? `Bedroom ${sameType + 1}`
        : template.label;

    appendRoom({
      type: template.type,
      label,
      position: current.length,
      windows: [makeWindow(template.type, 0)],
    });
  }

  // Link re-runs this save with the confirmed customer id; handleSubmit is
  // only invoked from event handlers.
  const submitFinal = (linkCustomerId?: string) => handleSubmit((values) => {
    const normalised: OrderEditInput = {
      ...asFinalOrder(values),
      rooms: values.rooms.map((room, rIdx) => ({
        ...room,
        position: rIdx,
        windows: room.windows.map((w, wIdx) => ({ ...w, position: wIdx })),
      })),
    };

    startTransition(async () => {
      try {
        if (mode === "edit") {
          if (!orderId) throw new Error("Missing order id for edit");
          const roomKeys = rooms.map((room) => room.id);
          // E-S2: submitting a draft runs the entry decision — the answers
          // to its offer (Add / second quote) travel with the edit.
          const result = await updateOrder(
            orderId,
            { ...normalised, link_customer_id: linkCustomerId, ...entry.payload(false) },
            true,
          );
          if (refused(result, false)) return;
          setCollision(null);
          entry.setOffer(null);
          const windowKeyToIdMap = windowKeyToId(
            normalised.rooms,
            result.windowIds,
          );
          if (pendingPhotos.hasPending || pendingWindowPhotos.hasPending) {
            result.roomIds.forEach((roomId, index) => {
              setValue(`rooms.${index}.id`, roomId, { shouldDirty: false });
            });
            const failures =
              (await pendingPhotos.upload(roomKeys, result.roomIds)) +
              (await pendingWindowPhotos.upload(windowKeyToIdMap));
            if (failures > 0) {
              toast.error(
                `${savedNoun} saved, but ${failures} ${failures === 1 ? "photo" : "photos"} failed to upload. Save changes to retry.`,
              );
              return;
            }
          }
          clearDraft();
          toast.success(
            pendingPhotos.hasPending || pendingWindowPhotos.hasPending
              ? `${savedNoun} and photos saved`
              : `${savedNoun} saved`,
          );
          router.push(`/orders/${orderId}`);
        } else {
          // appointment_id travels beside the form values rather than inside
          // them: it is where this consultation came from, not an input.
          await createWithPhotos({
            ...normalised,
            appointment_id: appointment?.id,
            lead_id: appointment?.leadId,
            // A returning appointment lead carries customerId only so the page
            // can find a measurement template. The lead remains the source of
            // truth for the new order's customer relationship.
            customer_id: appointment?.leadId
              ? undefined
              : appointment?.customerId,
          }, false, linkCustomerId);
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : "";
        // The redirect throw is the only success signal, so the recovery
        // draft is dropped here rather than before the call.
        if (msg === "NEXT_REDIRECT" || msg.includes("NEXT_REDIRECT")) {
          clearDraft();
          return;
        }
        // A deploy replaced the action this page was built against. Keep the
        // recovery draft: it is what restores the entries after the reload.
        if (isStaleDeployError(e)) {
          toast.error(STALE_DEPLOY_MESSAGE, {
            action: { label: "Reload", onClick: () => window.location.reload() },
            duration: Infinity,
          });
          return;
        }
        toast.error(msg || "Save failed");
      }
    });
  });

  function saveAsDraft(linkCustomerId?: string) {
    // Use the raw current values (skip the strict Zod resolver so partial
    // input is allowed). The draft action does its own relaxed validation.
    const values = getValues();
    // One rule drafts do NOT relax: a chosen series requires its fabric —
    // a half-picked layer lives only in the browser recovery draft, never in
    // a persisted one. Flag it inline on the layer (same message the schema
    // emits) instead of round-tripping a server rejection.
    let incomplete = false;
    (values.rooms ?? []).forEach((room, rIdx) => {
      (room.windows ?? []).forEach((w, wIdx) => {
        if (w.variant !== "regular") return;
        if (w.day_series_id && !w.day_curtain_type_id) {
          form.setError(
            `rooms.${rIdx}.windows.${wIdx}.day_curtain_type_id`,
            { type: "manual", message: seriesIncompleteMessage("Day") },
          );
          incomplete = true;
        }
        if (w.night_series_id && !w.night_curtain_type_id) {
          form.setError(
            `rooms.${rIdx}.windows.${wIdx}.night_curtain_type_id`,
            { type: "manual", message: seriesIncompleteMessage("Night") },
          );
          incomplete = true;
        }
      });
    });
    if (incomplete) {
      toast.error("Finish the flagged curtains — pick a fabric or set the series back to None");
      return;
    }
    const payload = {
      ...values,
      // A half-finished consultation is still this appointment's consultation:
      // saving it as a draft must not fork a second customer either.
      appointment_id: appointment?.id,
      lead_id: appointment?.leadId,
      customer_id: appointment?.leadId ? undefined : appointment?.customerId,
      rooms: (values.rooms ?? []).map((room, rIdx) => ({
        ...room,
        position: rIdx,
        windows: (room.windows ?? []).map((w, wIdx) => ({
          ...w,
          position: wIdx,
        })),
      })),
    };
    startTransition(async () => {
      try {
        await createWithPhotos(payload, true, linkCustomerId);
      } catch (e) {
        const msg = e instanceof Error ? e.message : "";
        if (msg === "NEXT_REDIRECT" || msg.includes("NEXT_REDIRECT")) {
          clearDraft();
          return;
        }
        // A deploy replaced the action this page was built against. Keep the
        // recovery draft: it is what restores the entries after the reload.
        if (isStaleDeployError(e)) {
          toast.error(STALE_DEPLOY_MESSAGE, {
            action: { label: "Reload", onClick: () => window.location.reload() },
            duration: Infinity,
          });
          return;
        }
        toast.error(msg || "Draft save failed");
      }
    });
  }

  function handleCancel() {
    // Stop draft writes before resetting because reset notifies form watchers.
    clearDraft();
    form.reset();
    if (mode === "edit" && orderId) {
      router.push(`/orders/${orderId}`);
    } else {
      router.back();
    }
  }

  return (
    <FormProvider {...form}>
      <form onSubmit={(event) => submitFinal()(event)} inert={pending} aria-busy={pending}>
        {savedWithPhotos && (
          <div role="alert" className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm">
            <p>Your consultation is saved. Retry the remaining photos without creating another order.</p>
            <button type="button" disabled={pending} className="mt-2 min-h-11 rounded bg-teal-700 px-4 text-white" onClick={() => startTransition(async () => {
              try { await finishPhotoUpload(savedWithPhotos); }
              catch (error) { toast.error(error instanceof Error ? error.message : "Photo upload failed"); }
            })}>Retry photo upload</button>
          </div>
        )}
        <fieldset disabled={Boolean(savedWithPhotos)} inert={Boolean(savedWithPhotos)} className="min-w-0">
        <CustomerSection
          draftKey={draftKey}
          leadOptions={mode === "create" ? leadOptions : undefined}
          customerOptions={mode === "create" ? customerOptions : undefined}
          pastCustomerOptions={mode === "create" ? pastCustomerOptions : undefined}
          selectedLeadId={appointment?.leadId}
          selectedCustomerId={
            appointment?.leadId ? undefined : appointment?.customerId
          }
          entrySlot={mode === "create" ? (revertPicker) => walkIn
            ? <WalkInLeadSource entry={entry} />
            : <ExistingCustomerEntry lead={entryLead} entry={entry} productLine="curtain"
                onReopened={() => router.refresh()} onCancelReopen={revertPicker} />
            : undefined}
        />
        <EntryOfferNotice entry={entry} pending={pending} onRetry={(state: EntryOfferState) => {
          router.refresh();
          if (state.draft) saveAsDraft(state.linkCustomerId);
          else void submitFinal(state.linkCustomerId)();
        }} />
        {collision && (
          <CustomerCollisionNotice
            refusal={collision.refusal}
            pending={pending}
            onLink={(customerId) => {
              if (collision.draft) saveAsDraft(customerId);
              else void submitFinal(customerId)();
            }}
          />
        )}
        <PricingSection promotions={promotions} curtainPackages={curtainPackages} savedPackageSnapshot={savedPackageSnapshot} />

        {calcConfig && (
          <LiveQuote
            curtainTypes={curtainTypes}
            config={calcConfig}
            combos={combos}
            curtainPackages={curtainPackages}
            savedPackageSnapshot={savedPackageSnapshot}
            persistedAddonIdsByWindow={persistedAddonIdsByWindow}
            showRecommendation={mode === "edit"}
          />
        )}

        <section className="bg-white rounded-lg border border-slate-200 p-4 sm:p-6 mb-4">
          <div className="flex items-center justify-between mb-4 gap-2">
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Rooms &amp; measurements
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                All measurements in centimetres (cm)
              </p>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-xs text-slate-500">
                {rooms.length} {rooms.length === 1 ? "room" : "rooms"}
              </span>
            </div>
          </div>

          <QuickAddRoomBar onAdd={handleQuickAdd} />

          <div className="space-y-4">
            {rooms.map((room, rIdx) => {
              const formRoom = getValues(`rooms.${rIdx}`);
              const persistedRoomId =
                mode === "edit" ? formRoom?.id : undefined;
              const photoRoomId =
                persistedRoomId ??
                (mode === "create" ? formRoom?.template_room_id : undefined);
              return (
                <RoomCard
                  key={room.id}
                  roomIndex={rIdx}
                  onRemove={() => {
                    pendingPhotos.discardRoom(room.id);
                    pendingWindowPhotos.discardKeys(
                      (
                        getValues(`rooms.${rIdx}.windows`) ?? []
                      )
                        .map((w) => w.client_key)
                        .filter((key): key is string => Boolean(key)),
                    );
                    removeRoom(rIdx);
                  }}
                  curtainTypes={curtainTypes}
                  combos={combos}
                  addonCatalogue={calcConfig?.addonCatalogue ?? []}
                  persistedAddonIdsByWindow={persistedAddonIdsByWindow}
                  mode={mode}
                  roomId={persistedRoomId}
                  pendingPhotos={pendingPhotos.byRoom[room.id] ?? []}
                  photosDisabled={pending}
                  onAddPendingPhotos={(files) =>
                    pendingPhotos.add(room.id, files)
                  }
                  onRemovePendingPhoto={(photoId) =>
                    pendingPhotos.remove(room.id, photoId)
                  }
                  windowPhotos={windowPhotos}
                  pendingWindowPhotos={pendingWindowPhotos.byWindow}
                  onAddPendingWindowPhotos={pendingWindowPhotos.add}
                  onRemovePendingWindowPhoto={pendingWindowPhotos.remove}
                  onDiscardWindowPending={(key) =>
                    pendingWindowPhotos.discardKeys([key])
                  }
                  photos={
                    photoRoomId
                      ? (roomPhotos?.[photoRoomId] ?? [])
                      : undefined
                  }
                />
              );
            })}
          </div>

          {rooms.length === 0 && (
            <div className="text-center py-8 text-sm text-slate-500">
              No rooms added yet. Use the quick add buttons above.
            </div>
          )}
          {errors.rooms?.message && (
            <p className="mt-2 text-xs text-red-600">{errors.rooms.message}</p>
          )}
        </section>

        <section className="bg-white rounded-lg border border-slate-200 p-4 sm:p-6 mb-4">
          <h2 className="text-base font-semibold text-slate-900 mb-3">
            General notes
          </h2>
          <textarea
            rows={3}
            placeholder="Site access instructions, customer preferences, delivery constraints…"
            className="w-full px-3 py-2 border border-slate-200 rounded text-sm focus:outline-none focus:border-teal-500 bg-white"
            {...register("order.general_notes")}
          />
        </section>

        <FormActionBar className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2 sm:gap-3 pb-12">
          <button
            type="button"
            onClick={handleCancel}
            disabled={pending}
            className="px-4 py-2 text-sm text-slate-600 hover:text-slate-900"
          >
            Cancel
          </button>
          {mode === "create" && (
            <button
              type="button"
              onClick={() => saveAsDraft()}
              disabled={pending}
              className="px-4 py-2 text-sm border border-slate-300 rounded hover:bg-slate-100 disabled:opacity-50"
            >
              Save as draft
            </button>
          )}
          <button
            type="submit"
            disabled={pending}
            className="px-5 py-2 text-sm bg-teal-600 hover:bg-teal-700 disabled:bg-slate-300 text-white rounded font-medium"
          >
            {pending
              ? mode === "edit"
                ? pendingPhotos.hasPending
                  ? "Saving & uploading…"
                  : "Saving…"
                : "Creating…"
              : mode === "edit"
                ? pendingPhotos.hasPending
                  ? "Save changes & upload photos"
                  : "Save changes"
                : "Create quote"}
          </button>
        </FormActionBar>
        </fieldset>
      </form>
    </FormProvider>
  );
}
