"use client";

import { Popover } from "@base-ui/react/popover";
import { ChevronDown, Search, X } from "lucide-react";
import { useEffect, useOptimistic, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { LEAD_WORKSPACE_NAVIGATION, useBatchEditGuard } from "@/components/leads/batch-edit-context";
import {
  ACTIVE_QUEUE_EXCLUDED_STAGES, DUE_FILTERS, FILTER_DATES, FILTER_SELECTS,
  leadWorkspaceHref, resolveLeadWorkspaceParams, selectedFilterValues, workspaceFilterChips,
  workspaceFilterParams, workspaceProductLabel, workspaceQueryKey,
  type LeadWorkspaceParams, type WorkspaceFilterChip,
} from "@/lib/leads/workspace-filters";

const quickFields = { owner: "Owner", stage: "Stage", due: "Due", product: "Product" } as const;
type QuickField = keyof typeof quickFields;
const advancedSelects = FILTER_SELECTS.filter(field => field.key !== "stage" && field.key !== "due" && field.key !== "product");
const advancedKeys = [
  ...advancedSelects.map(field => field.key),
  ...FILTER_DATES.flatMap(field => [field.key + "_from", field.key + "_to"]),
  "detail", "needs_review",
];
const stages = FILTER_SELECTS.find(field => field.key === "stage")?.values ?? [];
const products = FILTER_SELECTS.find(field => field.key === "product")?.values ?? [];
const control = "mt-1 h-10 w-full min-w-0 rounded-lg border border-slate-300 bg-white px-3 text-sm focus-visible:outline-2 focus-visible:outline-teal-600";
const filterButton = "inline-flex min-h-10 min-w-0 items-center justify-center gap-1 whitespace-nowrap rounded-lg border border-slate-300 bg-white px-1.5 text-xs font-medium hover:border-teal-600 focus-visible:outline-2 focus-visible:outline-teal-600 sm:px-2.5";
const optionButton = "flex min-h-10 w-full items-center justify-between gap-2 rounded-md px-2 text-left hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-teal-600";
const SEARCH_BURST_MS = 1000;

type Owner = { id: string; full_name: string | null; is_active: boolean };
type FilterUpdates = Record<string, string | undefined>;
type FilterOption = { value: string; label: string };

export function createLeadSearchDebounce() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  return {
    cancel,
    schedule(run: () => void) {
      cancel();
      timer = setTimeout(run, 300);
    },
  };
}

function QuickFilter({ field, options, selected, activeCount, onChange }: {
  field: QuickField;
  options: FilterOption[];
  selected: string[];
  activeCount: number;
  onChange: (value: string) => boolean;
}) {
  const [open, setOpen] = useState(false);
  const title = quickFields[field];
  const multiple = field === "stage";
  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger className={filterButton} aria-label={activeCount ? `${title}, ${activeCount} applied` : title}>
      {title}{activeCount > 0 && <span className="font-semibold text-teal-700">{activeCount}</span>}
      <ChevronDown aria-hidden="true" className="size-3 shrink-0 text-teal-700"/>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Backdrop className="fixed inset-0 z-50 bg-slate-900/25 min-[761px]:hidden"/>
      <Popover.Positioner sideOffset={5} align="end" positionMethod="fixed"
        className="z-50 max-[760px]:inset-x-0! max-[760px]:top-auto! max-[760px]:bottom-0! max-[760px]:transform-none!">
        <Popover.Popup className="max-h-[min(30rem,86dvh)] w-[min(20rem,calc(100vw-1.5rem))] overflow-y-auto rounded-xl border border-slate-200 bg-white p-2 text-sm shadow-lg outline-none max-[760px]:w-full max-[760px]:rounded-b-none">
          <Popover.Title className="px-2 py-1 font-semibold">{title}</Popover.Title>
          <Popover.Description className="sr-only">Changes apply immediately.</Popover.Description>
          {options.map(option => multiple
            ? <label key={option.value} className={optionButton}>
                {option.label}
                <input type="checkbox" className="size-4 accent-teal-600" checked={selected.includes(option.value)}
                  onChange={() => onChange(option.value)}/>
              </label>
            : <button key={option.value} type="button" className={optionButton} aria-pressed={selected.includes(option.value)}
                onClick={() => { if (onChange(option.value)) setOpen(false); }}>
                {option.label}{selected.includes(option.value) && <span aria-hidden="true" className="text-teal-700">✓</span>}
              </button>)}
          {multiple && <div className="flex justify-between gap-2 border-t border-slate-200 p-2">
            <button type="button" className={filterButton} disabled={!selected.length} onClick={() => onChange("")}>Clear stage</button>
            <Popover.Close className={filterButton}>Done</Popover.Close>
          </div>}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}

