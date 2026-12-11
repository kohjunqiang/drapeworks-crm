"use client";
import { useState, type KeyboardEvent } from "react";
import { Plus, Trash2 } from "lucide-react";
import { AppSelect } from "@/components/ui/app-select";
import { formatSGD } from "@/lib/money";
import { MeshSurchargeBadge } from "@/components/mesh/mesh-surcharge-badge";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { resolveWindowAddons } from "@/lib/orders/window-addons";
import { changeCovering, editWorksheetWindow, measurement, newQuickQuoteWindow, type QuickQuoteData, type quickQuote, type QuoteIssue } from "@/lib/pricing/quick-quote";
import { defaultCovering, isTabPlaceholder, removeTabWindow, tabRows, upsertWindow, type WorksheetTab } from "@/lib/pricing/worksheet-tabs";
import { MESH_DRAW_VALUES } from "@/lib/validation/mesh";
import { type CalculatorRoom, type CalculatorWindow } from "@/lib/validation/pricing-calculator";

export const FIELD = "mt-1 min-h-11 w-full min-w-0 rounded border border-slate-200 bg-white px-2.5 py-2 text-base sm:text-sm focus:outline-none focus:border-teal-500";
export const SELECT_FIELD = "mt-1 min-h-11 w-full min-w-0";
const COVERINGS = [{ value: "day", label: "Day" }, { value: "night", label: "Night" }, { value: "both", label: "Day & night" }, { value: "blind", label: "Blind" }] as const;

