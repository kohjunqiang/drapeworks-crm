import { Fragment, type ReactNode } from "react";

import { meshMountSurface } from "@/lib/orders/mesh-panel-values";
import type { RoomType } from "@/lib/db/schema";

import { PhotoStrip, type PhotoTile } from "./photo-strip";

// The mesh equivalent of RoomSummaryCard. A panel and a curtain window share no
// columns, so this is a parallel component rather than a branch inside that one.

export type MeshPanelSummary = {
  id: string;
  position: number;
  /** Consultant-written window name; unnamed panels show only their number. */
  label?: string | null;
  category_name: string | null;
  colour_name: string | null;
  width_cm: number | null;
  height_cm: number | null;
  installation_width_cm?: number | null;
  installation_height_cm?: number | null;
  /** True when ops corrected the installation size on the booking. */
  installation_overridden?: boolean;
  /** Frozen PO size, kept beside the resolved installation size for hints. */
  frozen_width_cm?: number | null;
  frozen_height_cm?: number | null;
  has_window: boolean;
  has_inset_horizontal: boolean;
  has_inset_vertical: boolean;
  draw: string | null;
  /** Derived from width and draw at render time, never stored (§5.9). */
  system: string | null;
  /** Beyond the priced matrix on a warn category: the vendor chooses hardware. */
  system_vendor_decides?: boolean;
  opening_type?: "window" | "sliding_door";
  is_l_shape?: boolean;
  /** Non-blocking category-rule and vendor notes for internal order display. */
  rule_notices?: string[];
  /** Cut sizes after the hardware, in cm. Derived alongside the system. */
  trackCm: string | null;
  dropCm: string | null;
  split_left_cm: number | null;
  split_right_cm: number | null;
  notes: string | null;
};

type Props = {
  label: string;
  type: RoomType;
  panels: MeshPanelSummary[];
  photos: PhotoTile[];
  /** Ops room-level installation note saved on the booking. */
  roomNote?: string | null;
  orderControls?: ReactNode;
  /** Internal pages show priced-range/grandfather notices; installer output does not. */
  showRuleNotices?: boolean;
  /**
   * Order page only: an editable room-photo section (OrderRoomPhotos), shown
   * even before the room has any photos. Absent — as on the installer page —
   * the photos render read-only exactly as before.
   */
  photoManager?: ReactNode;
};

const cm = (v: number | null): string => (v == null ? "—" : `${v}`);

function dims(p: MeshPanelSummary): string {
  if (p.width_cm == null && p.height_cm == null) return "—";
  return `${cm(p.width_cm)} × ${cm(p.height_cm)}`;
}

function installationDims(p: MeshPanelSummary): string {
  if (
    p.installation_width_cm == null &&
    p.installation_height_cm == null
  ) {
    return "—";
  }
  return `${cm(p.installation_width_cm ?? null)} × ${cm(p.installation_height_cm ?? null)}`;
}

/** Area in m², shown alongside the raw measurements. Null until both are set. */
function areaSqm(p: MeshPanelSummary): string | null {
  if (p.width_cm == null || p.height_cm == null) return null;
  return ((p.width_cm * p.height_cm) / 10_000).toFixed(2);
}

// Two axes, two different constraints, so they are named rather than collapsed
// into one "inset" marker: only the horizontal one shortens the track.
function insetLabel(p: MeshPanelSummary): string | null {
  if (p.has_inset_horizontal && p.has_inset_vertical) return "inset H+V";
  if (p.has_inset_horizontal) return "inset H";
  if (p.has_inset_vertical) return "inset V";
  return null;
}

// A split only exists for a double draw, and the server nulls it otherwise, so
// an absent split here is genuinely absent rather than merely hidden.
function split(p: MeshPanelSummary): string {
  if (p.split_left_cm == null && p.split_right_cm == null) return "—";
  return `${cm(p.split_left_cm)} + ${cm(p.split_right_cm)}`;
}

