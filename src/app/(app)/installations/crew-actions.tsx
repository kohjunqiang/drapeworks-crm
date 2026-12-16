"use client";

import { KeyRound, Link2 } from "lucide-react";
import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { issueLink, revokeLink, saveCrewPins } from "@/lib/actions/schedule-admin";

import { ConfirmActionButton, CopyLinkButton } from "./installation-actions";

export function CrewLinkActions({
  url,
  pinsConfigured,
}: {
  url: string | null;
  pinsConfigured: boolean;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  function generate() {
    startTransition(async () => {
      try {
        const result = await issueLink({ kind: "crew", rotate: false });
        if (result.ok) {
          toast.success("Crew link is active now");
        } else {
          toast.error(result.error);
        }
      } catch {
        toast.error("Could not generate the crew link. Try again.");
      } finally {
        router.refresh();
      }
    });
  }

  function rotate() {
    return async () => {
      try {
        const result = await issueLink({ kind: "crew", rotate: true });
        if (result.ok) {
          toast.success("Replacement crew link is active now");
        } else {
          toast.error(result.error);
        }
      } catch {
        toast.error("Could not rotate the crew link. Try again.");
      } finally {
        router.refresh();
      }
    };
  }

  function revoke() {
    return async () => {
      try {
        const result = await revokeLink({ kind: "crew" });
        if (result.ok) {
          toast.success(result.data);
        } else {
          toast.error(result.error);
        }
      } catch {
        toast.error("Could not revoke the crew link. Try again.");
      } finally {
        router.refresh();
      }
    };
  }

  return (
    <div className="space-y-3">
      {url ? (
        <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto]">
          <Input
            readOnly
            value={url}
            aria-label="Crew portal link"
            className="min-h-11 font-mono text-xs"
            onFocus={(event) => event.currentTarget.select()}
          />
          <CopyLinkButton url={url} label="Copy crew link" />
        </div>
      ) : (
        <p className="text-sm text-slate-600">
          Share one crew link for monthly availability. A newly generated link is active immediately.
        </p>
      )}
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        {!url ? (
          <Button
            type="button"
            className="min-h-11 bg-teal-600 hover:bg-teal-700"
            disabled={pending || !pinsConfigured}
            onClick={generate}
          >
            <Link2 className="h-4 w-4" aria-hidden="true" />
            {pending ? "Generating…" : "Generate crew link"}
          </Button>
        ) : null}
        {url ? (
          <>
            <ConfirmActionButton label="Rotate crew link" confirmLabel="Confirm rotate" onConfirm={rotate()} />
            <ConfirmActionButton label="Revoke crew link" confirmLabel="Confirm revoke" destructive onConfirm={revoke()} />
          </>
        ) : null}
      </div>
      {!pinsConfigured ? (
        <p className="text-sm text-amber-800">Set the two crew PINs before generating a crew portal link.</p>
      ) : null}
    </div>
  );
}

export function CrewPinsForm({ pinsConfigured }: { pinsConfigured: boolean }) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const pins = [String(data.get("pin1") ?? "").trim(), String(data.get("pin2") ?? "").trim()];
    if (!pins.every((pin) => /^\d{4}$/.test(pin))) {
      setError("Enter exactly four digits for both PINs.");
      return;
    }
    if (pins[0] === pins[1]) {
      setError("Use two different 4-digit PINs.");
      return;
    }
    setError(null);
    startTransition(async () => {
      try {
        const result = await saveCrewPins({ pins });
        if (result.ok) {
          toast.success(result.data);
          formRef.current?.reset();
        } else {
          setError(result.error);
        }
      } catch {
        setError("Could not save crew PINs. Try again.");
      } finally {
        router.refresh();
      }
    });
  }

  return (
    <form ref={formRef} onSubmit={submit} className="space-y-3" noValidate>
      <div className="flex items-start gap-2">
        <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-teal-600" aria-hidden="true" />
        <div>
          <h3 className="text-sm font-semibold text-slate-900">Crew access PINs</h3>
          <p className="mt-1 text-sm text-slate-600">
            {pinsConfigured ? "Two PINs are configured." : "No crew PINs are configured."} Enter two different crew mobile endings. They are masked here and never shown again.
          </p>
        </div>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="grid gap-1 text-sm font-medium text-slate-800">
          First 4-digit PIN
          <Input
            name="pin1"
            type="password"
            inputMode="numeric"
            autoComplete="off"
            minLength={4}
            maxLength={4}
            pattern="[0-9]{4}"
            required
            className="min-h-11 tracking-[0.35em]"
          />
        </label>
        <label className="grid gap-1 text-sm font-medium text-slate-800">
          Second 4-digit PIN
          <Input
            name="pin2"
            type="password"
            inputMode="numeric"
            autoComplete="off"
            minLength={4}
            maxLength={4}
            pattern="[0-9]{4}"
            required
            className="min-h-11 tracking-[0.35em]"
          />
        </label>
      </div>
      {error ? <p role="alert" className="text-sm text-red-700">{error}</p> : null}
      <Button type="submit" className="min-h-11 bg-teal-600 hover:bg-teal-700" disabled={pending}>
        {pending ? "Saving…" : pinsConfigured ? "Replace PINs" : "Save PINs"}
      </Button>
    </form>
  );
}
