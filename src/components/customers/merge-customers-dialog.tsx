"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Search } from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { customerContactLabel } from "@/components/leads/customer-picker";
import { mergeCustomers, previewCustomerMerge, type CustomerMergePreview } from "@/lib/actions/customers";
import { searchCustomers } from "@/lib/actions/leads";
import { lockedSurvivorLeadId, MERGE_SURVIVOR_LOCKED_MESSAGE } from "@/lib/customers/merge-survivor";

type Match = Awaited<ReturnType<typeof searchCustomers>>[number];
type PreviewPlan = Extract<CustomerMergePreview, { ok: true }>["plan"];

export function MergeCustomersDialog({ customerId, customerName }: { customerId: string; customerName: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [term, setTerm] = useState("");
  const [matches, setMatches] = useState<Match[]>([]);
  const [searched, setSearched] = useState(false);
  const [selected, setSelected] = useState<Match | null>(null);
  const [plan, setPlan] = useState<PreviewPlan | null>(null);
  // Phase 18 G: when both customers have a live lead, the admin picks which
  // enquiry survives; the other becomes an earlier enquiry of it.
  const [survivorLeadId, setSurvivorLeadId] = useState<string | null>(null);
  const [pending, start] = useTransition();

  // A preview belongs to one selection: any new search or a reopened dialog
  // drops it, so Confirm can never act on a stale preview.
  function clearPreview() {
    setSelected(null);
    setPlan(null);
    setSurvivorLeadId(null);
  }

  function onOpenChange(next: boolean) {
    setOpen(next);
    if (!next) {
      setTerm("");
      setMatches([]);
      setSearched(false);
      clearPreview();
    }
  }

  function search() {
    clearPreview();
    start(async () => {
      const rows = await searchCustomers(term);
      setMatches(rows.filter((row) => row.id !== customerId));
      setSearched(true);
    });
  }

  function preview(match: Match) {
    setSelected(match);
    setPlan(null);
    start(async () => {
      const result = await previewCustomerMerge({ aId: customerId, bId: match.id });
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      setPlan(result.plan);
      setSurvivorLeadId(result.plan.defaultSurvivorLeadId);
      if (result.plan.refusal) toast.error(result.plan.refusal);
    });
  }

  function confirm() {
    if (!selected || !plan || plan.refusal) return;
    start(async () => {
      const result = await mergeCustomers({
        aId: customerId,
        bId: selected.id,
        fingerprint: plan.fingerprint,
        ...(plan.enquiries.length === 2 && survivorLeadId ? { survivorLeadId } : {}),
      });
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      toast.success("Customers merged");
      onOpenChange(false);
      router.refresh();
      router.push(`/customers/${result.customerId}`);
    });
  }

  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogTrigger type="button" className="inline-flex h-9 items-center justify-center rounded-lg border border-slate-200 bg-white px-3 text-sm font-medium text-slate-700 hover:bg-slate-50">
      Merge with another customer…
    </DialogTrigger>
    <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-2xl">
      <DialogHeader>
        <DialogTitle>Merge {customerName}</DialogTitle>
        <DialogDescription>Preview exactly what moves before confirming. The customer with the Zoho link survives; otherwise the one with more quotes and orders, then the older one.</DialogDescription>
      </DialogHeader>

      <div className="flex gap-2">
        <Input value={term} onChange={(event) => { setTerm(event.target.value); setSearched(false); }} placeholder="Search by name, mobile or Telegram" className="h-9 border-slate-200" onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); search(); } }}/>
        <Button type="button" variant="outline" onClick={search} disabled={pending || term.trim().length < 2}><Search aria-hidden/>Search</Button>
      </div>

      {matches.length > 0 ? <ul className="mt-3 space-y-2">{matches.map((match) => {
        const jobs = Number(match.order_count);
        return <li key={match.id}>
          <button type="button" aria-pressed={selected?.id === match.id} onClick={() => preview(match)} className={`w-full rounded-lg border px-3 py-2 text-left text-sm ${selected?.id === match.id ? "border-teal-600 bg-teal-50" : "border-slate-200 hover:bg-slate-50"}`}>
            <span className="font-medium text-slate-900">{match.name}</span>
            <span className="text-slate-500"> · {customerContactLabel(match)}</span>
            <span className="ml-2 text-xs text-slate-500">{match.lead_ref ? `Lead ${match.lead_ref} · ` : "No open lead · "}{jobs} {jobs === 1 ? "quote or order" : "quotes and orders"}</span>
          </button>
        </li>;
      })}</ul> : null}
      {searched && !pending && matches.length === 0 ? <p className="mt-3 text-sm text-slate-500">No other customer matched. Try a mobile number or another spelling.</p> : null}

      {plan ? <section className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm">
        <h3 className="font-semibold text-slate-900">Merge preview</h3>
        <p className="mt-2"><span className="font-medium">{plan.loserName}</span> merges into <span className="font-medium">{plan.survivorName}</span>.</p>
        <dl className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
          <div><dt className="text-xs text-slate-500">Survives</dt><dd className="mt-1">{plan.survivorName} · {plan.survivorMobile ?? "No mobile on file"} · {plan.survivorJobCount} {plan.survivorJobCount === 1 ? "quote or order" : "quotes and orders"}</dd></div>
          <div><dt className="text-xs text-slate-500">Merged away</dt><dd className="mt-1">{plan.loserName} · {plan.loserMobile ?? "No mobile on file"} · {plan.loserJobCount} {plan.loserJobCount === 1 ? "quote or order" : "quotes and orders"}</dd></div>
        </dl>
        <dl className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-3">
          <div><dt className="text-xs text-slate-500">Leads moving</dt><dd className="mt-1">{plan.leadIds.length}{plan.leadRefs.length ? ` · ${plan.leadRefs.join(", ")}` : ""}</dd></div>
          <div><dt className="text-xs text-slate-500">Quotes and orders moving</dt><dd className="mt-1">{plan.orderIds.length}{plan.orderDisplayIds.length ? ` · ${plan.orderDisplayIds.join(", ")}` : ""}</dd></div>
          <div><dt className="text-xs text-slate-500">Appointments moving</dt><dd className="mt-1">{plan.appointmentCount}</dd></div>
        </dl>
        {plan.enquiries.length === 2 ? <fieldset className="mt-3 space-y-2">
          <legend className="text-xs text-slate-500">
            {lockedSurvivorLeadId(plan.enquiries)
              ? `Both customers have a lead. ${MERGE_SURVIVOR_LOCKED_MESSAGE} Its open quotes move with it.`
              : "Both customers have a lead. Choose the enquiry that continues; the other becomes an earlier enquiry of it, and its open quotes move with it."}
          </legend>
          {plan.enquiries.map((enquiry) => {
            const locked = lockedSurvivorLeadId(plan.enquiries);
            return <label key={enquiry.leadId} className={`flex min-h-11 items-start gap-2 rounded-lg border bg-white p-3 ${locked ? "" : "cursor-pointer"} ${survivorLeadId === enquiry.leadId ? "border-teal-600" : "border-slate-200"}`}>
            <input type="radio" name="merge-survivor-lead" className="mt-1" checked={survivorLeadId === enquiry.leadId} onChange={() => setSurvivorLeadId(enquiry.leadId)} disabled={Boolean(plan.refusal) || Boolean(locked && locked !== enquiry.leadId)}/>
            <span>
              <span className="font-medium text-slate-900">Lead {enquiry.leadRef}</span>
              <span className="text-slate-600"> · {enquiry.funnelStage}{enquiry.open ? "" : " (closed)"}</span>
              <span className="block text-xs text-slate-500">
                {enquiry.customerId === plan.survivorId ? plan.survivorName : plan.loserName}
                {enquiry.hasScheduledAppointment ? " · appointment scheduled" : ""}
                {enquiry.liveQuoteDisplayIds.length ? ` · open quotes ${enquiry.liveQuoteDisplayIds.join(", ")}` : " · no open quotes"}
              </span>
            </span>
          </label>;
          })}
        </fieldset> : null}
        <p className="mt-3 text-xs text-slate-500">Zoho contacts: survivor {plan.survivorZohoContactId ?? "not linked"} · merged {plan.loserZohoContactId ?? "not linked"}</p>
        {plan.refusal ? <p className="mt-3 rounded bg-red-50 p-2 text-sm text-red-700">{plan.refusal}</p> : <p className="mt-3 rounded bg-amber-50 p-2 text-sm text-amber-900">Merging cannot be undone. {plan.loserName} stops being a separate customer; the survivor keeps its own contact details and takes any it is missing.</p>}
      </section> : null}

      <div className="mt-4 flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={() => onOpenChange(false)} disabled={pending}>Cancel</Button>
        <Button type="button" onClick={confirm} disabled={pending || !plan || !selected || Boolean(plan.refusal) || (plan.enquiries.length === 2 && !survivorLeadId)} className="bg-teal-600 text-white hover:bg-teal-700">
          {pending ? "Merging…" : "Confirm merge"}
        </Button>
      </div>
    </DialogContent>
  </Dialog>;
}
