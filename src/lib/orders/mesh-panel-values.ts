import type {
  MeshInstallationInput,
  MESH_DRAW_VALUES,
  MESH_OPENING_TYPE_VALUES,
} from "@/lib/validation/mesh";

type MeshDraw = (typeof MESH_DRAW_VALUES)[number];
type MeshOpeningType = (typeof MESH_OPENING_TYPE_VALUES)[number];

// The subset of validated-panel fields the DB mapping reads. Accepts create,
// edit and draft panel shapes structurally so all three persistence paths share
// one mapping — the same arrangement as windowValues for curtains.
export type MeshPanelLike = MeshInstallationInput & {
  label?: string | null;
  category_id?: string;
  colour_id?: string;
  width_cm?: number | null;
  height_cm?: number | null;
  has_window?: boolean;
  has_inset_horizontal?: boolean;
  has_inset_vertical?: boolean;
  draw?: MeshDraw;
  split_left_cm?: number | null;
  split_right_cm?: number | null;
  opening_type?: MeshOpeningType;
  is_l_shape?: boolean;
  draw_rules_exempt?: boolean;
  notes?: string;
};

export type MeshInstallationFlags = {
  drill_holes: boolean;
  allows_support_frame: boolean;
  allows_track_choice: boolean;
  allows_door_choice: boolean;
  allows_invert: boolean;
  po_requires_blind_choice: boolean;
};

export type MeshPanelColumnValues = Required<MeshInstallationInput> & {
  position: number;
  label: string | null;
  category_id: string | null;
  colour_id: string | null;
  width_cm: number | null;
  height_cm: number | null;
  has_window: boolean;
  has_inset_horizontal: boolean;
  has_inset_vertical: boolean;
  draw: MeshDraw | null;
  split_left_cm: number | null;
  split_right_cm: number | null;
  opening_type: MeshOpeningType;
  is_l_shape: boolean;
  draw_rules_exempt: boolean;
  notes: string | null;
};

/**
 * What the handyman screws the frame to. Derived from `has_window` rather than
 * stored alongside it — one fact, one column. The mesh fixes to the window
 * grille; an opening with no window has no grille, so it goes to the wall.
 */
export function meshMountSurface(hasWindow: boolean): string {
  return hasWindow ? "Window grille" : "Wall";
}

export function meshPanelValues(
  panel: MeshPanelLike,
  position: number,
  flags: MeshInstallationFlags | null = null,
): MeshPanelColumnValues {
  // Only a double draw splits into two leaves. Everything else has no split,
  // and stale values from a draw the consultant changed their mind about must
  // not survive on the row — the factory reads these.
  //
  // Enforced HERE, server-side, rather than by the form hiding the fields: the
  // form is not the only writer.
  const isDouble = panel.draw === "Double";
  const frame = flags?.allows_support_frame ? (panel.has_support_frame ?? null) : null;

  return {
    position,
    // The consultant's window name, verbatim. Blank (or whitespace) is
    // "unnamed", which every display renders as the positional "Panel N".
    label: panel.label?.trim() || null,
    category_id: panel.category_id ?? null,
    colour_id: panel.colour_id ?? null,
    width_cm: panel.width_cm ?? null,
    height_cm: panel.height_cm ?? null,
    // Whether there is a window, and therefore a grille to screw the frame to.
    // Absent means yes — the normal installation, matching the column default.
    has_window: panel.has_window ?? true,
    // Set into the wall: make it to size, no overhang. Absent means no inset.
    // Horizontal also shortens the track by the system's clearance (§5.9).
    has_inset_horizontal: panel.has_inset_horizontal ?? false,
    has_inset_vertical: panel.has_inset_vertical ?? false,
    draw: panel.draw ?? null,
    split_left_cm: isDouble ? (panel.split_left_cm ?? null) : null,
    split_right_cm: isDouble ? (panel.split_right_cm ?? null) : null,
    opening_type: panel.opening_type ?? "window",
    is_l_shape: panel.is_l_shape ?? false,
    draw_rules_exempt: panel.draw_rules_exempt ?? false,
    notes: panel.notes || null,
    top_track_install: flags?.drill_holes ? (panel.top_track_install ?? null) : null,
    bottom_track_install: flags?.drill_holes ? (panel.bottom_track_install ?? null) : null,
    top_track_concrete: flags?.drill_holes ? (panel.top_track_concrete ?? null) : null,
    bottom_track_concrete: flags?.drill_holes ? (panel.bottom_track_concrete ?? null) : null,
    has_support_frame: frame,
    frame_top_install: frame ? (panel.frame_top_install ?? null) : null,
    frame_bottom_install: frame ? (panel.frame_bottom_install ?? null) : null,
    frame_side_install: frame ? (panel.frame_side_install ?? null) : null,
    track_width: flags?.allows_track_choice ? (panel.track_width ?? null) : null,
    door_base: flags?.allows_door_choice ? (panel.door_base ?? null) : null,
    is_inverted: flags?.allows_invert ? (panel.is_inverted ?? null) : null,
    blind_code: flags?.po_requires_blind_choice ? (panel.blind_code ?? null) : null,
  };
}
