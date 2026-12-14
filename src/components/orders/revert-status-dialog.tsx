"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";

import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { revertOrderStatus } from "@/lib/actions/status";
import type { FulfilmentStatus } from "@/lib/db/schema";

type Props = {
  orderId: string;
  currentStatus: FulfilmentStatus;
  prevLabel: string;
};

export function RevertStatusDialog({ orderId, currentStatus, prevLabel }: Props) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function submit() {
    const trimmed = reason.trim();
    if (!trimmed) {
      setError("Reason required");
      return;
    }
    setError(null);
    startTransition(async () => {
      try {
        const result = await revertOrderStatus({ orderId, expectedStatus: currentStatus, reason: trimmed });
        if (!result.ok) {
          setError(result.error);
          return;
        }
        toast.success(`Reverted to ${prevLabel}`);
        setOpen(false);
        setReason("");
      } catch {
        setError("Revert failed. Refresh and try again.");
      }
    });
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="text-xs text-slate-500 hover:text-red-600"
      >
        ← Revert status
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>Revert to {prevLabel}</DialogTitle>
          </DialogHeader>
          <div className="space-y-3">
            <p className="text-xs text-slate-500">
              This will record a backward step in the timeline with the reason
              you provide.
            </p>
            <label className="block text-xs font-medium text-slate-600">
              Reason
            </label>
            <textarea
              rows={3}
              value={reason}
              onChange={(e) => {
                setReason(e.target.value);
                setError(null);
              }}
              placeholder="e.g. delivery rejected at site, returning to logistic stage"
              className="w-full px-3 py-2 border border-slate-200 rounded text-sm focus:outline-none focus:border-teal-500 bg-white"
            />
            {error ? <p role="alert" className="text-xs text-red-600">{error}</p> : null}
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setOpen(false)}
                disabled={pending}
                className="px-3 py-1.5 text-sm text-slate-600 hover:text-slate-900"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={submit}
                disabled={pending}
                className="px-4 py-1.5 text-sm bg-red-600 hover:bg-red-700 disabled:bg-slate-300 text-white rounded font-medium"
              >
                {pending ? "Reverting…" : "Revert"}
              </button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