export function RoomCard({ room, data, issues, items, tab, onChange, onRemove }: {
  room: CalculatorRoom; data: QuickQuoteData; issues: QuoteIssue[]; items: ReturnType<typeof quickQuote>["items"]; tab: WorksheetTab;
  onChange: (room: CalculatorRoom) => void; onRemove: () => void;
}) {
  const colours = data.mesh?.colours ?? [];
  const rows = tabRows(room, tab, data.options, colours);
  const update = (window: CalculatorWindow) => onChange(upsertWindow(room, window));
  const addWindow = () => {
    const window = { ...newQuickQuoteWindow(crypto.randomUUID(), data.options, defaultCovering(room, tab), colours), active: true };
    onChange({ ...room, windows: [...room.windows, window] });
    requestAnimationFrame(() => document.getElementById(`width-${window.id}`)?.focus());
  };
  return <>{rows.map((window, index) => {
    const placeholder = isTabPlaceholder(room, window, tab);
    const lastRealWindow = room.windows.length === 1;
    const removeLabel = lastRealWindow ? `${room.preset ? "Clear" : "Remove"} ${room.label}` : `Remove covering ${index + 1} from ${room.label}`;
    return <WindowFields key={window.id} window={window} index={index} room={room} data={data} tab={tab} placeholder={placeholder} removeLabel={removeLabel} onChange={update} addWindow={addWindow} item={items.find((item) => item.windowId === window.id)} issues={issues.filter((issue) => issue.windowId === window.id)} onRename={(label) => onChange({ ...room, label })} remove={() => {
      if (placeholder) return;
      const updated = removeTabWindow(room, window.id, data.options);
      if (updated === null) {
        onRemove();
        return;
      }
      onChange(updated);
      const remainingRows = tabRows(updated, tab, data.options, colours);
      const focusRow = remainingRows[Math.min(index, remainingRows.length - 1)];
      requestAnimationFrame(() => document.getElementById(`width-${focusRow.id}`)?.focus());
    }} />;
  })}</>;
}
function WindowFields({ window, index, room, data, tab, placeholder, removeLabel, onChange, remove, addWindow, item, issues, onRename }: {
  window: CalculatorWindow; index: number; room: CalculatorRoom; data: QuickQuoteData; tab: WorksheetTab; placeholder: boolean; removeLabel: string;
  onChange: (window: CalculatorWindow) => void; remove: () => void; addWindow: () => void;
  onRename: (label: string) => void;
  item?: ReturnType<typeof quickQuote>["items"][number]; issues: QuoteIssue[];
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [upgradesOpen, setUpgradesOpen] = useState(false);
  const accessibleName = `${room.label} covering ${index + 1}`;
  const patch = (change: Partial<CalculatorWindow>) => onChange(editWorksheetWindow(window, change));
  const isMesh = window.covering === "mesh";
  const isBlind = window.covering === "blind";
  const hasDay = window.covering === "day" || window.covering === "both";
  const hasNight = window.covering === "night" || window.covering === "both";
  const addons = isMesh ? [] : resolveWindowAddons(isBlind ? "blind" : "curtain", measurement(window.width), window.addonIds, [], data.config.addonCatalogue);
  const options = (kind: "day" | "night" | "blind") => data.options.filter((p) => kind === "blind" ? p.productLine === "blind" : p.productLine === "curtain" && p.category === (kind === "day" ? "Day" : "Night"));
  const fabric = (kind: "day" | "night" | "blind", value: string, key: "dayId" | "nightId" | "blindId") => <div className="min-w-0">
    <label className="sr-only" htmlFor={`${kind}-${window.id}`}>{accessibleName} {kind === "blind" ? "blind type" : kind === "day" ? "day fabric" : "night fabric"}</label>
    <AppSelect id={`${kind}-${window.id}`} triggerClassName={SELECT_FIELD} value={value} onChange={(selected) => patch({ [key]: selected })} noneLabel={`Select ${kind === "blind" ? "blind" : "fabric tier"}`} options={options(kind).map((p) => ({ value: p.id, label: p.name }))} />
    {options(kind).length === 0 && <span className="mt-1 block text-xs text-red-600">No priced {kind} options are available.</span>}
  </div>;
  const moveDimension = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!["Enter", "ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    const inputs = Array.from(event.currentTarget.closest("table")?.querySelectorAll<HTMLInputElement>("input[data-calculator-dimension]") ?? []);
    const next = inputs[inputs.indexOf(event.currentTarget) + (event.key === "ArrowUp" ? -1 : 1)];
    if (next) { next.focus({ preventScroll: true }); next.scrollIntoView({ block: "nearest", inline: "nearest" }); }
  };
  const dimension = (axis: "width" | "height") => <div className="flex min-w-0 items-center gap-1">
    <label className={isBlind || isMesh ? "text-xs font-medium" : "sr-only"} htmlFor={`${axis}-${window.id}`}><span className="sr-only">{accessibleName} </span>{axis === "width" ? "W" : "H"}<span className="sr-only">{axis === "width" ? "idth" : "eight"} (cm)</span></label>
    <input aria-label={`${accessibleName} ${axis} (cm)`} data-calculator-dimension id={`${axis}-${window.id}`} inputMode={isMesh ? "decimal" : "numeric"} placeholder={isBlind || isMesh ? "cm" : "Width"} className={`${FIELD} scroll-ml-[118px]`} onKeyDown={moveDimension} value={window[axis]} onChange={(event) => patch({ [axis]: event.target.value })} aria-invalid={issues.some((issue) => issue.kind === "invalid_measurement")} />
  </div>;
  const meshSelect = (kind: "category" | "colour") => {
    const key = kind === "category" ? "meshCategoryId" : "meshColourId";
    const options = (kind === "category" ? data.mesh?.categories : data.mesh?.colours)?.filter((option) => option.selectable && (kind !== "category" || data.mesh?.book.rates[option.id]?.saleSgdCentsPerSqm != null)) ?? [];
    return <div className="min-w-0"><label className="sr-only" htmlFor={`mesh-${kind}-${window.id}`}>{accessibleName} mesh {kind}</label><AppSelect id={`mesh-${kind}-${window.id}`} triggerClassName={SELECT_FIELD} value={window[key] ?? ""} onChange={(value) => patch({ [key]: value })} noneLabel={`Select ${kind}`} options={options.map((option) => ({ value: option.id, label: option.name }))} /></div>;
  };
  const feedback =
    issues.find((issue) => issue.severity === "error") ??
    issues.find((issue) => issue.severity === "warning") ??
    issues[0];
  const feedbackTone = feedback?.severity === "error" ? "text-red-600" : feedback?.severity === "warning" ? "text-amber-700" : "text-slate-500";
  const cell = "border-b border-slate-200 px-2 py-2 align-top";
  return <tr aria-label={`${room.label} covering ${index + 1}`}>
    <th scope="row" className={`${cell} sticky left-0 z-10 border-r bg-white text-left text-sm font-medium`}>
      <span className="block break-words">{index === 0 ? room.label : `↳ Covering ${index + 1}`}</span>
      <span className={`mt-1 block text-xs font-normal ${feedbackTone}`}>{window.active === false ? "Not included" : feedback ? feedback.severity === "warning" ? "Review" : "Needs input" : "Included"}</span>
    </th>
    <td className={cell}><div className={`grid gap-2 ${isBlind || isMesh ? "grid-cols-2" : "grid-cols-1"}`}>{dimension("width")}{(isBlind || isMesh) && dimension("height")}</div>{feedback && <p className={`mt-1 text-xs ${feedbackTone}`}>{feedback.message.split(": ").slice(1).join(": ")}</p>}</td>
    {tab === "curtains" && <td className={cell}><label className="sr-only" htmlFor={`covering-${window.id}`}>{room.label} covering {index + 1} type</label><AppSelect id={`covering-${window.id}`} triggerClassName={SELECT_FIELD} value={window.covering} onChange={(value) => onChange(changeCovering(window, value as CalculatorWindow["covering"], data.options, data.mesh?.colours))} options={[...COVERINGS]} /></td>}
    <td className={cell}><div className="grid grid-cols-2 gap-2">{hasDay && fabric("day", window.dayId, "dayId")}{hasNight && fabric("night", window.nightId, "nightId")}{isBlind && fabric("blind", window.blindId, "blindId")}{isMesh && <>{meshSelect("category")}{meshSelect("colour")}</>}</div></td>
    <td className={cell}>
    {isMesh ? <><label className="sr-only" htmlFor={`mesh-draw-${window.id}`}>{accessibleName} mesh draw</label><AppSelect id={`mesh-draw-${window.id}`} triggerClassName={SELECT_FIELD} value={window.meshDraw ?? ""} onChange={(value) => patch({ meshDraw: value as CalculatorWindow["meshDraw"] })} noneLabel="Select draw" options={MESH_DRAW_VALUES.map((draw) => ({ value: draw, label: draw }))} /><div className="mt-1 flex flex-wrap gap-x-3 gap-y-1"><label className="flex min-h-6 items-center gap-1.5 text-xs text-slate-600"><input type="checkbox" className="size-4 accent-teal-600" checked={window.meshSlidingDoor === true} onChange={(event) => patch({ meshSlidingDoor: event.target.checked })} />Sliding door</label><label className="flex min-h-6 items-center gap-1.5 text-xs text-slate-600"><input type="checkbox" className="size-4 accent-teal-600" checked={window.meshLShape === true} onChange={(event) => patch({ meshLShape: event.target.checked })} />L shape</label></div></> : addons.length > 0 ? <Dialog open={upgradesOpen} onOpenChange={setUpgradesOpen}><DialogTrigger render={<Button variant="outline" className="mt-1 min-h-11" aria-label={`${accessibleName} upgrades`} />}>Upgrades · {addons.filter((addon) => addon.selected).length}</DialogTrigger><DialogContent><DialogTitle>{accessibleName} upgrades</DialogTitle><DialogDescription>Select upgrades for this covering.</DialogDescription><div>{addons.map((addon) => <label key={addon.id} className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" className="size-4 accent-teal-600" checked={addon.selected} disabled={addon.locked} onChange={(e) => patch({ addonIds: e.target.checked ? [...window.addonIds, addon.id] : window.addonIds.filter((id) => id !== addon.id) })} />{addon.label}{addon.locked && <span className="text-xs text-slate-500">(automatic)</span>}</label>)}</div><DialogClose render={<Button variant="outline" className="min-h-11" />}>Back to worksheet</DialogClose></DialogContent></Dialog> : <span className="block py-3 text-sm text-slate-500">—</span>}
    </td>
    <td className={`${cell} text-sm font-medium`}><span className="block py-3">{!item || item.subtotalCents === null ? "—" : item.includedInPackage ? "Included in package" : formatSGD(item.subtotalCents)}</span>{item && item.meshSurchargeBps > 0 && <MeshSurchargeBadge surchargePct={item.meshSurchargeBps / 100} surchargeCents={item.meshSurchargeCents} />}</td>
    <td className={cell}><div className="flex gap-1"><Dialog open={detailsOpen} onOpenChange={setDetailsOpen}><DialogTrigger render={<Button variant="outline" className="min-h-11" aria-label={`${accessibleName} details`} />}>Details</DialogTrigger><DialogContent className="sm:max-w-lg"><DialogTitle>{room.label} · Covering {index + 1}</DialogTitle><DialogDescription>Secondary options for this covering. Editing includes it in the quote.</DialogDescription>
    <label className="block text-sm font-medium" htmlFor={`room-name-${window.id}`}>Room name<input id={`room-name-${window.id}`} className={FIELD} maxLength={100} value={room.label} onChange={(event) => onRename(event.target.value)} /></label>
    {!isBlind && !isMesh && <label className="block text-sm font-medium" htmlFor={`height-${window.id}`}>Height (cm)<input id={`height-${window.id}`} inputMode="numeric" className={FIELD} value={window.height} onChange={(e) => patch({ height: e.target.value })} /><span className="text-xs font-normal text-slate-500">Optional for pricing</span></label>}
    <div className="space-y-2">

      {hasDay && <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" className="size-4 accent-teal-600" checked={window.dayTrack} onChange={(e) => patch({ dayTrack: e.target.checked })} />New day track required</label>}
      {hasNight && <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" className="size-4 accent-teal-600" checked={window.nightTrack} onChange={(e) => patch({ nightTrack: e.target.checked })} />New night track required</label>}
      <label className="flex min-h-11 items-center gap-2 text-sm"><input type="checkbox" className="size-4 accent-teal-600" checked={window.noInstallation} onChange={(e) => patch({ noInstallation: e.target.checked })} />No installation needed</label>
      {!isBlind && !isMesh && data.combos.length > 0 && <div><label htmlFor={`combo-${window.id}`} className="block text-sm font-medium">Combo</label><AppSelect id={`combo-${window.id}`} triggerClassName={SELECT_FIELD} value={window.comboId} onChange={(comboId) => patch({ comboId })} noneLabel="No combo" options={data.combos.map((combo) => ({ value: combo.id, label: combo.name }))} /></div>}
    </div><DialogClose render={<Button variant="outline" className="min-h-11" />}>Back to worksheet</DialogClose></DialogContent></Dialog>
    {index === 0 && <Button type="button" variant="ghost" className="min-h-11 min-w-11" aria-label={`Add another covering to ${room.label}`} onClick={addWindow}><Plus className="size-4" /></Button>}
    {!placeholder && <Button type="button" variant="ghost" className="min-h-11 min-w-11" aria-label={removeLabel} onClick={remove}><Trash2 className="size-4" /></Button>}</div></td>
  </tr>;
}
