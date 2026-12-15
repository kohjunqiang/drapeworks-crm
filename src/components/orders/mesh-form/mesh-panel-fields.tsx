"use client";

import { Controller, useFormContext, useFormState, useWatch } from "react-hook-form";

import { AppSelect, FormSelect } from "@/components/ui/app-select";
import { MESH_BLIND_CHOICES } from "@/lib/orders/mesh-blind-choices";
import { meshPanelValues, type MeshInstallationFlags } from "@/lib/orders/mesh-panel-values";
import { MeshSurchargeBadge } from "@/components/mesh/mesh-surcharge-badge";
import {
  checkMeshPanelRules,
  meshPanelMatchesRuleSnapshot,
  type MeshPanelRuleSnapshot,
} from "@/lib/orders/mesh-draw-rules";
import {
  formatMmAsCm,
  meshDropSegments,
  meshSystemErrorMessage,
  meshTrackSegments,
  meshVendorDecidesMessage,
  resolveMeshDrop,
  resolveMeshSystem,
  resolveMeshTrack,
  type MeshSystemBand,
  type MeshSystemSpec,
} from "@/lib/orders/mesh-system";
import {
  meshDoubleDrawSurcharge,
  panelSaleArea,
  type MeshPriceBook,
} from "@/lib/pricing/mesh-calculator";
import type { MeshCatalogueOption } from "@/lib/pricing/order-quote";
import {
  MESH_DRAW_VALUES,
  meshInstallationSchema,
  type MeshInstallationInput,
  type MeshOrderEditInput,
} from "@/lib/validation/mesh";

const OPENING_OPTIONS = [
  { value: "window", label: "Window" },
  { value: "sliding_door", label: "Sliding door" },
];

const INPUT_CLS =
  "w-full px-2.5 py-2 border border-slate-200 rounded text-sm focus:outline-none focus:border-teal-500 bg-white";

type Props = {
  roomIndex: number;
  panelIndex: number;
  installationFlags?: Record<string, MeshInstallationFlags> | null;
  categories: MeshCatalogueOption[];
  colours: MeshCatalogueOption[];
  systemBands: MeshSystemBand[];
  systemSpecs: MeshSystemSpec[];
  priceBook: MeshPriceBook;
  panelRuleSnapshots?: Record<string, MeshPanelRuleSnapshot>;
};

// A catalogue select. Archived rows reach us only because this order already
// references them (loadMeshCalcConfig unions in-use ids into the active set).
// They render as the current selection but are excluded from the choosable
// options, so an old order neither blanks its select nor lets anyone newly pick
// a retired row.
function catalogueOptions(
  options: MeshCatalogueOption[],
  selectedId: string | undefined,
) {
  return options
    .filter((o) => o.selectable || o.id === selectedId)
    .map((o) => ({
      value: o.id,
      label: o.selectable ? o.name : `${o.name} (archived)`,
    }));
}