export function MeshRoomSummaryCard({ label, type, panels, photos, roomNote, orderControls, showRuleNotices = true, photoManager }: Props) {
  const hasInstallation = panels.some(
    (panel) =>
      panel.installation_width_cm != null ||
      panel.installation_height_cm != null,
  );
  return (
    <div className="border border-slate-200 rounded-lg overflow-hidden mb-4">
      <div className="bg-slate-50 px-4 py-2.5 border-b border-slate-200 flex items-center justify-between gap-2">
        <span className="font-medium text-slate-900 text-sm">{label}</span>
        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-500">{type}</span>
          {orderControls}
        </div>
      </div>

      {roomNote ? (
        <p className="border-b border-slate-100 bg-slate-50 px-4 py-2 text-xs text-slate-600">
          <span className="font-medium text-slate-700">Room note:</span>{" "}
          {roomNote}
        </p>
      ) : null}

      <div className="overflow-x-auto">
        <table className="w-full text-sm min-w-[44rem]">
          <thead className="bg-white border-b border-slate-100 text-slate-500">
            <tr>
              <th className="text-left px-4 py-2 font-medium w-16">#</th>
              <th className="text-left px-4 py-2 font-medium">Category</th>
              <th className="text-left px-4 py-2 font-medium">Colour</th>
              <th className="text-left px-4 py-2 font-medium">
                Measured W × H (cm)
              </th>
              {hasInstallation && (
                <th className="text-left px-4 py-2 font-medium">
                  Installation W × H (cm)
                </th>
              )}
              <th className="text-left px-4 py-2 font-medium">Area (m²)</th>
              <th className="text-left px-4 py-2 font-medium">Fixing to</th>
              <th className="text-left px-4 py-2 font-medium">Draw</th>
              <th className="text-left px-4 py-2 font-medium">System</th>
              <th className="text-left px-4 py-2 font-medium">
                Track × drop (cm)
              </th>
              <th className="text-left px-4 py-2 font-medium">Split (cm)</th>
              <th className="text-left px-4 py-2 font-medium">Notes</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {panels.map((p, i) => (
              <Fragment key={p.id}>
              <tr>
                <td className="px-4 py-2 text-slate-500">
                  {i + 1}
                  {p.label?.trim() && (
                    <span className="mt-0.5 block min-w-[7rem] font-medium text-slate-800">
                      {p.label.trim()}
                    </span>
                  )}
                </td>
                <td className="px-4 py-2 text-slate-900">
                  <span className="block">{p.category_name ?? "—"}</span>
                  {(p.opening_type === "sliding_door" || p.is_l_shape) && (
                    <span className="mt-1 flex flex-wrap gap-1">
                      {p.opening_type === "sliding_door" && (
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600">
                          Sliding door
                        </span>
                      )}
                      {p.is_l_shape && (
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600">
                          L shape
                        </span>
                      )}
                    </span>
                  )}
                </td>
                <td className="px-4 py-2 text-slate-600">
                  {p.colour_name ?? "—"}
                </td>
                <td className="px-4 py-2 text-slate-600">
                  <span className="inline-flex items-center gap-1.5">
                    {dims(p)}
                    {/* Rides with the size rather than getting its own column,
                        because that is what it constrains: made to size, no
                        overhang. */}
                    {insetLabel(p) && (
                      <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600">
                        {insetLabel(p)}
                      </span>
                    )}
                  </span>
                </td>
                {hasInstallation && (
                  <td
                    className="px-4 py-2 font-medium text-slate-900 tabular-nums"
                    title={
                      p.installation_overridden
                        ? "Installation correction — original measurement unchanged"
                        : undefined
                    }
                  >
                    <span className={p.installation_overridden ? "text-teal-700" : undefined}>
                      {installationDims(p)}
                    </span>
                  </td>
                )}
                <td className="px-4 py-2 text-slate-600 tabular-nums">
                  {areaSqm(p) ?? "—"}
                </td>
                <td className="px-4 py-2 text-slate-600">
                  {p.has_window ? (
                    meshMountSurface(true)
                  ) : (
                    // The exception, so it earns emphasis: the handyman needs
                    // to arrive with wall plugs rather than self-tappers.
                    <span className="font-medium text-amber-700">
                      {meshMountSurface(false)}
                    </span>
                  )}
                </td>
                <td className="px-4 py-2 text-slate-600">{p.draw ?? "—"}</td>
                <td className="px-4 py-2 font-medium text-slate-900">
                  {p.system_vendor_decides ? (
                    <span className="inline-block rounded bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-800">
                      Track system: decided by vendor
                    </span>
                  ) : (
                    p.system ?? "—"
                  )}
                </td>
                {/* The mesh's cut size. The two belong together — they are
                    what the factory works to — so they share a column rather
                    than widening the table further. */}
                <td className="px-4 py-2 font-medium text-slate-900 tabular-nums">
                  {p.trackCm == null && p.dropCm == null
                    ? "—"
                    : `${p.trackCm ?? "—"} × ${p.dropCm ?? "—"}`}
                </td>
                <td className="px-4 py-2 text-slate-600">{split(p)}</td>
                <td className="px-4 py-2 text-slate-500">{p.notes ?? "—"}</td>
              </tr>
              {showRuleNotices && (p.rule_notices?.length ?? 0) > 0 && (
                <tr className="bg-amber-50/70">
                  <td colSpan={hasInstallation ? 12 : 11} className="px-4 py-2">
                    <ul className="space-y-0.5 text-xs text-amber-900">
                      {p.rule_notices!.map((notice) => (
                        <li key={notice}>{notice}</li>
                      ))}
                    </ul>
                  </td>
                </tr>
              )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>

      {panels.length === 0 && (
        <div className="px-4 py-6 text-center text-sm text-slate-500">
          No panels recorded for this room.
        </div>
      )}

      {photoManager ??
        (photos.length > 0 && (
          <div className="px-4 py-3 border-t border-slate-100">
            <PhotoStrip photos={photos} />
          </div>
        ))}
    </div>
  );
}
