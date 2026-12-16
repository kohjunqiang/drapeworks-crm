import type { ReactNode } from "react";

import type { RoomType } from "@/lib/db/schema";
import { windowLabel } from "@/lib/orders/window-label";

import { PhotoStrip, type PhotoTile } from "./photo-strip";
import {
  SummaryTableCell,
  summaryTableBodyClass,
  summaryTableHeadClass,
  summaryTableRowClass,
} from "./responsive-summary-table";

type WindowSummary = {
  position: number;
  /** Editable per-window location label; falls back to "Window N". */
  label?: string | null;
  /** Track-only window — a rail supplied and installed with no covering. */
  track_only?: boolean;
  track_kind?: string | null;
  /** Per-window detail photos (signed tiles). */
  photos?: PhotoTile[];
  width_cm: number | null;
  height_cm: number | null;
  installation_width_cm?: number | null;
  installation_height_cm?: number | null;
  /** True when ops corrected the installation size on the booking. */
  installation_overridden?: boolean;
  notes: string | null;
  side_installation?: boolean;
  no_installation?: boolean;
  overlap_tracks_attachment?: boolean;
  day_track_required?: boolean;
  night_track_required?: boolean;
  draw: string | null;
  split_left_cm?: number | null;
  split_right_cm?: number | null;
  /** The add-ons this window carries, by name, in catalogue order. */
  addon_labels?: string[];
  combo_label?: string | null;
  day_curtain_label?: string | null;
  day_curtain_photo_url?: string | null;
  night_curtain_label?: string | null;
  night_curtain_photo_url?: string | null;
  // A blind occupies the window instead of curtains. Flagged explicitly rather
  // than inferred from blind_label, so an unselected blind still renders as a
  // blind row instead of silently reappearing as an empty curtain.
  is_blind?: boolean;
  blind_label?: string | null;
  blind_photo_url?: string | null;
};

type Props = {
  label: string;
  type: RoomType;
  windows: WindowSummary[];
  photos: PhotoTile[];
  /** Ops room-level installation note saved on the booking. */
  roomNote?: string | null;
  orderControls?: ReactNode;
  /**
   * Order page only: an editable room-photo section (OrderRoomPhotos) that
   * replaces the read-only strip. Absent — as on the installer page — the
   * photos render read-only exactly as before.
   */
  photoManager?: ReactNode;
  /** Public installer jobs stack each opening below md; internal pages keep the table. */
  stackTablesOnMobile?: boolean;
};

function dim(a: number | null, b: number | null): string {
  if (a == null && b == null) return "—";
  return `${a ?? "—"} × ${b ?? "—"}`;
}

// First cell of every window row: the consultant's location label (or the
// "Window N" fallback) plus the window's own detail photos when it has any.
function WindowCell({ w }: { w: WindowSummary }) {
  return (
    <div>
      <span className="font-medium text-slate-800">
        {windowLabel(w.position, w.label)}
      </span>
      {(w.photos ?? []).length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {(w.photos ?? []).map((p) => (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              key={p.id}
              src={p.signedUrl}
              alt={p.originalName ?? "Window detail photo"}
              className="h-10 w-10 rounded border border-slate-200 object-cover"
            />
          ))}
        </div>
      )}
    </div>
  );
}

function responsiveTableClass(stackedOnMobile: boolean): string {
  return stackedOnMobile
    ? "block w-full text-sm md:table md:min-w-[640px] md:text-xs"
    : "w-full text-xs min-w-[640px]";
}