export function MeshPanelFields({
  roomIndex,
  panelIndex,
  installationFlags,
  categories,
  colours,
  systemBands,
  systemSpecs,
  priceBook,
  panelRuleSnapshots,
}: Props) {
  const { control, register, getValues, setValue } = useFormContext<MeshOrderEditInput>();
  const base = `rooms.${roomIndex}.panels.${panelIndex}` as const;
  const { errors } = useFormState({ control, name: `${base}.label` });
  const labelError =
    errors.rooms?.[roomIndex]?.panels?.[panelIndex]?.label?.message;

  const draw = useWatch({ control, name: `${base}.draw` });
  const categoryId = useWatch({ control, name: `${base}.category_id` });
  const colourId = useWatch({ control, name: `${base}.colour_id` });
  const widthCm = useWatch({ control, name: `${base}.width_cm` });
  const heightCm = useWatch({ control, name: `${base}.height_cm` });
  const insetH = useWatch({ control, name: `${base}.has_inset_horizontal` });
  const insetV = useWatch({ control, name: `${base}.has_inset_vertical` });
  const splitLeft = useWatch({ control, name: `${base}.split_left_cm` });
  const splitRight = useWatch({ control, name: `${base}.split_right_cm` });
  const openingType = useWatch({ control, name: `${base}.opening_type` }) ?? "window";
  const isLShape = useWatch({ control, name: `${base}.is_l_shape` }) === true;
  const panelId = useWatch({ control, name: `${base}.id` });

  const isDouble = draw === "Double";
  const flags = installationFlags?.[categoryId ?? ""];

  // Clear only newly hidden answers, on a deliberate change. Running this
  // on mount or whenever a room index changes could wipe loaded answers.
  function clearHidden(next: MeshInstallationFlags | undefined) {
    const panel = getValues(base);
    const allowed = meshPanelValues(panel, panelIndex, next ?? null);
    for (const key of meshInstallationSchema.keyof().options) {
      if (panel[key] != null && allowed[key] == null) {
        setValue(`${base}.${key}`, null, { shouldDirty: true });
      }
    }
  }

  // The split should sum to the total width — but a mismatch is a hint, never
  // a block. A consultant must not be stopped on site by a 1 cm discrepancy,
  // and the factory gets exactly what was measured.
  const splitSum = Number(splitLeft ?? 0) + Number(splitRight ?? 0);
  const width = Number(widthCm ?? 0);
  // Two-decimal cm inputs can sum with binary float residue (120.1 + 119.2 =
  // 239.29999999999998), so compare within half the input resolution rather
  // than exactly — a real mismatch differs by at least 0.01.
  const splitMismatch =
    isDouble && width > 0 && splitSum > 0 && Math.abs(splitSum - width) > 0.005;
  const splitSumDisplay = Math.round(splitSum * 100) / 100;

  // Derived, never stored and never editable: width and draw decide it, and one
  // source of truth means changing the matrix changes every order.
  const height = Number(heightCm ?? 0);
  const panel = {
    widthCm: width > 0 ? width : null,
    heightCm: height > 0 ? height : null,
    draw,
    hasInsetHorizontal: !!insetH,
    hasInsetVertical: !!insetV,
  };
  const categoryRules = categoryId ? priceBook.rules[categoryId] : undefined;
  const system = resolveMeshSystem(
    panel,
    systemBands,
    categoryRules?.overLimitAction ?? "block",
  );
  const track = resolveMeshTrack(panel, systemBands, systemSpecs);
  const drop = resolveMeshDrop(panel, systemBands, systemSpecs);

  const numberOrNull = (value: unknown): number | null =>
    value == null || value === "" ? null : Number(value);
  const ruleShape = {
    categoryId: categoryId || null,
    widthCm: width > 0 ? width : null,
    draw: draw ?? null,
    splitLeftCm: numberOrNull(splitLeft),
    splitRightCm: numberOrNull(splitRight),
    openingType,
    isLShape,
  };
  const exempt = meshPanelMatchesRuleSnapshot(
    ruleShape,
    panelId ? panelRuleSnapshots?.[panelId] : undefined,
  );
  const ruleIssues = checkMeshPanelRules(
    { ...ruleShape, exempt },
    priceBook.rules,
  );
  const blockMessages = [
    ...ruleIssues
      .filter((issue) => issue.level === "block")
      .map((issue) => issue.message),
    ...(system.status === "not-possible"
      ? [meshSystemErrorMessage(system)]
      : []),
  ];
  const warningMessages = [
    ...ruleIssues
      .filter((issue) => issue.level !== "block")
      .map((issue) => issue.message),
    ...(system.status === "vendor-decides"
      ? [
          meshVendorDecidesMessage(
            categoryRules?.name ?? "This category",
            system,
          ),
        ]
      : []),
  ];

  // Shown beside the measurements so a consultant can sanity-check the size
  // that drives the customer price without doing the sum on a phone. There is
  // no customer-side minimum anymore; the only adjustment visible here is the
  // 0.1 m² rounding and the double-draw surcharge.
  const pricingPanel = {
    categoryId: categoryId || null,
    colourId: colourId ?? null,
    widthCm: width > 0 ? width : null,
    heightCm: height > 0 ? height : null,
    draw: draw ?? null,
  };
  const saleArea = panelSaleArea(pricingPanel);
  const areaSqm = saleArea ? saleArea.actualCm2 / 10_000 : null;
  const billedSqm =
    saleArea && Math.abs(saleArea.billedCm2 - saleArea.actualCm2) > 1e-9
      ? saleArea.billedCm2 / 10_000
      : null;
  const surcharge = meshDoubleDrawSurcharge(pricingPanel, priceBook);
  const surchargePct =
    surcharge.surchargeCents > 0 ? surcharge.effectiveBps / 100 : null;
  const surchargeCents = surcharge.surchargeCents;

  return (
    <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 sm:gap-3">
      {/* Optional. Tells two openings in one room apart on the order, the
          factory sheet, the installer page and the quotation description;
          left blank, the panel keeps its positional "Panel N". */}
      <div className="col-span-2 sm:col-span-6">
        <label className="block text-xs font-medium text-slate-600 mb-1">
          Window name
        </label>
        <input
          type="text"
          aria-label="Window name"
          aria-invalid={labelError ? true : undefined}
          placeholder="e.g. Window 1 (smaller window)"
          className={INPUT_CLS}
          {...register(`${base}.label`)}
        />
        {labelError && (
          <p className="mt-1 text-xs text-red-600">{labelError}</p>
        )}
      </div>

      <div className="col-span-2 sm:col-span-3">
        <label className="block text-xs font-medium text-slate-600 mb-1">
          Category
        </label>
        <Controller
          control={control}
          name={`${base}.category_id`}
          render={({ field }) => (
            <AppSelect
              value={field.value ?? ""}
              onChange={(id) => {
                if (installationFlags && id !== field.value) clearHidden(installationFlags[id]);
                field.onChange(id);
              }}
              noneLabel="— Select —"
              options={catalogueOptions(categories, categoryId)}
            />
          )}
        />
      </div>

      <div className="col-span-2 sm:col-span-3">
        <label className="block text-xs font-medium text-slate-600 mb-1">
          Colour
        </label>
        <FormSelect
          control={control}
          name={`${base}.colour_id`}
          noneLabel="— Select —"
          options={catalogueOptions(colours, colourId)}
        />
      </div>

      <div className="sm:col-span-2">
        <label className="block text-xs font-medium text-slate-600 mb-1">
          Width (cm)
        </label>
        <input
          type="number"
          step="0.01"
          inputMode="decimal"
          className={INPUT_CLS}
          {...register(`${base}.width_cm`)}
        />
      </div>

      <div className="sm:col-span-2">
        <label className="block text-xs font-medium text-slate-600 mb-1">
          Height (cm)
        </label>
        <input
          type="number"
          step="0.01"
          inputMode="decimal"
          className={INPUT_CLS}
          {...register(`${base}.height_cm`)}
        />
        {areaSqm != null && (
          <p className="mt-1 text-[11px] tabular-nums">
            <span className="text-slate-400">
              {width} × {height} = {areaSqm.toFixed(2)} m²
            </span>
            {billedSqm != null && (
              <span className="text-slate-500">
                {" "}
                → billed {billedSqm.toFixed(1)} m²
              </span>
            )}
            {surchargePct != null && (
              <MeshSurchargeBadge
                surchargePct={surchargePct}
                surchargeCents={surchargeCents}
              />
            )}
          </p>
        )}
      </div>

      {/* Sits with the measurements because it qualifies them: an inset panel
          must be made to size exactly, where a normal one has slack. Split by
          axis — only the horizontal one reaches the track. */}
      <div className="col-span-2 sm:col-span-2">
        <span className="block text-xs font-medium text-slate-600 mb-1">
          Inset
        </span>
        <div className="flex flex-col gap-1">
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-slate-300 text-teal-600 focus:ring-teal-500"
              {...register(`${base}.has_inset_horizontal`)}
            />
            <span className="text-xs text-slate-600">
              Horizontal{" "}
              <span className="text-slate-400">— wall left &amp; right</span>
            </span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-slate-300 text-teal-600 focus:ring-teal-500"
              {...register(`${base}.has_inset_vertical`)}
            />
            <span className="text-xs text-slate-600">
              Vertical{" "}
              <span className="text-slate-400">— wall top &amp; bottom</span>
            </span>
          </label>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-slate-300 text-teal-600 focus:ring-teal-500"
              {...register(`${base}.is_l_shape`)}
            />
            <span className="text-xs text-slate-600">L shape</span>
          </label>
        </div>
      </div>

      <div className="sm:col-span-2">
        <label className="block text-xs font-medium text-slate-600 mb-1">
          Fixing to
        </label>
        <select
          className={INPUT_CLS}
          {...register(`${base}.has_window`, {
            setValueAs: (v) => v !== "false",
          })}
        >
          <option value="true">Window grille</option>
          <option value="false">Wall — no window</option>
        </select>
        <p className="mt-1 text-[11px] text-slate-400">
          The frame screws to the grille. Only a bare opening with no window
          goes to the wall.
        </p>
      </div>

      <div className="col-span-2 sm:col-span-2">
        <label className="block text-xs font-medium text-slate-600 mb-1">
          Draw
        </label>
        <FormSelect
          control={control}
          name={`${base}.draw`}
          noneLabel="— Select —"
          options={MESH_DRAW_VALUES.map((d) => ({ value: d, label: d }))}
        />
      </div>

      <div className="col-span-2 sm:col-span-2">
        <label className="block text-xs font-medium text-slate-600 mb-1">
          Opening
        </label>
        <FormSelect
          control={control}
          name={`${base}.opening_type`}
          options={OPENING_OPTIONS}
        />
      </div>

      {/* Only a double draw splits into two sliding leaves. Recorded in cm
          rather than a preset ratio so any split is expressible. */}
      {isDouble && (
        <div className="col-span-2 sm:col-span-4">
          <label className="block text-xs font-medium text-slate-600 mb-1">
            Leaf split (cm)
          </label>
          <div className="flex items-center gap-2">
            <input
              type="number"
              step="0.01"
              inputMode="decimal"
              placeholder="Left"
              aria-label="Left leaf width in cm"
              className={INPUT_CLS}
              {...register(`${base}.split_left_cm`)}
            />
            <span className="text-slate-400 text-sm">+</span>
            <input
              type="number"
              step="0.01"
              inputMode="decimal"
              placeholder="Right"
              aria-label="Right leaf width in cm"
              className={INPUT_CLS}
              {...register(`${base}.split_right_cm`)}
            />
          </div>
          {splitMismatch && (
            <p className="mt-1 text-xs text-amber-700">
              Left + right is {splitSumDisplay} cm but the width is {width}{" "}
              cm. Saved
              as measured — check if that&rsquo;s not intended.
            </p>
          )}
        </div>
      )}

      {flags && Object.values(flags).some(Boolean) && (
        <InstallationDetails base={base} flags={flags} />
      )}

      <div className="col-span-2 sm:col-span-6">
        <label className="block text-xs font-medium text-slate-600 mb-1">
          Special Notes
        </label>
        <input
          type="text"
          placeholder="e.g. tight reveal, existing grille to remove…"
          className={INPUT_CLS}
          {...register(`${base}.notes`)}
        />
      </div>

      {/* Closes the panel: everything above is measured, this is what those
          measurements produce. Read-only and derived — width and draw decide
          it, and the matrix in /admin/product/mesh is the single source of truth. */}
      <div className="col-span-2 sm:col-span-6 space-y-2">
        {blockMessages.length > 0 && (
          <div className="rounded border border-red-200 bg-red-50 px-3 py-2">
            <p className="text-xs font-medium uppercase tracking-wide text-red-500">
              Can&apos;t be used — blocks submit
            </p>
            <ul className="mt-1 space-y-0.5 text-xs text-red-600">
              {blockMessages.map((message) => (
                <li key={message}>{message}</li>
              ))}
            </ul>
          </div>
        )}

        {warningMessages.length > 0 && (
          <div className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
            <ul className="space-y-0.5">
              {warningMessages.map((message) => (
                <li key={message}>{message}</li>
              ))}
            </ul>
          </div>
        )}

        {system.status === "resolved" && (
          <div className="flex items-baseline gap-2 rounded border border-slate-200 bg-slate-50 px-3 py-2">
            <span className="text-xs font-medium uppercase tracking-wide text-slate-500">
              System
            </span>
            <span className="text-sm font-semibold text-slate-900">
              {system.system}
            </span>
            <span className="text-xs text-slate-400">
              {width} cm · {isDouble ? "double" : "single"} draw
            </span>
            {track.status === "resolved" && (
              <span className="ml-auto text-sm text-slate-700">
                Track{" "}
                <span className="font-semibold text-slate-900">
                  {formatMmAsCm(track.trackMm)} cm
                </span>
                {drop.status === "resolved" && (
                  <>
                    {" · "}Drop{" "}
                    <span className="font-semibold text-slate-900">
                      {formatMmAsCm(drop.dropMm)} cm
                    </span>
                  </>
                )}
              </span>
            )}
            {track.status === "unknown-system" && (
              <span className="ml-auto text-xs text-amber-700">
                No dimensions set for {track.system} — track unknown
              </span>
            )}
            {track.status === "too-narrow" && (
              <span className="ml-auto text-xs text-red-600">
                Narrower than the hardware ({formatMmAsCm(track.minimumMm)} cm)
              </span>
            )}
          </div>
        )}

        {/* The panel laid out across the window, left to right. It sums to the
            width, so it reads as a check against the tape rather than a
            formula to be trusted. */}
        {track.status === "resolved" && (
          <p className="mt-1 px-3 text-[11px] text-slate-400">
            {meshTrackSegments(track).map((seg, i) => (
              <span key={i}>
                {i > 0 && " + "}
                <span className="tabular-nums text-slate-500">
                  {formatMmAsCm(seg.mm)}
                </span>
                <span className="text-slate-400"> ({seg.label})</span>
              </span>
            ))}
            <span className="tabular-nums"> = {width} cm</span>
          </p>
        )}

        {drop.status === "resolved" && (
          <p className="mt-0.5 px-3 text-[11px] text-slate-400">
            {meshDropSegments(drop).map((seg, i) => (
              <span key={i}>
                {i > 0 && " + "}
                <span className="tabular-nums text-slate-500">
                  {formatMmAsCm(seg.mm)}
                </span>
                <span className="text-slate-400"> ({seg.label})</span>
              </span>
            ))}
            <span className="tabular-nums"> = {height} cm</span>
          </p>
        )}

        {drop.status === "too-short" && (
          <p className="mt-0.5 px-3 text-[11px] text-red-600">
            Shorter than the top and bottom rails (
            {formatMmAsCm(drop.minimumMm)} cm)
          </p>
        )}

        {system.status === "incomplete" &&
          blockMessages.length === 0 &&
          warningMessages.length === 0 && (
          <div className="flex items-baseline gap-2 rounded border border-dashed border-slate-200 px-3 py-2">
            <span className="text-xs font-medium uppercase tracking-wide text-slate-400">
              System
            </span>
            <span className="text-sm text-slate-400">
              Enter a width and draw to see it
            </span>
          </div>
        )}
      </div>
    </div>
  );
}

