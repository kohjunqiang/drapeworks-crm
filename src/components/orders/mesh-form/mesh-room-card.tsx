"use client";

import { useFieldArray, useFormContext } from "react-hook-form";

import type {
  PendingUploaderPhoto,
  UploaderPhoto,
} from "@/components/orders/photo-uploader";
import {
  LineItemRow,
  RoomShell,
} from "@/components/orders/consultation-form/room-shell";
import type { MeshInstallationFlags } from "@/lib/orders/mesh-panel-values";
import type { MeshPanelRuleSnapshot } from "@/lib/orders/mesh-draw-rules";
import type {
  MeshSystemBand,
  MeshSystemSpec,
} from "@/lib/orders/mesh-system";
import type { MeshPriceBook } from "@/lib/pricing/mesh-calculator";
import type { MeshCatalogueOption } from "@/lib/pricing/order-quote";
import type { MeshOrderEditInput } from "@/lib/validation/mesh";

import { MeshPanelFields } from "./mesh-panel-fields";

// The MESH room card. Owns the panels field array; RoomShell holds the room
// type, label, photos and remove button shared with curtains.
//
// There is no room-type sync effect here: the toilet/regular variant split is a
// curtain concept. A mesh panel is the same shape in every room.

type Props = {
  roomIndex: number;
  nameError?: string;
  installationFlags: Record<string, MeshInstallationFlags> | null;
  onRemove: () => void;
  categories: MeshCatalogueOption[];
  colours: MeshCatalogueOption[];
  systemBands: MeshSystemBand[];
  systemSpecs: MeshSystemSpec[];
  priceBook: MeshPriceBook;
  panelRuleSnapshots?: Record<string, MeshPanelRuleSnapshot>;
  mode: "create" | "edit";
  roomId?: string;
  photos?: UploaderPhoto[];
  pendingPhotos?: PendingUploaderPhoto[];
  photosDisabled?: boolean;
  onAddPendingPhotos?: (files: File[]) => void;
  onRemovePendingPhoto?: (photoId: string) => void;
};

// Explicit nulls keep a replacement panel from inheriting the installation
// answers of a deleted panel at the same field-array index.
export function makePanel(position: number, installationEnabled: boolean) {
  return {
    position,
    label: "",
    category_id: "",
    colour_id: "",
    width_cm: null,
    height_cm: null,
    has_window: true,
    has_inset_horizontal: false,
    has_inset_vertical: false,
    draw: undefined,
    split_left_cm: null,
    split_right_cm: null,
    opening_type: "window" as const,
    is_l_shape: false,
    notes: "",
    ...(installationEnabled ? {
      top_track_install: null,
      bottom_track_install: null,
      top_track_concrete: null,
      bottom_track_concrete: null,
      has_support_frame: null,
      frame_top_install: null,
      frame_bottom_install: null,
      frame_side_install: null,
      track_width: null,
      door_base: null,
      is_inverted: null,
      blind_code: null,
    } : {}),
  };
}

export function MeshRoomCard({
  roomIndex,
  nameError,
  installationFlags,
  onRemove,
  categories,
  colours,
  systemBands,
  systemSpecs,
  priceBook,
  panelRuleSnapshots,
  mode,
  roomId,
  photos,
  pendingPhotos,
  photosDisabled,
  onAddPendingPhotos,
  onRemovePendingPhoto,
}: Props) {
  const { control } = useFormContext<MeshOrderEditInput>();

  const { fields, append, remove } = useFieldArray({
    control,
    name: `rooms.${roomIndex}.panels`,
  });

  function addPanel() {
    append(makePanel(fields.length, installationFlags !== null));
  }

  return (
    <RoomShell
      roomIndex={roomIndex}
      onRemove={onRemove}
      mode={mode}
      roomId={roomId}
      allowPendingPhotosOnCreate
      photos={photos}
      pendingPhotos={pendingPhotos}
      photosDisabled={photosDisabled}
      onAddPendingPhotos={onAddPendingPhotos}
      onRemovePendingPhoto={onRemovePendingPhoto}
      labelPlaceholder="e.g. Bedroom 1 (window facing corridor)"
    >
      {nameError && <p role="alert" className="text-sm text-red-700">{nameError}</p>}
      {fields.map((field, pIdx) => (
        <LineItemRow
          key={field.id}
          label="Panel"
          index={pIdx}
          total={fields.length}
          onRemove={() => remove(pIdx)}
        >
          <MeshPanelFields
            roomIndex={roomIndex}
            panelIndex={pIdx}
            installationFlags={installationFlags}
            categories={categories}
            colours={colours}
            systemBands={systemBands}
            systemSpecs={systemSpecs}
            priceBook={priceBook}
            panelRuleSnapshots={panelRuleSnapshots}
          />
        </LineItemRow>
      ))}
      <button
        type="button"
        onClick={addPanel}
        className="text-xs text-teal-700 hover:text-teal-800 font-medium"
      >
        + Add another panel in this room
      </button>
    </RoomShell>
  );
}
