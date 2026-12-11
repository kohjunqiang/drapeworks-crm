"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, useTransition } from "react";
import { useForm, useWatch, type UseFormSetValue } from "react-hook-form";
import { toast } from "sonner";

import { AppSelect, FormSelect } from "@/components/ui/app-select";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import {
  attachEstimate,
  removeEstimate,
  type EstimateSummary,
} from "@/lib/actions/appointment-estimates";
import type { LoadedAppointmentEstimate } from "@/lib/db/appointment-estimates";
import { formatSGD } from "@/lib/money";
import {
  attachmentReadiness,
  calculatorLeavePrompt,
  CANCELLED_UPDATE_MESSAGE,
  estimatePriceChangeNote,
  sameWorksheet,
} from "@/lib/pricing/estimate-worksheet";
import { clearWorksheetRoom, newQuickQuoteWindow, newWorksheet, quickQuote, type QuickQuoteData } from "@/lib/pricing/quick-quote";
import { clearQuickQuoteDraft, readQuickQuoteDraft, writeQuickQuoteDraft } from "@/lib/pricing/quick-quote-draft";
import { defaultWorksheetTab, tabCounts, tabRows, WORKSHEET_TABS, type WorksheetTab } from "@/lib/pricing/worksheet-tabs";
import { type CalculatorValues } from "@/lib/validation/pricing-calculator";
import { AttachEstimateControl } from "./attach-estimate";
import { FIELD, SELECT_FIELD, RoomCard } from "./room-card";
import { FinalPrice, QuoteSummary } from "./summary";

const subscribeHydration = () => () => {};
const browserReady = () => true;
const serverReady = () => false;

const SG_DATE = new Intl.DateTimeFormat("en-SG", {
  timeZone: "Asia/Singapore",
  dateStyle: "medium",
});
const SG_DATE_TIME = new Intl.DateTimeFormat("en-SG", {
  timeZone: "Asia/Singapore",
  dateStyle: "medium",
  timeStyle: "short",
});

type CalculatorProps = {
  data: QuickQuoteData;
  profileId: string;
  estimate?: LoadedAppointmentEstimate | null;
  notice?: string | null;
};

export function PricingCalculator(props: CalculatorProps) {
  // Start the form only after hydration. The server never reads tab memory,
  // and the first browser render matches the server's loading view exactly.
  const hydrated = useSyncExternalStore(subscribeHydration, browserReady, serverReady);
  if (!hydrated) return <main className="mx-auto max-w-7xl p-4 sm:p-6" role="status"><h1 className="text-2xl font-semibold">Pricing Calculator</h1><p className="mt-4 text-slate-500">Preparing your calculator…</p></main>;
  return <PricingCalculatorForm {...props} />;
}

