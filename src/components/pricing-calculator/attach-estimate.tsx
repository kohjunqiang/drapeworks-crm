"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  attachEstimate,
  listAttachableAppointments,
  type AttachableAppointment,
  type EstimateSummary,
} from "@/lib/actions/appointment-estimates";
import { formatSGD } from "@/lib/money";
import type { CalculatorValues } from "@/lib/validation/pricing-calculator";
import { cn } from "@/lib/utils";

const SG_DATE_TIME = new Intl.DateTimeFormat("en-SG", {
  timeZone: "Asia/Singapore",
  dateStyle: "medium",
  timeStyle: "short",
});
const SG_DATE = new Intl.DateTimeFormat("en-SG", {
  timeZone: "Asia/Singapore",
  dateStyle: "medium",
});

const dateTime = (value: Date | string) => SG_DATE_TIME.format(new Date(value));
const date = (value: Date | string) => SG_DATE.format(new Date(value));

type Props = {
  values: CalculatorValues;
  override: string | null;
  calculatedCents: number;
  netCostCents: number;
  disabledReason: string | null;
  compact?: boolean;
  onAttached: (result: { appointmentId: string; revision: number }, row: AttachableAppointment) => void;
};

function statusChip(status: AttachableAppointment["status"]) {
  return cn(
    "rounded px-1.5 py-0.5 text-[11px] font-medium",
    status === "scheduled" && "bg-teal-100 text-teal-700",
    status === "completed" && "bg-emerald-100 text-emerald-700",
    status === "cancelled" && "bg-slate-100 text-slate-500",
    status === "no_show" && "bg-slate-100 text-slate-500",
  );
}