const TOP = [["front", "Front"], ["upward", "Upward"]] as const;
const BOTTOM = [["front", "Front"], ["downward", "Downward"]] as const;
const BLINDS = MESH_BLIND_CHOICES.map(({ code, labelCn, blackout }) =>
  [code, `${labelCn} ${code}${blackout ? " (Blackout)" : ""}`] as const,
);

function InstallationDetails({ base, flags }: {
  base: `rooms.${number}.panels.${number}`;
  flags: MeshInstallationFlags;
}) {
  const { control, setValue } = useFormContext<MeshOrderEditInput>();
  // Recovery keeps the original form defaults. Watch the current panel as
  // a unit so a missing key on a replacement never falls back to an old
  // panel's answer at the same array index.
  const panel = useWatch({ control, name: base });

  function choice(
    key: keyof MeshInstallationInput,
    label: string,
    options: readonly (readonly [NonNullable<MeshInstallationInput[keyof MeshInstallationInput]>, string])[],
  ) {
    const name = `${base}.${key}` as const;
    return (
      <label htmlFor={name} className="block min-w-0 text-xs font-medium text-slate-600">
        {label}
        <select
          id={name}
          name={name}
          className={`${INPUT_CLS} mt-1 min-h-11 font-normal`}
          value={String(panel?.[key] ?? "")}
          onChange={(event) => {
            const selected = options.find(([value]) => String(value) === event.target.value);
            setValue(name, selected?.[0] ?? null, { shouldDirty: true });
            if (key === "has_support_frame" && selected?.[0] !== true) {
              for (const direction of ["frame_top_install", "frame_bottom_install", "frame_side_install"] as const) {
                setValue(`${base}.${direction}`, null, { shouldDirty: true });
              }
            }
          }}
        >
          <option value="">— Select —</option>
          {options.map(([value, text]) => (
            <option key={String(value)} value={String(value)}>{text}</option>
          ))}
        </select>
      </label>
    );
  }

  // A null answer looks unchecked. Keep it null unless the consultant
  // actually changes the checkbox, so an untouched edit stays lossless.
  function concrete(key: "top_track_concrete" | "bottom_track_concrete", label: string) {
    return (
      <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-slate-600">
        <input
          type="checkbox"
          name={`${base}.${key}`}
          checked={panel?.[key] === true}
          onChange={event => setValue(`${base}.${key}`, event.target.checked, { shouldDirty: true })}
          className="h-4 w-4 rounded border-slate-300 text-teal-600 focus:ring-teal-500"
        />
        {label}
      </label>
    );
  }

  return (
    <div className="col-span-2 min-w-0 space-y-3 rounded-md border border-slate-200 bg-slate-50 p-3 sm:col-span-6">
      <h4 className="text-xs font-semibold text-slate-700">Installation details</h4>
      {flags.drill_holes && (
        <div className="grid grid-cols-1 gap-x-3 sm:grid-cols-2">
          <div>
            {choice("top_track_install", "Top track installation", TOP)}
            {concrete("top_track_concrete", "Top track has concrete")}
          </div>
          <div>
            {choice("bottom_track_install", "Bottom track installation", BOTTOM)}
            {concrete("bottom_track_concrete", "Bottom track has concrete")}
          </div>
        </div>
      )}
      {flags.allows_support_frame && (
        <>
          {choice("has_support_frame", "Support frame", [[true, "Yes"], [false, "No"]])}
          {panel?.has_support_frame === true && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              {choice("frame_top_install", "Top frame", TOP)}
              {choice("frame_bottom_install", "Bottom frame", BOTTOM)}
              {choice("frame_side_install", "Side frames", [["front", "Front"], ["outward", "Outward"]])}
            </div>
          )}
        </>
      )}
      {(flags.allows_track_choice || flags.allows_door_choice || flags.allows_invert) && (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {flags.allows_track_choice && choice("track_width", "Track", [["narrow", "Thin — 窄边"], ["wide", "Thick — 宽边"]])}
          {flags.allows_door_choice && choice("door_base", "Door base", [["single", "Single side — 单面"], ["double", "Double side — 双面"]])}
          {flags.allows_invert && (
            <div>
              {choice("is_inverted", "Invert", [[false, "Non-invert"], [true, "Invert"]])}
              <p className="mt-1 text-xs text-slate-600">
                Choose Invert to reverse the usual installation orientation of the 2-in-1 panel.
              </p>
            </div>
          )}
        </div>
      )}
      {flags.po_requires_blind_choice && choice("blind_code", "Blind", BLINDS)}
    </div>
  );
}
