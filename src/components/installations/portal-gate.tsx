"use client";

import { CalendarDays, LockKeyhole } from "lucide-react";
import { useRouter } from "next/navigation";
import { useId, useState, useSyncExternalStore, useTransition } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { unlockPortal } from "@/lib/actions/portal-unlock";

const subscribeToHydration = () => () => {};

export function PortalGate({ token, kind }: { token: string; kind: "customer" | "crew" }) {
  const router = useRouter();
  const pinId = useId();
  const errorId = useId();
  const [error, setError] = useState("");
  const [refreshing, startTransition] = useTransition();
  const { control, handleSubmit, reset, setFocus, formState: { isSubmitting } } = useForm({ defaultValues: { pin: "" } });
  const pin = useWatch({ control, name: "pin" });
  const hydrated = useSyncExternalStore(subscribeToHydration, () => true, () => false);
  const busy = isSubmitting || refreshing;

  const submit = handleSubmit(async (values) => {
    setError("");
    try {
      const result = await unlockPortal({ token, kind, pin: values.pin });
      if (result.ok) {
        reset();
        startTransition(() => router.refresh());
        return;
      }
      setError(result.error);
    } catch {
      setError("We couldn’t open this link. Please try again.");
    }
    setFocus("pin", { shouldSelect: true });
  });

  const crew = kind === "crew";

  return (
    <section className="mx-auto w-full max-w-md overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
      <div className="flex items-center gap-2 border-b border-teal-800 bg-teal-950 px-5 py-4 text-sm font-semibold text-white sm:px-6">
        <CalendarDays aria-hidden="true" className="size-4 text-teal-200" />
        Drapeworks
      </div>
      <div className="p-5 sm:p-7">
        <div className="mb-5 space-y-2">
          <LockKeyhole aria-hidden="true" className="box-content size-5 rounded-xl bg-teal-50 p-2.5 text-teal-800" />
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
            {crew ? "Unlock installer portal" : "Unlock your booking"}
          </h1>
          <p className="text-sm text-slate-600">
            {crew ? "Enter your code to see crew availability and jobs." : "Enter your code to view your installation times."}
          </p>
        </div>
        <form onSubmit={submit} className="space-y-4" aria-busy={busy || !hydrated}>
          <div className="space-y-2.5">
            <Label htmlFor={pinId}>Last 4 digits of your mobile</Label>
            <Controller
              name="pin"
              control={control}
              render={({ field }) => (
                <div className="group relative max-w-60 rounded-lg focus-within:ring-2 focus-within:ring-teal-600 focus-within:ring-offset-2">
                  <input
                    {...field}
                    id={pinId}
                    type="password"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    aria-invalid={Boolean(error)}
                    aria-describedby={error ? errorId : undefined}
                    disabled={!hydrated}
                    readOnly={busy}
                    className="absolute inset-0 size-full cursor-text text-base opacity-0"
                    onChange={(event) => {
                      field.onChange(event.target.value.replace(/\D/g, "").slice(0, 4));
                      if (error) setError("");
                    }}
                  />
                  <div aria-hidden="true" className="pointer-events-none grid grid-cols-4 gap-2">
                    {Array.from({ length: 4 }, (_, index) => (
                      <span
                        key={index}
                        className={`grid min-h-12 place-items-center rounded-lg border bg-slate-50 ${error ? "border-red-600" : "border-slate-300"}`}
                      >
                        {index < pin.length && <span className="size-2.5 rounded-full bg-teal-900" />}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            />
          </div>
          {error && <p role="alert" id={errorId} className="text-sm text-red-700">{error}</p>}
          <Button
            type="submit"
            disabled={!hydrated || pin.length !== 4 || busy}
            className="min-h-11 w-full bg-teal-700 px-4 text-white hover:bg-teal-800 sm:w-auto"
          >
            {busy ? "Unlocking…" : "Unlock"}
          </Button>
        </form>
      </div>
    </section>
  );
}