export function AttachEstimateControl({
  values,
  override,
  calculatedCents,
  netCostCents,
  disabledReason,
  compact = false,
  onAttached,
}: Props) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const [rows, setRows] = useState<AttachableAppointment[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [conflict, setConflict] = useState<EstimateSummary | null | undefined>(undefined);
  const [conflictRow, setConflictRow] = useState<AttachableAppointment | null>(null);
  const [pending, start] = useTransition();
  const request = useRef(0);

  useEffect(() => {
    if (!open) return;
    const id = ++request.current;
    let cancelled = false;
    const timeout = window.setTimeout(() => {
      void listAttachableAppointments({ query: filter.trim() || undefined })
        .then((result) => {
          if (cancelled || request.current !== id) return;
          setRows(result.appointments);
        })
        .catch(() => {
          if (cancelled || request.current !== id) return;
          setError("Could not load appointments. Try again.");
        })
        .finally(() => {
          if (!cancelled && request.current === id) setLoading(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
    };
  }, [open, filter]);

  function openPicker() {
    setConfirmingId(null);
    setConflict(undefined);
    setConflictRow(null);
    setError(null);
    setLoading(true);
    setOpen(true);
  }

  function submit(row: AttachableAppointment, expectedRevision: number | null) {
    start(async () => {
      try {
        const result = await attachEstimate({
          appointmentId: row.appointmentId,
          values,
          override,
          expectedCalculatedCents: calculatedCents,
          expectedNetCostCents: netCostCents,
          expectedRevision,
        });
        if (!result.ok) {
          if (result.code === "prices_changed") {
            toast.error("Prices changed while you were working — review the updated totals and attach again");
            setOpen(false);
            router.refresh();
            return;
          }
          if (result.code === "estimate_changed") {
            setConflict(result.current);
            setConflictRow(row);
            setConfirmingId(null);
            return;
          }
          setError(result.message);
          return;
        }
        setOpen(false);
        toast.success(`Estimate attached to ${row.leadName}`, {
          description: <a className="font-medium text-teal-700 underline" href={`/leads/${row.leadId}`}>Open lead</a>,
        });
        onAttached({ appointmentId: result.appointmentId, revision: result.revision }, row);
      } catch {
        setError("Could not attach the estimate. Try again.");
      }
    });
  }

  function choose(row: AttachableAppointment) {
    if (row.existingEstimate) {
      setConfirmingId(row.appointmentId);
      setConflict(undefined);
      return;
    }
    submit(row, null);
  }

  return <>
    <Button
      type="button"
      disabled={disabledReason !== null || pending}
      title={disabledReason ?? undefined}
      className={cn(
        "min-h-11 bg-teal-600 text-white hover:bg-teal-700",
        compact && "shrink-0 px-3 text-xs sm:text-sm",
      )}
      onClick={openPicker}
    >
      Attach to appointment
    </Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-w-[calc(100%-1rem)] sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Attach estimate to an appointment</DialogTitle>
          <DialogDescription>
            Scheduled appointments and appointments completed in the last 30 days. Attaching does not create an order.
          </DialogDescription>
        </DialogHeader>
        <Input
          type="search"
          maxLength={80}
          value={filter}
          onChange={(event) => {
            setFilter(event.target.value);
            setError(null);
            setLoading(true);
          }}
          placeholder="Filter by lead name"
          aria-label="Filter by lead name"
        />
        {conflict !== undefined && (
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm">
            {conflict ? (
              <>
                <p className="font-medium text-slate-900">This estimate changed since you opened the picker.</p>
                <p className="mt-1 text-slate-600">
                  Current estimate {formatSGD(conflict.finalPriceCents)} saved {dateTime(conflict.updatedAt)} by {conflict.updatedByName}.
                </p>
              </>
            ) : (
              <p className="font-medium text-slate-900">The estimate state changed since you opened the picker.</p>
            )}
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                type="button"
                className="bg-teal-600 text-white hover:bg-teal-700"
                disabled={pending || !conflictRow}
                onClick={() => {
                  if (conflictRow) submit(conflictRow, conflict?.revision ?? null);
                }}
              >
                Replace it
              </Button>
              <Button type="button" variant="outline" disabled={pending} onClick={() => setConflict(undefined)}>Back</Button>
            </div>
          </div>
        )}
        {error && <p role="alert" className="text-sm font-medium text-red-600">{error}</p>}
        <div className="max-h-[55dvh] overflow-y-auto rounded-lg border border-slate-200">
          {loading ? (
            <p className="p-4 text-sm text-slate-500">Loading appointments…</p>
          ) : rows.length === 0 ? (
            <p className="p-4 text-sm text-slate-500">No attachable appointments found.</p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {rows.map((row) => (
                <li key={row.appointmentId} className="p-3">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="font-medium text-slate-900">{row.leadName}</p>
                        <span className={statusChip(row.status)}>{row.status === "no_show" ? "No-show" : row.status[0].toUpperCase() + row.status.slice(1)}</span>
                        {row.isMine && <span className="rounded bg-teal-50 px-1.5 py-0.5 text-[11px] font-medium text-teal-700">Yours</span>}
                      </div>
                      <p className="mt-1 text-sm text-slate-600">
                        {dateTime(row.scheduledAt)}{row.development ? ` · ${row.development}` : ""}
                      </p>
                      {row.existingEstimate && (
                        <p className="mt-1 text-xs text-slate-500">
                          Replaces estimate {formatSGD(row.existingEstimate.finalPriceCents)} saved {date(row.existingEstimate.updatedAt)} by {row.existingEstimate.updatedByName}
                        </p>
                      )}
                    </div>
                    <Button
                      type="button"
                      variant={row.existingEstimate ? "outline" : "default"}
                      className="min-h-11 shrink-0"
                      disabled={pending}
                      onClick={() => choose(row)}
                    >
                      {pending ? "Attaching…" : row.existingEstimate ? "Replace…" : "Attach"}
                    </Button>
                  </div>
                  {confirmingId === row.appointmentId && row.existingEstimate && (
                    <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3">
                      <p className="text-sm font-medium text-slate-900">Replace the existing estimate for {row.leadName}?</p>
                      <div className="mt-2 flex flex-wrap gap-2">
                        <Button
                          type="button"
                          className="bg-teal-600 text-white hover:bg-teal-700"
                          disabled={pending}
                          onClick={() => submit(row, row.existingEstimate!.revision)}
                        >
                          Replace
                        </Button>
                        <Button type="button" variant="outline" disabled={pending} onClick={() => setConfirmingId(null)}>Back</Button>
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      </DialogContent>
    </Dialog>
  </>;
}
