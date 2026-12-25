"use client";

import { ChevronDown } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { ReactNode } from "react";
import { useBatchEditGuard } from "@/components/leads/batch-edit-context";
import { LEAD_WORKSPACE_PRESETS, type LeadWorkspacePreset, type LeadWorkspaceView } from "@/lib/leads/workspace-filters";

const queues = ["my", "overdue", "today", "unassigned", "closing", "all"] as const;

export function LeadWorkspaceViews({ preset, view, mine, pipeline }: { preset?: LeadWorkspacePreset; view: LeadWorkspaceView; mine: boolean; pipeline: ReactNode }) {
  const router = useRouter();
  const guardNavigation = useBatchEditGuard();
  const description = preset ? LEAD_WORKSPACE_PRESETS[preset].description
    : mine ? "Your open leads with filters."
    : view === "work" ? "Team leads with filters." : "All leads with filters.";
  const placeholder = view === "analytics" ? "Choose a queue" : mine ? "My queue · filtered" : "Filtered view";
  const viewLink = (key: LeadWorkspacePreset) => (
    <Link key={key} href={LEAD_WORKSPACE_PRESETS[key].href} aria-current={preset === key ? "page" : undefined}
      className={`inline-flex min-h-11 items-center whitespace-nowrap border-b-2 px-2.5 text-sm font-medium outline-offset-[-2px] hover:text-teal-700 focus-visible:outline-2 focus-visible:outline-teal-600 ${preset === key ? "border-teal-600 text-teal-700" : "border-transparent text-slate-600"} ${key === "analytics" ? "max-[760px]:rounded-lg max-[760px]:border max-[760px]:border-slate-200 max-[760px]:bg-white max-[760px]:text-xs max-[760px]:aria-[current=page]:border-teal-200 max-[760px]:aria-[current=page]:bg-teal-50" : ""}`}>
      {LEAD_WORKSPACE_PRESETS[key].label}
    </Link>
  );

  return <>
    <header className="mb-3 flex flex-wrap items-start gap-x-6 gap-y-3">
      <div className="order-1 min-w-0 min-[1100px]:w-80 min-[1100px]:shrink-0">
        <h1 className="text-2xl font-bold">Leads</h1>
        <p className="text-sm text-slate-600 max-[760px]:text-xs">{description}{mine && <> <Link href={LEAD_WORKSPACE_PRESETS.team.href} className="whitespace-nowrap font-medium text-teal-700 underline">Team queue</Link></>}</p>
      </div>
      <Link href="/leads/new" className="inline-flex min-h-10 shrink-0 items-center rounded-lg bg-teal-600 px-3 text-sm font-medium text-white shadow-sm hover:bg-teal-700 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-600 sm:px-4 order-2 ml-auto min-[1100px]:order-3">New Lead</Link>
      <div className="order-3 w-full min-[1100px]:order-2 min-[1100px]:w-auto">{pipeline}</div>
    </header>
    <nav aria-label="Lead views" className="mb-3 flex items-center justify-between gap-2 min-[761px]:border-b min-[761px]:border-slate-200">
      <div className="hidden min-w-0 flex-wrap min-[761px]:flex">{queues.map(viewLink)}</div>
      <label className="relative min-w-0 flex-1 min-[761px]:hidden">
        <span aria-hidden="true" className="pointer-events-none absolute left-2.5 top-3.5 text-xs text-slate-500">View</span>
        <select aria-label="Lead view" value={preset && preset !== "analytics" ? preset : ""}
          className="min-h-11 w-full appearance-none rounded-lg border border-slate-300 bg-white py-1.5 pl-11 pr-7 text-sm font-semibold focus-visible:outline-2 focus-visible:outline-teal-600"
          onChange={event => {
            const key = [...queues, "team" as const].find(queue => queue === event.target.value);
            if (!key) return;
            const href = LEAD_WORKSPACE_PRESETS[key].href;
            if (!guardNavigation || guardNavigation(href)) router.push(href);
          }}>
          {(!preset || preset === "analytics") && <option value="" disabled>{placeholder}</option>}
          {[...queues, "team" as const].map(key => <option key={key} value={key}>{LEAD_WORKSPACE_PRESETS[key].label}</option>)}
        </select>
        <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-2.5 top-3.5 size-4 text-teal-700"/>
      </label>
      <div className="shrink-0 min-[761px]:border-l min-[761px]:border-slate-200 min-[761px]:pl-2">{viewLink("analytics")}</div>
    </nav>
  </>;
}

export function LeadWorkspaceSort({ value, options }: { value: string; options: { href: string; label: string }[] }) {
  const router = useRouter();
  const guardNavigation = useBatchEditGuard();
  return <label className="ml-auto inline-flex shrink-0 items-center gap-1.5 text-xs text-slate-600">
    Sort
    <select aria-label="Sort leads" value={value} className="min-h-9 min-w-0 rounded-lg border border-slate-300 bg-white px-2 font-medium text-slate-800 focus-visible:outline-2 focus-visible:outline-teal-600"
      onChange={event => {
        const href = event.target.value;
        if (!guardNavigation || guardNavigation(href)) router.push(href, { scroll: false });
      }}>
      {options.map(option => <option key={option.href} value={option.href}>{option.label}</option>)}
    </select>
  </label>;
}
