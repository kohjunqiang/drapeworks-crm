"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";

import { recheckPayment } from "@/lib/actions/order-payments";

// 18C UI item 3: an in-flight (pending / unconfirmed) row can be checked
// against Zoho Books by hand. Success is a toast because the refresh replaces
// the row; a failure is a full-width line under it. The recheck never creates
// a second payment.
export function RecheckPaymentButton({ paymentId }: { paymentId: string }) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function check() {
    setError(null);
    startTransition(async () => {
      try {
        const result = await recheckPayment({ paymentId });
        if (!result.ok) {
          setError(result.error);
          return;
        }
        toast.success("Confirmed in Zoho Books — the payment now counts.");
        router.refresh();
      } catch {
        setError("Could not check the payment. Please try again.");
      }
    });
  }

  return (
    <>
      <button
        type="button"
        onClick={check}
        disabled={pending}
        className="col-start-2 row-start-1 min-h-11 justify-self-end px-1 text-sm font-medium text-teal-700 hover:text-teal-800 disabled:text-slate-400 sm:min-h-0"
      >
        {pending ? "Checking…" : "Check again"}
      </button>
      {error ? (
        <p role="alert" className="col-span-2 row-start-3 mt-1 text-left text-xs text-red-600">
          {error}
        </p>
      ) : null}
    </>
  );
}