export function PricingCalculatorForm({ data, profileId, estimate = null, notice = null }: CalculatorProps) {
  const router = useRouter();
  const [initialWorksheet] = useState(() => {
    if (estimate) {
      return {
        values: structuredClone(estimate.values),
        override: estimate.override,
        restored: false,
      };
    }
    const draft = readQuickQuoteDraft(profileId);
    return {
      values: draft?.values ?? newWorksheet(data.options),
      override: draft?.override ?? null,
      restored: draft !== null,
    };
  });
  const [baseline] = useState(() => estimate
    ? structuredClone({ values: estimate.values, override: estimate.override })
    : null);
  const form = useForm<CalculatorValues>({ defaultValues: initialWorksheet.values });
  const values = useWatch({ control: form.control }) as CalculatorValues;
  const [override, setOverride] = useState<string | null>(initialWorksheet.override);
  const [restoredDirty, setRestoredDirty] = useState(initialWorksheet.restored);
  const [moreRooms, setMoreRooms] = useState(false);
  const worksheetRef = useRef<HTMLDivElement>(null);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<WorksheetTab>(() => defaultWorksheetTab(initialWorksheet.values));
  const [updateConflict, setUpdateConflict] = useState<EstimateSummary | null | undefined>(undefined);
  const [updatePending, startUpdate] = useTransition();
  const [removePending, startRemove] = useTransition();
  const result = quickQuote(values, data);
  const worksheetCounts = tabCounts(values, result.issues);
  const readiness = attachmentReadiness(
    result.quote.discountedSaleSgdCents,
    result.quote.netCostSgdCents,
    override,
    result.complete,
  );
  const estimateDirty = baseline ? !sameWorksheet(values, override, baseline) : false;
  const dirty = baseline ? estimateDirty : restoredDirty || form.formState.isDirty || override !== null;

  useEffect(() => {
    if (baseline) return;
    if (dirty) writeQuickQuoteDraft(profileId, { values, override });
    else clearQuickQuoteDraft(profileId);
  }, [baseline, dirty, profileId, values, override]);

  const leavePrompt = calculatorLeavePrompt(dirty, estimate?.leadName);
  const leavePromptRef = useRef(leavePrompt);
  const leavePromptSuppressedRef = useRef(false);
  useEffect(() => { leavePromptRef.current = leavePrompt; }, [leavePrompt]);
  useEffect(() => {
    const unload = (event: BeforeUnloadEvent) => {
      if (!leavePromptSuppressedRef.current && leavePromptRef.current) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    const navigate = (event: MouseEvent) => {
      const prompt = leavePromptSuppressedRef.current ? null : leavePromptRef.current;
      if (!prompt || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = (event.target as Element).closest("a[href]") as HTMLAnchorElement | null;
      if (!link || link.target === "_blank" || link.hasAttribute("download") || link.href === location.href || link.getAttribute("href")?.startsWith("#")) return;
      if (!confirm(prompt)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("beforeunload", unload);
    document.addEventListener("click", navigate, true);
    return () => {
      window.removeEventListener("beforeunload", unload);
      document.removeEventListener("click", navigate, true);
    };
  }, []);

  const set: UseFormSetValue<CalculatorValues> = (key, value) => form.setValue(key, value, { shouldDirty: true });
  const selectedPackage = data.packages.find((item) => item.id === values.packageId);
  const addRoom = () => {
    const room = { id: crypto.randomUUID(), label: `Custom room ${values.rooms.filter((room) => !room.preset).length + 1}`, windows: [{ ...newQuickQuoteWindow(crypto.randomUUID(), data.options, activeTab === "mesh" ? "mesh" : "both", data.mesh?.colours ?? []), active: true }] };
    set("rooms", [...values.rooms, room]);
    requestAnimationFrame(() => document.getElementById(`width-${room.windows[0].id}`)?.focus());
  };
  const removeRoom = (roomId: string) => {
    const room = values.rooms.find((room) => room.id === roomId)!;
    const remaining = room.preset ? values.rooms.map((r) => r.id === roomId ? clearWorksheetRoom(r, data.options) : r) : values.rooms.filter((r) => r.id !== roomId);
    set("rooms", remaining);
    const focusRoom = remaining.find((r) => r.id === roomId) ?? remaining[0];
    const focusWindow = focusRoom ? tabRows(focusRoom, activeTab, data.options, data.mesh?.colours ?? [])[0] : undefined;
    requestAnimationFrame(() => {
      if (focusWindow) document.getElementById(`width-${focusWindow.id}`)?.focus();
    });
  };
  const visibleRooms = values.rooms.filter((room, index) => index < 5 || !room.preset || moreRooms || room.windows.some((window) => window.active !== false));

  const priceChangeNote = useMemo(
    () => estimate ? estimatePriceChangeNote(estimate, data) : null,
    [estimate, data],
  );
  const pricesChanged = priceChangeNote !== null;
  const inactiveAppointment = estimate?.appointmentStatus === "cancelled" || estimate?.appointmentStatus === "no_show";
  const updateDisabledReason = !estimate ? null
    : inactiveAppointment ? CANCELLED_UPDATE_MESSAGE
    : !readiness.canAttach ? readiness.reason
    : !dirty && !pricesChanged ? "No changes to update"
    : null;

  function handleAttached(result: { appointmentId: string; revision: number }) {
    leavePromptSuppressedRef.current = true;
    if (!estimate) clearQuickQuoteDraft(profileId);
    router.replace(`/pricing-calculator?estimate=${result.appointmentId}`);
    router.refresh();
  }

  function attachControl(compact = false) {
    return <AttachEstimateControl
      values={values}
      override={override}
      calculatedCents={result.quote.discountedSaleSgdCents}
      netCostCents={result.quote.netCostSgdCents}
      disabledReason={readiness.canAttach ? null : readiness.reason}
      compact={compact}
      onAttached={handleAttached}
    />;
  }

  function updateSavedEstimate(expectedRevision: number | null) {
    if (!estimate) return;
    startUpdate(async () => {
      try {
        const response = await attachEstimate({
          appointmentId: estimate.appointmentId,
          values,
          override,
          expectedCalculatedCents: result.quote.discountedSaleSgdCents,
          expectedNetCostCents: result.quote.netCostSgdCents,
          expectedRevision,
        });
        if (!response.ok) {
          if (response.code === "prices_changed") {
            toast.error("Prices changed while you were working — review the updated totals and attach again");
            router.refresh();
            return;
          }
          if (response.code === "estimate_changed") {
            setUpdateConflict(response.current);
            return;
          }
          toast.error(response.message);
          return;
        }
        setUpdateConflict(undefined);
        leavePromptSuppressedRef.current = true;
        toast.success(`Estimate updated for ${estimate.leadName}`, {
          description: <a className="font-medium text-teal-700 underline" href={`/leads/${estimate.leadId}`}>Open lead</a>,
        });
        router.refresh();
      } catch {
        toast.error("Could not update the estimate. Try again.");
      }
    });
  }

  function revertWorksheet() {
    if (!baseline) return;
    if (!dirty || confirm("Revert to the saved estimate? Your changes will be lost.")) {
      form.reset(structuredClone(baseline.values));
      setOverride(baseline.override);
    }
  }

  function resetScratchWorksheet() {
    if (!dirty || confirm("Reset this calculator and clear all rooms and price adjustments?")) {
      clearQuickQuoteDraft(profileId);
      form.reset(newWorksheet(data.options));
      setOverride(null);
      setRestoredDirty(false);
    }
  }

  function removeSavedEstimate() {
    if (!estimate || !confirm(`Remove the estimate for ${estimate.leadName} from this appointment?`)) return;
    startRemove(async () => {
      try {
        const response = await removeEstimate({
          appointmentId: estimate.appointmentId,
          expectedRevision: estimate.revision,
        });
        if (!response.ok) {
          if (response.code === "estimate_changed") {
            toast.error("This estimate changed since you opened it. Reload and try again.");
            router.refresh();
          } else {
            toast.error(response.message);
          }
          return;
        }
        toast.success("Estimate removed");
        router.replace("/pricing-calculator");
        router.refresh();
      } catch {
        toast.error("Could not remove the estimate. Try again.");
      }
    });
  }

  const summaryAttachment = <div className="space-y-2">
    {attachControl()}
    {!readiness.canAttach && <p className="text-xs font-medium text-red-600">{readiness.reason}</p>}
  </div>;
  const summaryProps = {
    result,
    values,
    data,
    override,
    onOverride: setOverride,
    onDiscount: (value: string) => set("discount", value),
    attachment: summaryAttachment,
  };
  const title = estimate
    ? `Estimate for ${estimate.leadName} · ${SG_DATE.format(new Date(estimate.appointmentDate))}`
    : "Pricing Calculator";
  const worksheetColumns = activeTab === "curtains"
    ? { labels: ["Room", "Dimensions (cm)", "Type", "Material", "Options", "Item subtotal", "Actions"], widths: ["w-[110px]", "w-[220px]", "w-[150px]", "w-[310px]", "w-[180px]", "w-[140px]", "w-[180px]"], minWidth: "min-w-[1290px]" }
    : { labels: ["Room", "Dimensions (cm) W/H", "Mesh", "Draw & options", "Item subtotal", "Actions"], widths: ["w-[110px]", "w-[220px]", "w-[310px]", "w-[220px]", "w-[140px]", "w-[180px]"], minWidth: "min-w-[1180px]" };

  return <main className="mx-auto max-w-[1600px] min-w-0 p-3 pb-60 sm:p-3 sm:pb-32">
    <div className="mb-1 flex min-h-11 flex-wrap items-center justify-between gap-3">
      <div className="min-w-0">
        <h1 className="text-2xl font-semibold text-slate-900">{title}</h1>
        {estimate && <p className="mt-1 text-sm text-slate-600">Quoted {formatSGD(estimate.finalPriceCents)} on {SG_DATE.format(new Date(estimate.updatedAt))} by {estimate.updatedByName}</p>}
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2">
        {estimate && <Link href="/pricing-calculator" className="inline-flex min-h-11 items-center rounded-lg border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 hover:bg-slate-50">New calculation</Link>}
        {estimate && <Button
          type="button"
          className="min-h-11 bg-teal-600 text-white hover:bg-teal-700"
          disabled={updateDisabledReason !== null || updatePending}
          title={updateDisabledReason ?? undefined}
          onClick={() => updateSavedEstimate(estimate.revision)}
        >
          {updatePending ? "Updating…" : `Update estimate for ${estimate.leadName}`}
        </Button>}
        {estimate && <Button type="button" variant="outline" className="min-h-11 text-red-700 hover:bg-red-50" disabled={removePending} onClick={removeSavedEstimate}>{removePending ? "Removing…" : "Remove estimate"}</Button>}
        <Button type="button" variant="outline" className="min-h-11" onClick={estimate ? revertWorksheet : resetScratchWorksheet}>{estimate ? "Revert to saved" : "Reset"}</Button>
      </div>
    </div>
    {notice && <p role="status" className="mb-2 rounded-lg border border-slate-200 bg-white p-3 text-sm text-slate-600">{notice}</p>}
    {priceChangeNote && <p role="status" className="mb-2 rounded-lg border border-teal-200 bg-teal-50 p-3 text-sm font-medium text-teal-800">{priceChangeNote}</p>}
    {estimate && updateDisabledReason === CANCELLED_UPDATE_MESSAGE && <p role="status" className="mb-2 text-sm font-medium text-red-600">{updateDisabledReason}</p>}
    {updateConflict !== undefined && <div className="mb-2 rounded-lg border border-slate-200 bg-white p-3 text-sm">
      {updateConflict ? <>
        <p className="font-medium text-slate-900">This estimate changed since you opened it.</p>
        <p className="mt-1 text-slate-600">Current estimate {formatSGD(updateConflict.finalPriceCents)} saved {SG_DATE_TIME.format(new Date(updateConflict.updatedAt))} by {updateConflict.updatedByName}.</p>
      </> : <p className="font-medium text-slate-900">The estimate state changed since you opened it.</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button type="button" className="bg-teal-600 text-white hover:bg-teal-700" disabled={updatePending} onClick={() => updateSavedEstimate(updateConflict?.revision ?? null)}>Replace it</Button>
        <Button type="button" variant="outline" disabled={updatePending} onClick={() => setUpdateConflict(undefined)}>Keep editing</Button>
      </div>
    </div>}

    {data.packages.length > 0 && <section className="mb-1" aria-label="Pricing basis"><div className="flex flex-wrap items-center gap-2">
      <div className="flex items-center gap-2"><label htmlFor="calculator-pricing-basis" className="shrink-0 text-xs font-medium">Pricing basis</label><AppSelect id="calculator-pricing-basis" triggerClassName="min-h-11 w-[210px]" value={values.packageId} onChange={(packageId) => { set("packageId", packageId); set("packageTier", "essential"); }} noneLabel="Item pricing" options={data.packages.map((item) => ({ value: item.id, label: item.name }))} /></div>
      {selectedPackage && <div className="flex items-center gap-2"><label htmlFor="calculator-package-tier" className="text-xs font-medium">Package tier</label><FormSelect id="calculator-package-tier" triggerClassName="min-h-11 w-[180px]" control={form.control} name="packageTier" options={[{ value: "essential", label: "Essential" }, ...(selectedPackage.tier2UpgradeSgd !== "" ? [{ value: "tier2", label: "Tier 2 (Performance / Luxe / Signature)" }] : [])]} /></div>}
      {selectedPackage?.packageType === "single" && <div className="flex items-center gap-2"><label htmlFor="calculator-single-layer" className="text-xs font-medium">Included single layer</label><FormSelect id="calculator-single-layer" triggerClassName="min-h-11 w-[160px]" control={form.control} name="singleLayer" options={[{ value: "night", label: "Night curtain" }, { value: "day", label: "Day curtain" }]} /></div>}
    </div></section>}

    <section aria-label="Room worksheet" className="min-w-0">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-1 text-xs text-slate-500"><p id="worksheet-scroll-help" className="min-w-[160px] flex-1">Enter width to include a room.<span className="block sm:inline"> Scroll across for more →</span></p><div className="flex gap-1"><Button id="add-custom-room" type="button" variant="outline" className="min-h-11" onClick={addRoom}>Add custom room</Button><Button type="button" variant="outline" className="min-h-11 min-w-11" aria-label="Scroll worksheet left" onClick={() => worksheetRef.current?.scrollBy({ left: -280, behavior: "smooth" })}>←</Button><Button type="button" variant="outline" className="min-h-11 min-w-11" aria-label="Scroll worksheet right" onClick={() => worksheetRef.current?.scrollBy({ left: 280, behavior: "smooth" })}>→</Button></div></div>
      <div className="mb-2 border-b border-slate-200">
        <div role="tablist" aria-label="Worksheet coverings" className="-mb-px flex gap-1 overflow-x-auto">
          {WORKSHEET_TABS.map((tab) => {
            const active = activeTab === tab;
            return <button key={tab} type="button" role="tab" id={`worksheet-tab-${tab}`} aria-selected={active} aria-controls={`worksheet-panel-${tab}`} tabIndex={active ? 0 : -1} className={`min-h-11 whitespace-nowrap border-b-2 px-4 py-2.5 text-sm focus-visible:outline-2 focus-visible:outline-teal-600 ${active ? "border-teal-600 font-medium text-teal-700" : "border-transparent text-slate-500 hover:border-slate-300 hover:text-slate-700"}`} onClick={() => setActiveTab(tab)} onKeyDown={(event) => {
              if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
              event.preventDefault();
              const index = WORKSHEET_TABS.indexOf(tab);
              const next = WORKSHEET_TABS[(index + (event.key === "ArrowRight" ? 1 : -1) + WORKSHEET_TABS.length) % WORKSHEET_TABS.length];
              setActiveTab(next);
              requestAnimationFrame(() => document.getElementById(`worksheet-tab-${next}`)?.focus());
            }}>
              {tab === "curtains" ? `Curtains & blinds · ${worksheetCounts.curtains.count}` : `Mesh · ${worksheetCounts.mesh.count}`}
              {worksheetCounts[tab].needsInput && <span className="ml-2 text-xs font-normal text-red-600">Needs input</span>}
            </button>;
          })}
        </div>
      </div>
      {WORKSHEET_TABS.map((tab) => <div key={tab} role="tabpanel" id={`worksheet-panel-${tab}`} aria-labelledby={`worksheet-tab-${tab}`} hidden={tab !== activeTab}>
        {tab === activeTab && <div ref={worksheetRef} tabIndex={0} role="region" aria-label="Room pricing worksheet" aria-describedby="worksheet-scroll-help" className="w-full min-w-0 overflow-x-auto rounded-lg border border-slate-200 bg-white focus-visible:outline-2 focus-visible:outline-teal-600">
          <table className={`w-full ${worksheetColumns.minWidth} table-fixed text-left`}><colgroup>{worksheetColumns.widths.map((width, index) => <col key={worksheetColumns.labels[index]} className={width} />)}</colgroup><thead><tr className="bg-slate-50 text-xs text-slate-600">{worksheetColumns.labels.map((label, index) => <th key={label} scope="col" className={`px-2 py-3 ${index === 0 ? "sticky left-0 z-20 border-r border-slate-200 bg-slate-50" : ""}`}>{label}</th>)}</tr></thead><tbody>
          {visibleRooms.map((room) => <RoomCard key={room.id} room={room} data={data} tab={activeTab} items={result.items} issues={result.issues.filter((issue) => issue.roomId === room.id)} onChange={(updated) => set("rooms", values.rooms.map((r) => r.id === room.id ? updated : r))} onRemove={() => removeRoom(room.id)} />)}
          </tbody></table>
        </div>}
      </div>)}
      <div className="my-3 flex flex-wrap items-center justify-between gap-2"><Button type="button" variant="ghost" className="min-h-11 max-w-full whitespace-normal text-left text-teal-700" aria-expanded={moreRooms} onClick={() => setMoreRooms(!moreRooms)}>{moreRooms ? "Fewer rooms" : "More rooms · toilets, kitchen, study, balcony, service yard"}</Button><p className="text-xs text-slate-500">{result.roomCount} rooms · {result.coveringCount} coverings included</p></div>
      <p className="mb-4 text-xs text-slate-500">Item subtotals include merchandise and upgrades. Packages, minimum order, discounts and other whole-home adjustments appear in pricing.</p>
      <details className="rounded-lg border border-slate-200 bg-white p-4"><summary className="min-h-11 cursor-pointer py-2 font-semibold">Pricing options<span className="mt-1 block text-xs font-normal text-slate-500">Freight, sales channel and installation</span></summary><div className="mt-3 grid gap-4 sm:grid-cols-2">
        <div><label htmlFor="calculator-freight" className="block text-sm font-medium">Freight</label><FormSelect id="calculator-freight" triggerClassName={SELECT_FIELD} control={form.control} name="freight" options={[{ value: "air", label: "Air" }, { value: "sea", label: "Sea" }]} /></div>
        <div><label htmlFor="calculator-channel" className="block text-sm font-medium">Sales channel</label><FormSelect id="calculator-channel" triggerClassName={SELECT_FIELD} control={form.control} name="channel" options={[{ value: "standard", label: "Standard" }, { value: "carousell", label: "Carousell" }]} /></div>
        <label className="block text-sm font-medium sm:col-span-2">Additional installation / transport (SGD)<input className={FIELD} inputMode="decimal" {...form.register("extraInstallation")} /></label>
      </div></details>
      <p className="text-xs text-slate-500">Not saved until attached to an appointment. Attaching does not create an order or send a quotation.</p>
    </section>

    <Dialog open={mobileOpen} onOpenChange={setMobileOpen}>
      <div className="fixed inset-x-0 bottom-0 z-30 border-t border-slate-200 bg-white p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] shadow-lg">
        <div className="mx-auto max-w-6xl lg:flex lg:items-center lg:gap-3">
          <div className="min-w-0 flex-1"><FinalPrice {...summaryProps} id="mobile-bar" compact /></div>
          <div className="mt-2 flex flex-wrap gap-2 lg:mt-0 lg:flex-nowrap">
            <span className="hidden lg:flex lg:max-w-[360px] lg:items-center lg:gap-2">
              {attachControl(true)}
              {!readiness.canAttach && <span className="text-xs font-medium text-red-600">{readiness.reason}</span>}
            </span>
            <DialogTrigger render={<Button className="min-h-11 w-full bg-teal-600 text-white hover:bg-teal-700 sm:w-auto lg:w-auto" />}>View pricing &amp; adjust</DialogTrigger>
          </div>
        </div>
      </div>
      <DialogContent className="max-w-[calc(100%-1rem)] sm:max-w-lg"><DialogTitle>Pricing &amp; margin</DialogTitle><DialogDescription>Review your whole-home quote and adjust the final selling price.</DialogDescription><QuoteSummary {...summaryProps} id="mobile-dialog" /><DialogClose render={<Button variant="outline" className="min-h-11 w-full" />}>Back to rooms</DialogClose></DialogContent>
    </Dialog>
  </main>;
}
