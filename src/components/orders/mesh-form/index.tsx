"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { FormProvider, useFieldArray, useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { toast } from "sonner";

import {
  CustomerSection,
  type CustomerLeadOption,
  type ExistingCustomerOption,
} from "@/components/orders/consultation-form/customer-section";
import { CustomerCollisionNotice } from "@/components/customers/customer-collision-notice";
import { defaultEnquiryChoice, type EntryLead } from "@/lib/orders/entry-rules";
import type { SgDate } from "@/lib/leads/sg-date";
import {
  EntryOfferNotice,
  ExistingCustomerEntry,
  WalkInLeadSource,
  useConsultationEntry,
  type EntryOfferState,
} from "../consultation-form/entry-controls";
import { isCustomerCollisionRefusal, type CustomerCollisionRefusal } from "@/lib/customers/collision-types";
import { isStaleDeployError, STALE_DEPLOY_MESSAGE } from "@/lib/action-errors";
import type { AppointmentPrefill } from "@/components/orders/consultation-form";
import {
  formDraftKey,
  useFormDraft,
} from "@/components/orders/consultation-form/use-form-draft";
import { usePendingRoomPhotos } from "@/components/orders/consultation-form/use-pending-room-photos";
import { asFinalOrder } from "@/components/orders/consultation-form/final-order";
import { PricingSection } from "@/components/orders/consultation-form/pricing-section";
import {
  QuickAddRoomBar,
  type RoomTemplate,
} from "@/components/orders/consultation-form/quick-add-room-bar";
import { FormActionBar } from "@/components/forms/form-action-bar";
import type { UploaderPhoto } from "@/components/orders/photo-uploader";
import {
  createMeshOrder,
  createMeshOrderDraft,
  updateMeshOrder,
} from "@/lib/actions/mesh-orders";
import type { ActivePromotion } from "@/lib/db/promotions";
import {
  meshPanelMatchesRuleSnapshot,
  type MeshPanelRuleSnapshot,
} from "@/lib/orders/mesh-draw-rules";
import {
  meshSystemProblems,
  type MeshSystemBand,
  type MeshSystemSpec,
} from "@/lib/orders/mesh-system";
import type { MeshInstallationFlags } from "@/lib/orders/mesh-panel-values";
import type { MeshCalcConfig } from "@/lib/pricing/order-quote";
import {
  meshOrderCreateSchema,
  meshOrderEditSchema,
  meshRoomNameErrors,
  type MeshOrderEditInput,
} from "@/lib/validation/mesh";

import { MeshLiveQuote } from "./mesh-live-quote";
import { makePanel, MeshRoomCard } from "./mesh-room-card";

// The MESH consultation form. Parallel to ConsultationForm rather than a branch
// inside it: the schemas, actions, line items and quote engine all differ,
// while the customer, pricing, room-shell and quick-add pieces are imported and
// genuinely shared.

type Mode = "create" | "edit";

type Props = {
  mode: Mode;
  meshConfig: MeshCalcConfig;
  // Only legacy orders receive null. An empty catalogue still requires unique rooms.
  installationFlags: Record<string, MeshInstallationFlags> | null;
  // The track-system matrix (§5.9). Kept separate from meshConfig because it is
  // a fabrication spec, not a pricing input — nothing here reaches the quote.
  systemBands: MeshSystemBand[];
  systemSpecs: MeshSystemSpec[];
  promotions?: ActivePromotion[];
  orderId?: string;
  defaultValues?: MeshOrderEditInput;
  /** Saved panel shapes used only to mirror the server's grandfathering pre-check. */
  panelRuleSnapshots?: Record<string, MeshPanelRuleSnapshot>;
  roomPhotos?: Record<string, UploaderPhoto[]>;
  appointment?: AppointmentPrefill;
  leadOptions?: CustomerLeadOption[];
  customerOptions?: ExistingCustomerOption[];
  pastCustomerOptions?: ExistingCustomerOption[];
  /** Phase 18 §C: the loaded customer's / lead's live lead (UI 13/14). */
  entryLead?: EntryLead | null;
  /** Today in Singapore, for the Add / New 30-day default. */
  today?: SgDate;
  /** PM 5: what this form saves — a quote until the deposit makes it an order. */
  savedNoun?: "Quote" | "Order";
};