export function LeadFilterToolbar({ params, pageSize, owners, viewerName }: {
  params: LeadWorkspaceParams;
  pageSize: number;
  owners: Owner[];
  viewerName: string | null;
}) {
  const router = useRouter();
  const guardNavigation = useBatchEditGuard();
  const input = useRef<HTMLInputElement>(null);
  const isComposing = useRef(false);
  const [initialSearch] = useState(params.q ?? "");
  const [debounce] = useState(createLeadSearchDebounce);
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const [optimistic, setOptimistic] = useOptimistic(params);
  const navigation = useRef({
    committed: params,
    intended: params,
    submitted: new Set<string>(),
    searchEntries: new Set<string>(),
    lastInputAt: 0,
  });

  useEffect(() => {
    function reset(next: LeadWorkspaceParams) {
      debounce.cancel();
      const state = navigation.current;
      state.intended = next;
      state.submitted.clear();
      state.searchEntries.clear();
      state.lastInputAt = 0;
      const search = next.q ?? "";
      if (input.current && input.current.value !== search) input.current.value = search;
    }
    const state = navigation.current;
    const previousKey = workspaceQueryKey(state.committed);
    const currentKey = workspaceQueryKey(params);
    state.committed = params;
    // Query results from an earlier keystroke may arrive while the user types.
    // Preserve the same input node and keep its text and caret in that case.
    if (previousKey !== currentKey) {
      if (!state.submitted.delete(currentKey)) reset(params);
      else if (currentKey === workspaceQueryKey(state.intended)) state.submitted.clear();
    }
    const onNavigation = () => reset(navigation.current.committed);
    window.addEventListener(LEAD_WORKSPACE_NAVIGATION, onNavigation);
    return () => window.removeEventListener(LEAD_WORKSPACE_NAVIGATION, onNavigation);
  }, [debounce, params]);

  useEffect(() => debounce.cancel, [debounce]);

  function navigate(updates: FilterUpdates, kind: "filter" | "search" | "clear" = "filter") {
    debounce.cancel();
    const state = navigation.current;
    const search = input.current?.value ?? state.intended.q ?? "";
    if (kind === "search" && search.trim() === (state.intended.q ?? "")) return true;
    const next = kind === "clear"
      ? resolveLeadWorkspaceParams({ view: state.intended.view, pageSize: String(pageSize) })
      : workspaceFilterParams(state.intended, search, updates);
    const key = workspaceQueryKey(next);
    if (key === workspaceQueryKey(state.intended)) {
      if (kind === "clear" && input.current) input.current.value = "";
      return true;
    }
    const href = leadWorkspaceHref(next);
    if (guardNavigation && !guardNavigation(href, { filter: true })) {
      if (input.current) input.current.value = state.intended.q ?? "";
      return false;
    }

    const visible = resolveLeadWorkspaceParams(Object.fromEntries(new URLSearchParams(window.location.search)));
    const replace = kind === "search" && state.searchEntries.has(workspaceQueryKey(visible));
    if (kind === "search") state.searchEntries.add(key);
    else {
      state.searchEntries.clear();
      state.lastInputAt = 0;
    }
    if (input.current && (kind === "clear" || "q" in updates)) input.current.value = next.q ?? "";
    state.intended = next;
    state.submitted.add(key);
    startTransition(() => {
      setOptimistic(next);
      if (replace) router.replace(href, { scroll: false });
      else router.push(href, { scroll: false });
    });
    return true;
  }

  function scheduleSearch(now: number) {
    const state = navigation.current;
    if (now - state.lastInputAt >= SEARCH_BURST_MS) state.searchEntries.clear();
    state.lastInputAt = now;
    debounce.schedule(() => navigate({}, "search"));
  }

  function changeStage(value: string) {
    const next = new Set(selectedFilterValues(navigation.current.intended.stage, stages));
    if (next.has(value)) next.delete(value);
    else next.add(value);
    return navigate({ stage: value ? [...next].join(",") : undefined });
  }

  function removeChip(chip: WorkspaceFilterChip) {
    if (!chip.choice) return navigate({ [chip.key]: undefined });
    const allowed = FILTER_SELECTS.find(field => field.key === chip.key)?.values ?? [];
    const remaining = selectedFilterValues(navigation.current.intended[chip.key], allowed).filter(value => value !== chip.choice);
    return navigate({ [chip.key]: remaining.join(",") });
  }

  const activeStages = params.view === "work" ? stages.filter(stage => !ACTIVE_QUEUE_EXCLUDED_STAGES.some(closed => closed === stage)) : stages;
  const chips = workspaceFilterChips(params, owners);
  const count = (field: string) => chips.filter(chip => chip.key === field).length;
  const advancedCount = chips.filter(chip => advancedKeys.includes(chip.key)).length;
  const choices = (values: readonly string[], any: string, labelFor = (value: string) => value): FilterOption[] => [
    { value: "", label: any }, ...values.map(value => ({ value, label: labelFor(value) })),
  ];

  return <section aria-label="Lead filters" className="mb-2">
    <div className="flex flex-col gap-1.5 rounded-xl border border-slate-200 bg-white p-2 min-[761px]:flex-row min-[761px]:items-center">
      <form role="search" className="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-slate-300 bg-white px-2.5 focus-within:border-teal-600 focus-within:ring-2 focus-within:ring-teal-100"
        onSubmit={event => { event.preventDefault(); if (!isComposing.current) scheduleSearch(event.timeStamp); }}>
        <Search aria-hidden="true" className="size-4 shrink-0 text-slate-500"/>
        <input ref={input} aria-label="Search name, mobile, development or reference" type="search" defaultValue={initialSearch}
          placeholder="Search name, mobile, development or ref"
          className="min-h-10 w-full min-w-0 bg-transparent text-sm outline-none"
          onChange={event => { if (!isComposing.current) scheduleSearch(event.timeStamp); }}
          onCompositionStart={() => { isComposing.current = true; debounce.cancel(); }}
          onCompositionEnd={event => { isComposing.current = false; scheduleSearch(event.timeStamp); }}/>
      </form>
      <div className="grid grid-cols-[repeat(5,minmax(0,1fr))] gap-1 min-[761px]:flex min-[761px]:flex-wrap">
        <QuickFilter field="owner" activeCount={count("owner")} selected={[optimistic.owner ?? ""]}
          options={[
            { value: "", label: "Any owner" },
            { value: "me", label: viewerName ? `Me · ${viewerName}` : "Me" },
            { value: "unassigned", label: "Unassigned" },
            ...owners.map(owner => ({ value: owner.id, label: (owner.full_name ?? "Unnamed") + (owner.is_active ? "" : " (inactive)") })),
          ]} onChange={owner => navigate({ owner })}/>
        <QuickFilter field="stage" activeCount={count("stage")} selected={selectedFilterValues(optimistic.stage, activeStages)}
          options={activeStages.map(stage => ({ value: stage, label: stage }))} onChange={changeStage}/>
        <QuickFilter field="due" activeCount={count("due")} selected={[optimistic.due ?? ""]}
          options={choices(DUE_FILTERS, "Any due status")} onChange={due => navigate({ due })}/>
        <QuickFilter field="product" activeCount={count("product")} selected={[optimistic.product ?? ""]}
          options={choices(products, "Any product", workspaceProductLabel)} onChange={product => navigate({ product })}/>
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogTrigger aria-label={advancedCount ? `More filters, ${advancedCount} applied` : "More filters"} className={filterButton}>
            <span className="min-[761px]:hidden">More</span><span className="max-[760px]:hidden">More filters</span>
            {advancedCount > 0 && <span className="font-semibold text-teal-700">{advancedCount}</span>}
            <ChevronDown aria-hidden="true" className="hidden size-3 shrink-0 text-teal-700 min-[390px]:block"/>
          </DialogTrigger>
          <DialogContent className="sm:max-w-2xl max-[760px]:inset-x-0 max-[760px]:top-auto max-[760px]:bottom-0 max-[760px]:w-full max-[760px]:max-w-none max-[760px]:max-h-[86dvh] max-[760px]:translate-x-0 max-[760px]:translate-y-0 max-[760px]:rounded-b-none">
            <DialogTitle>More filters</DialogTitle>
            <DialogDescription>Combine these with the quick filters.</DialogDescription>
            <form onSubmit={event => {
              event.preventDefault();
              const data = new FormData(event.currentTarget);
              const updates = Object.fromEntries(advancedKeys.map(key => [key, String(data.get(key) ?? "").trim()]));
              updates.priority = data.getAll("priority").join(",");
              if (navigate(updates)) setOpen(false);
            }}>
              <div className="grid gap-3 sm:grid-cols-2">
                {advancedSelects.map(field => field.key === "priority"
                  ? <fieldset key={field.key} className="flex flex-wrap gap-3 sm:col-span-2">
                      <legend className="mb-2 font-medium">{field.label}</legend>
                      {field.values.map(value => <label key={value} className="inline-flex items-center gap-1.5">
                        <input type="checkbox" name={field.key} value={value} defaultChecked={selectedFilterValues(params.priority, field.values).includes(value)} className="accent-teal-600"/>{value}
                      </label>)}
                    </fieldset>
                  : <label key={field.key} className="min-w-0">{field.label}
                      <select name={field.key} defaultValue={params[field.key] ?? ""} className={control}>
                        <option value="">Any</option>{field.values.map(value => <option key={value} value={value}>{value}</option>)}
                      </select>
                    </label>)}
                <label className="min-w-0 sm:col-span-2">Contains remark text<input name="detail" defaultValue={params.detail} className={control}/></label>
                {FILTER_DATES.map(field => <fieldset key={field.key} className="min-w-0 sm:col-span-2">
                  <legend className="font-medium">{field.label}</legend>
                  <div className="grid grid-cols-2 gap-2">
                    {(["from", "to"] as const).map(bound => <label key={bound} className="min-w-0 text-xs text-slate-600">
                      {bound === "from" ? "From" : "To"}
                      <input aria-label={`${field.label} ${bound}`} name={`${field.key}_${bound}`} type="date" defaultValue={params[`${field.key}_${bound}`]} className={control}/>
                    </label>)}
                  </div>
                </fieldset>)}
                <label className="flex items-center gap-2"><input type="checkbox" name="needs_review" value="1" defaultChecked={params.needs_review === "1"} className="accent-teal-600"/>Needs review</label>
              </div>
              <div className="sticky bottom-0 mt-4 flex items-center justify-end gap-2 border-t border-slate-200 bg-white py-2">
                <button type="button" onClick={() => setOpen(false)} className={filterButton}>Cancel</button>
                <button type="submit" className="min-h-10 rounded-lg bg-teal-700 px-3 text-sm font-semibold text-white hover:bg-teal-800 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-600">Apply filters</button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      </div>
    </div>
    {chips.length > 0 && <div aria-label="Applied lead filters" className="mt-1.5 flex flex-wrap items-center gap-1.5">
      {chips.map(chip => {
        const label = chip.value ? `${chip.label} · ${chip.value}` : chip.label;
        return <button type="button" key={`${chip.key}:${chip.choice ?? ""}`} onClick={() => removeChip(chip)} aria-label={`Remove ${label} filter`}
          className="inline-flex min-h-8 max-w-full min-w-0 items-center gap-1 rounded-full border border-teal-100 bg-teal-50 px-2.5 text-left text-xs text-teal-900 hover:border-teal-600 focus-visible:outline-2 focus-visible:outline-teal-600">
          <span className="break-words [overflow-wrap:anywhere]">{label}</span><X aria-hidden="true" className="size-3 shrink-0"/>
        </button>;
      })}
      <button type="button" onClick={() => navigate({}, "clear")} className="min-h-8 px-2 text-xs font-medium text-slate-600 underline hover:text-teal-700 focus-visible:outline-2 focus-visible:outline-teal-600">Clear filters</button>
    </div>}
    <span role="status" className="sr-only">{pending ? "Updating leads" : ""}</span>
  </section>;
}