// Track-only windows read as a rail job, not a covering — separate table,
// the same way blinds already split out.
function TrackTable({
  windows,
  stackTablesOnMobile,
}: {
  windows: WindowSummary[];
  stackTablesOnMobile: boolean;
}) {
  const hasInstallation = windows.some(
    (w) =>
      w.installation_width_cm != null || w.installation_height_cm != null,
  );
  return (
    <table className={responsiveTableClass(stackTablesOnMobile)}>
      <thead className={summaryTableHeadClass(stackTablesOnMobile, "text-slate-500")}>
        <tr>
          <th className="text-left px-4 py-2 font-medium">Window</th>
          <th className="text-left px-4 py-2 font-medium">Track</th>
          <th className="text-left px-4 py-2 font-medium">Measured W × H</th>
          {hasInstallation && (
            <th className="text-left px-4 py-2 font-medium">
              Installation W × H
            </th>
          )}
          <th className="text-left px-4 py-2 font-medium">Add-ons</th>
          <th className="text-left px-4 py-2 font-medium">
            Installation note
          </th>
        </tr>
      </thead>
      <tbody className={summaryTableBodyClass(stackTablesOnMobile, "text-slate-700")}>
        {windows.map((w) => (
          <tr
            key={w.position}
            className={summaryTableRowClass(stackTablesOnMobile, "border-t border-slate-100")}
          >
            <SummaryTableCell label="Window" stackedOnMobile={stackTablesOnMobile}>
              <WindowCell w={w} />
            </SummaryTableCell>
            <SummaryTableCell label="Track" stackedOnMobile={stackTablesOnMobile}>
              Track only —{" "}
              {w.track_kind === "double" ? "double" : "single"} track
            </SummaryTableCell>
            <SummaryTableCell label="Measured W × H" stackedOnMobile={stackTablesOnMobile}>
              {dim(w.width_cm, w.height_cm)}
            </SummaryTableCell>
            {hasInstallation && (
              <SummaryTableCell
                label="Installation W × H"
                stackedOnMobile={stackTablesOnMobile}
                className="font-medium text-slate-900"
                title={
                  w.installation_overridden
                    ? "Installation correction — original measurement unchanged"
                    : undefined
                }
              >
                <span className={w.installation_overridden ? "text-teal-700" : undefined}>
                  {dim(w.installation_width_cm ?? null, w.installation_height_cm ?? null)}
                </span>
              </SummaryTableCell>
            )}
            <SummaryTableCell
              label="Add-ons"
              stackedOnMobile={stackTablesOnMobile}
              className="text-slate-600"
            >
              {w.addon_labels?.join(", ") || "—"}
            </SummaryTableCell>
            <SummaryTableCell
              label="Installation note"
              stackedOnMobile={stackTablesOnMobile}
              className="text-slate-500 whitespace-pre-wrap"
            >
              {[
                w.side_installation ? "Side installation" : null,
                w.overlap_tracks_attachment
                  ? "Overlap tracks / attachment"
                  : null,
                w.notes,
              ]
                .filter(Boolean)
                .join(" · ") || "—"}
            </SummaryTableCell>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// Curtain-type cell: small hero thumbnail + label. Em-dash when unselected.
function CurtainCell({
  label,
  photoUrl,
}: {
  label?: string | null;
  photoUrl?: string | null;
}) {
  if (!label) return <span>—</span>;
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-2 md:min-w-auto md:max-w-none">
      {photoUrl ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={photoUrl}
          alt={label}
          className="w-8 h-8 rounded object-cover border border-slate-200 flex-shrink-0"
        />
      ) : null}
      <span className="min-w-0 break-words md:min-w-auto md:break-normal">{label}</span>
    </span>
  );
}

// Blinds table. Separate from the curtain tables because the columns genuinely
// differ — one covering and a control side.
function BlindTable({
  windows,
  stackTablesOnMobile,
}: {
  windows: WindowSummary[];
  stackTablesOnMobile: boolean;
}) {
  const hasInstallation = windows.some(
    (w) =>
      w.installation_width_cm != null || w.installation_height_cm != null,
  );
  return (
    <table className={responsiveTableClass(stackTablesOnMobile)}>
      <thead className={summaryTableHeadClass(stackTablesOnMobile, "text-slate-500")}>
        <tr>
          <th className="text-left px-4 py-2 font-medium">Window</th>
          <th className="text-left px-4 py-2 font-medium">Blind</th>
          <th className="text-left px-4 py-2 font-medium">Measured W × H</th>
          {hasInstallation && (
            <th className="text-left px-4 py-2 font-medium">
              Installation W × H
            </th>
          )}
          <th className="text-left px-4 py-2 font-medium">Control side</th>
          <th className="text-left px-4 py-2 font-medium">Add-ons</th>
          <th className="text-left px-4 py-2 font-medium">
            Installation note
          </th>
        </tr>
      </thead>
      <tbody className={summaryTableBodyClass(stackTablesOnMobile, "text-slate-700")}>
        {windows.map((w) => (
          <tr
            key={w.position}
            className={summaryTableRowClass(stackTablesOnMobile, "border-t border-slate-100")}
          >
            <SummaryTableCell label="Window" stackedOnMobile={stackTablesOnMobile}>
              <WindowCell w={w} />
            </SummaryTableCell>
            <SummaryTableCell label="Blind" stackedOnMobile={stackTablesOnMobile}>
              <CurtainCell label={w.blind_label} photoUrl={w.blind_photo_url} />
            </SummaryTableCell>
            <SummaryTableCell label="Measured W × H" stackedOnMobile={stackTablesOnMobile}>
              {dim(w.width_cm, w.height_cm)}
            </SummaryTableCell>
            {hasInstallation && (
              <SummaryTableCell
                label="Installation W × H"
                stackedOnMobile={stackTablesOnMobile}
                className="font-medium text-slate-900"
                title={
                  w.installation_overridden
                    ? "Installation correction — original measurement unchanged"
                    : undefined
                }
              >
                <span className={w.installation_overridden ? "text-teal-700" : undefined}>
                  {dim(w.installation_width_cm ?? null, w.installation_height_cm ?? null)}
                </span>
              </SummaryTableCell>
            )}
            <SummaryTableCell label="Control side" stackedOnMobile={stackTablesOnMobile}>
              {w.draw === "Single Left"
                ? "Left"
                : w.draw === "Single Right"
                  ? "Right"
                  : "—"}
            </SummaryTableCell>
            <SummaryTableCell
              label="Add-ons"
              stackedOnMobile={stackTablesOnMobile}
              className="text-slate-600"
            >
              {w.addon_labels?.join(", ") || "—"}
            </SummaryTableCell>
            <SummaryTableCell
              label="Installation note"
              stackedOnMobile={stackTablesOnMobile}
              className="text-slate-500 whitespace-pre-wrap"
            >
              {[
                w.side_installation ? "Side installation" : null,
                w.no_installation ? "No installation" : null,
                w.notes,
              ]
                .filter(Boolean)
                .join(" · ") || "—"}
            </SummaryTableCell>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function RoomSummaryCard({ label, windows, photos, roomNote, orderControls, photoManager, stackTablesOnMobile = false }: Props) {
  // A room can mix all three — curtains on one window, a blind on the next, a
  // bare rail on the third — so the split is per window, not per room.
  const blindWindows = windows.filter((w) => w.is_blind && !w.track_only);
  const trackWindows = windows.filter((w) => w.track_only);
  const curtainWindows = windows.filter((w) => !w.is_blind && !w.track_only);
  const hasCurtainInstallation = curtainWindows.some(
    (w) =>
      w.installation_width_cm != null || w.installation_height_cm != null,
  );
  return (
    <div className="border border-slate-200 rounded mb-3 overflow-hidden">
      <div className="flex items-center justify-between gap-3 bg-slate-50 px-4 py-2 text-sm font-semibold text-slate-800">
        <span className="min-w-0 break-words">{label}</span>
        {orderControls}
      </div>
      {roomNote ? (
        <p className="border-b border-slate-100 bg-slate-50 px-4 pb-2 text-xs text-slate-600 break-words">
          <span className="font-medium text-slate-700">Room note:</span>{" "}
          {roomNote}
        </p>
      ) : null}
      <div className="overflow-x-auto">
        {curtainWindows.length > 0 && (
          <table className={responsiveTableClass(stackTablesOnMobile)}>
            <thead className={summaryTableHeadClass(stackTablesOnMobile, "text-slate-500")}>
              <tr>
                <th className="text-left px-4 py-2 font-medium">Window</th>
                <th className="text-left px-4 py-2 font-medium">Day Curtain</th>
                <th className="text-left px-4 py-2 font-medium">
                  Night Curtain
                </th>
                <th className="text-left px-4 py-2 font-medium">
                  Measured W × H
                </th>
                {hasCurtainInstallation && (
                  <th className="text-left px-4 py-2 font-medium">
                    Installation W × H
                  </th>
                )}
                <th className="text-left px-4 py-2 font-medium">Draw</th>
                <th className="text-left px-4 py-2 font-medium">Add-ons</th>
                <th className="text-left px-4 py-2 font-medium">
                  Installation note
                </th>
              </tr>
            </thead>
            <tbody className={summaryTableBodyClass(stackTablesOnMobile, "text-slate-700")}>
              {curtainWindows.map((w) => (
                <tr
                  key={w.position}
                  className={summaryTableRowClass(stackTablesOnMobile, "border-t border-slate-100")}
                >
                  <SummaryTableCell label="Window" stackedOnMobile={stackTablesOnMobile}>
                    <WindowCell w={w} />
                  </SummaryTableCell>
                  <SummaryTableCell label="Day Curtain" stackedOnMobile={stackTablesOnMobile}>
                    <CurtainCell
                      label={w.day_curtain_label}
                      photoUrl={w.day_curtain_photo_url}
                    />
                    {w.day_curtain_label && (
                      <span className="mt-1 block text-[11px] text-slate-500">
                        {w.day_track_required === false ? "No new track needed" : "New track required"}
                      </span>
                    )}
                  </SummaryTableCell>
                  <SummaryTableCell label="Night Curtain" stackedOnMobile={stackTablesOnMobile}>
                    <CurtainCell
                      label={w.night_curtain_label}
                      photoUrl={w.night_curtain_photo_url}
                    />
                    {w.night_curtain_label && (
                      <span className="mt-1 block text-[11px] text-slate-500">
                        {w.night_track_required === false ? "No new track needed" : "New track required"}
                      </span>
                    )}
                  </SummaryTableCell>
                  <SummaryTableCell label="Measured W × H" stackedOnMobile={stackTablesOnMobile}>
                    {dim(w.width_cm, w.height_cm)}
                  </SummaryTableCell>
                  {hasCurtainInstallation && (
                    <SummaryTableCell
                      label="Installation W × H"
                      stackedOnMobile={stackTablesOnMobile}
                      className="font-medium text-slate-900"
                      title={
                        w.installation_overridden
                          ? "Installation correction — original measurement unchanged"
                          : undefined
                      }
                    >
                      <span className={w.installation_overridden ? "text-teal-700" : undefined}>
                        {dim(
                          w.installation_width_cm ?? null,
                          w.installation_height_cm ?? null,
                        )}
                      </span>
                    </SummaryTableCell>
                  )}
                  <SummaryTableCell label="Draw" stackedOnMobile={stackTablesOnMobile}>
                    {w.draw ?? "—"}
                    {w.draw === "Double" &&
                      w.split_left_cm != null &&
                      w.split_right_cm != null && (
                        <span className="block text-[11px] text-slate-500">
                          L {w.split_left_cm} cm · R {w.split_right_cm} cm
                        </span>
                      )}
                  </SummaryTableCell>
                  <SummaryTableCell
                    label="Add-ons"
                    stackedOnMobile={stackTablesOnMobile}
                    className="text-slate-600"
                  >
                    <div className="flex flex-col gap-1">
                      <span>{w.addon_labels?.join(", ") || "—"}</span>
                      {w.combo_label && (
                        <span className="inline-flex w-fit items-center gap-1 rounded bg-amber-50 border border-amber-200 px-1.5 py-0.5 text-[11px] text-amber-800">
                          🏷 {w.combo_label}
                        </span>
                      )}
                    </div>
                  </SummaryTableCell>
                  <SummaryTableCell
                    label="Installation note"
                    stackedOnMobile={stackTablesOnMobile}
                    className="text-slate-500 whitespace-pre-wrap"
                  >
                    {[
                      w.side_installation ? "Side installation" : null,
                      w.no_installation ? "No installation" : null,
                      w.overlap_tracks_attachment
                        ? "Overlap tracks / attachment"
                        : null,
                      w.notes,
                    ]
                      .filter(Boolean)
                      .join(" · ") || "—"}
                  </SummaryTableCell>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {blindWindows.length > 0 && (
          <BlindTable windows={blindWindows} stackTablesOnMobile={stackTablesOnMobile} />
        )}
        {trackWindows.length > 0 && (
          <TrackTable windows={trackWindows} stackTablesOnMobile={stackTablesOnMobile} />
        )}
      </div>
      {photoManager ?? <PhotoStrip photos={photos} />}
    </div>
  );
}