// Recovery snapshots and field-array updates can briefly omit a label.
// Preserve indices and validate an absent name as blank without editing it.
function roomRoster(rooms: MeshOrderEditInput["rooms"] = []) {
  return Array.from(rooms, room => ({
    type: room?.type ?? "Other",
    label: typeof room?.label === "string" ? room.label : "",
  }));
}

const EMPTY_DEFAULTS: MeshOrderEditInput = {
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
    freight_mode: "sea",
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
      panels: [makePanel(0, true)],
    },
  ],
};

export function MeshConsultationForm({
  mode,
  meshConfig,
  installationFlags,
  systemBands,
  systemSpecs,
  promotions = [],
  orderId,
  defaultValues,
  panelRuleSnapshots,
  roomPhotos,
  appointment,
  leadOptions,
  customerOptions,
  pastCustomerOptions,
  entryLead = null,
  today,
  savedNoun = "Quote",
}: Props) {
  const [pending, startTransition] = useTransition();
  const router = useRouter();
  // Phase 18 §C: idempotency key, enquiry choice, walk-in source, same-line.
  const entry = useConsultationEntry(today ? defaultEnquiryChoice(entryLead, today) : null);
  const walkIn = mode === "create" && !appointment?.leadId && !appointment?.customerId;

  const schema =
    mode === "create" ? meshOrderCreateSchema : meshOrderEditSchema;
  const initial = defaultValues ?? (appointment ? {
    ...EMPTY_DEFAULTS,
    customer: { name: appointment.customer.name, salutation: appointment.customer.salutation ?? "", mobile: appointment.customer.mobile, email: appointment.customer.email ?? "" },
    order: {
      ...EMPTY_DEFAULTS.order,
      development: appointment.development ?? "",
      site_address: appointment.address ?? "",
    },
  } : EMPTY_DEFAULTS);

  const form = useForm<MeshOrderEditInput>({
    // Same reasoning as the curtain form: the Zod transforms make the output
    // shape diverge from the input shape, which is fine at runtime but not
    // statically reconcilable without threading transform types everywhere.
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
  const draftKey = formDraftKey(
    "mesh",
    mode,
    orderId ?? appointment?.id ?? appointment?.leadId ?? appointment?.customerId,
  );
  const { clearDraft } = useFormDraft(form, draftKey);
  const pendingPhotos = usePendingRoomPhotos();
  const [savedWithPhotos, setSavedWithPhotos] = useState<{ orderId: string; roomIds: string[]; roomKeys: string[] } | null>(null);

  async function finishPhotoUpload(saved: { orderId: string; roomIds: string[]; roomKeys: string[] }) {
    const failures = await pendingPhotos.upload(saved.roomKeys, saved.roomIds);
    if (failures > 0) {
      toast.error(`Consultation saved, but ${failures} photo(s) did not upload. Retry below.`);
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
    const action = draft ? createMeshOrderDraft : createMeshOrder;
    const result = await action({
      ...(payload as Record<string, unknown>),
      link_customer_id: linkCustomerId,
      ...entry.payload(walkIn),
    }, true);
    if (refused(result, draft, linkCustomerId)) return;
    setCollision(null);
    entry.setOffer(null);
    const saved = { ...result, roomKeys };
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

  const nameErrors = useWatch({
    control,
    name: "rooms",
    compute: (values) => installationFlags ? meshRoomNameErrors(roomRoster(values)) : [],
  });

  // Check raw values before the strict resolver can move focus to a different
  // field. Draft, link and enquiry retries must check the current roster too.
  function roomNamesValid() {
    if (!installationFlags) return true;
    const [first] = meshRoomNameErrors(roomRoster(getValues("rooms")));
    if (!first) return true;
    form.setFocus(first.path);
    document.activeElement?.scrollIntoView({ block: "center" });
    return false;
  }

  function handleQuickAdd(template: RoomTemplate) {
    const current = getValues("rooms") ?? [];
    let label = template.label;
    if (installationFlags) {
      // Check only the proposed name. An earlier conflict in a restored
      // draft must not prevent adding another room or renaming it later.
      const roster = roomRoster(current);
      let suffix = 2;
      while (meshRoomNameErrors([...roster, { type: template.type, label }])
        .some(error => error.path === `rooms.${current.length}.label`)) {
        label = `${template.label} ${suffix++}`;
      }
    } else if (template.type === "Bedroom") {
      const bedrooms = current.filter(room => room.type === "Bedroom").length;
      if (bedrooms) label = `Bedroom ${bedrooms + 1}`;
    }

    appendRoom({
      type: template.type,
      label,
      position: current.length,
      panels: [makePanel(0, installationFlags !== null)],
    });
  }

  // Positions are re-derived from array order on submit so a removed row never
  // leaves a gap the factory sheet would render as a missing panel.
  function normalise(values: MeshOrderEditInput): MeshOrderEditInput {
    return {
      ...values,
      rooms: (values.rooms ?? []).map((room, rIdx) => ({
        ...room,
        position: rIdx,
        panels: (room.panels ?? []).map((p, pIdx) => ({
          ...p,
          position: pIdx,
        })),
      })),
    };
  }

  function runAction(fn: () => Promise<unknown>, failMsg: string) {
    startTransition(async () => {
      try {
        await fn();
      } catch (e) {
        const msg = e instanceof Error ? e.message : "";
        // A server action redirect throws by design; it isn't a failure — it is
        // in fact the only success signal, so the recovery draft is dropped
        // here rather than before the call.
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
        toast.error(msg || failMsg);
      }
    });
  }

  // Link re-runs this save with the confirmed customer id; handleSubmit is
  // only invoked from event handlers.
  function submitFinal(linkCustomerId?: string) {
    if (!roomNamesValid()) return;
    return handleSubmit((values) => submitValues(values, linkCustomerId))();
  }

  function submitValues(values: MeshOrderEditInput, linkCustomerId?: string) {
    const payload = normalise(asFinalOrder(values));

    // An unbuildable panel blocks the save. The server action performs the same
    // check — that is the guarantee — but catching it here names the room and
    // panel instead of surfacing a bare action error after a round trip.
    const problems = meshSystemProblems(
      (payload.rooms ?? []).map((r) => ({
        panels: (r.panels ?? []).map((p) => {
          const shape = {
            categoryId: p.category_id || null,
            widthCm: p.width_cm ?? null,
            draw: p.draw ?? undefined,
            splitLeftCm: p.split_left_cm ?? null,
            splitRightCm: p.split_right_cm ?? null,
            openingType: p.opening_type ?? "window",
            isLShape: p.is_l_shape ?? false,
          };
          return {
            ...shape,
            exempt: meshPanelMatchesRuleSnapshot(
              shape,
              p.id ? panelRuleSnapshots?.[p.id] : undefined,
            ),
          };
        }),
      })),
      systemBands,
      meshConfig.book.rules,
    );
    if (problems.length > 0) {
      const p = problems[0];
      const room = payload.rooms?.[p.roomIndex];
      toast.error(
        `${room?.label ?? `Room ${p.roomIndex + 1}`}, panel ${
          p.panelIndex + 1
        }: ${p.message}`,
      );
      return;
    }

    runAction(async () => {
      if (mode === "edit") {
        if (!orderId) throw new Error("Missing order id for edit");
        const roomKeys = rooms.map((room) => room.id);
        // E-S2: submitting a draft runs the entry decision — the answers
        // to its offer (Add / second quote) travel with the edit.
        const result = await updateMeshOrder(
          orderId,
          { ...payload, link_customer_id: linkCustomerId, ...entry.payload(false) },
          true,
        );
        if (refused(result, false)) return;
        setCollision(null);
        entry.setOffer(null);
        if (pendingPhotos.hasPending) {
          result.roomIds.forEach((roomId, index) => {
            setValue(`rooms.${index}.id`, roomId, { shouldDirty: false });
          });
          const failures = await pendingPhotos.upload(roomKeys, result.roomIds);
          if (failures > 0) {
            toast.error(
              `${savedNoun} saved, but ${failures} ${failures === 1 ? "photo" : "photos"} failed to upload. Save changes to retry.`,
            );
            return;
          }
        }
        clearDraft();
        toast.success(
          pendingPhotos.hasPending ? `${savedNoun} and photos saved` : `${savedNoun} saved`,
        );
        router.push(`/orders/${orderId}`);
        return;
      }
      return createWithPhotos({
        ...payload,
        appointment_id: appointment?.id,
        lead_id: appointment?.leadId,
        customer_id: appointment?.leadId ? undefined : appointment?.customerId,
      }, false, linkCustomerId);
    }, "Save failed");
  }

  function saveAsDraft(linkCustomerId?: string) {
    if (!roomNamesValid()) return;
    // Raw current values — skip the strict resolver so partial input is
    // allowed. The draft action does its own relaxed validation.
    runAction(
      () => createWithPhotos({
        ...normalise(getValues()),
        appointment_id: appointment?.id,
        lead_id: appointment?.leadId,
        customer_id: appointment?.leadId ? undefined : appointment?.customerId,
      }, true, linkCustomerId),
      "Draft save failed",
    );
  }

  function handleCancel() {
    // Stop draft writes before resetting because reset notifies form watchers.
    clearDraft();
    form.reset();
    if (mode === "edit" && orderId) router.push(`/orders/${orderId}`);
    else router.back();
  }

  return (
    <FormProvider {...form}>
      <form onSubmit={(event) => { event.preventDefault(); void submitFinal(); }} inert={pending} aria-busy={pending}>
        {savedWithPhotos && (
          <div role="alert" className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm">
            <p>Your consultation is saved. Retry the remaining photos without creating another order.</p>
            <button type="button" disabled={pending} className="mt-2 min-h-11 rounded bg-teal-700 px-4 text-white" onClick={() => runAction(() => finishPhotoUpload(savedWithPhotos), "Photo upload failed")}>Retry photo upload</button>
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
            : <ExistingCustomerEntry lead={entryLead} entry={entry} productLine="mesh"
                onReopened={() => router.refresh()} onCancelReopen={revertPicker} />
            : undefined}
        />
        <EntryOfferNotice entry={entry} pending={pending} onRetry={(state: EntryOfferState) => {
          router.refresh();
          if (state.draft) saveAsDraft(state.linkCustomerId);
          else void submitFinal(state.linkCustomerId);
        }} />
        {collision && (
          <CustomerCollisionNotice
            refusal={collision.refusal}
            pending={pending}
            onLink={(customerId) => {
              if (collision.draft) saveAsDraft(customerId);
              else void submitFinal(customerId);
            }}
          />
        )}
        <PricingSection promotions={promotions} />

        <MeshLiveQuote
          config={meshConfig}
          showRecommendation={mode === "edit"}
        />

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
            <span className="text-xs text-slate-500">
              {rooms.length} {rooms.length === 1 ? "room" : "rooms"}
            </span>
          </div>

          <QuickAddRoomBar onAdd={handleQuickAdd} compactSticky />

          <div className="space-y-4">
            {rooms.map((room, rIdx) => {
              const formRoom = getValues(`rooms.${rIdx}`);
              const persistedRoomId =
                mode === "edit" ? formRoom?.id : undefined;
              const photoRoomId =
                persistedRoomId ??
                (mode === "create" ? formRoom?.template_room_id : undefined);
              return (
                <MeshRoomCard
                  key={room.id}
                  roomIndex={rIdx}
                  onRemove={() => {
                    pendingPhotos.discardRoom(room.id);
                    removeRoom(rIdx);
                  }}
                  nameError={nameErrors.find(error => error.path === `rooms.${rIdx}.label`)?.message}
                  installationFlags={installationFlags}
                  categories={meshConfig.categories}
                  colours={meshConfig.colours}
                  systemBands={systemBands}
                  systemSpecs={systemSpecs}
                  priceBook={meshConfig.book}
                  panelRuleSnapshots={panelRuleSnapshots}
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
                : "Create mesh quote"}
          </button>
        </FormActionBar>
        </fieldset>
      </form>
    </FormProvider>
  );
}
