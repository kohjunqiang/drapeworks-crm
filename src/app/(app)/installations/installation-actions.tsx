"use client";

import { Ban, Check, Copy, Link2, RotateCw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { issueLink, resolveTask, revokeLink } from "@/lib/actions/schedule-admin";
import { cn } from "@/lib/utils";

type ActionRunner = () => Promise<void>;

async function copyText(text: string, successMessage: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(successMessage);
  } catch {
    toast.error("Copy failed. Select the link and copy it manually.");
  }
}

export function CopyLinkButton({ url, label = "Copy link" }: { url: string; label?: string }) {
  return (
    <Button type="button" variant="outline" className="min-h-11" onClick={() => void copyText(url, "Link copied")}>
      <Copy className="h-4 w-4" aria-hidden="true" />
      {label}
    </Button>
  );
}

export function ConfirmActionButton({
  label,
  confirmLabel,
  cancelLabel = "Cancel",
  description,
  destructive = false,
  disabled = false,
  onConfirm,
}: {
  label: string;
  confirmLabel: string;
  cancelLabel?: string;
  description?: string;
  destructive?: boolean;
  disabled?: boolean;
  onConfirm: ActionRunner;
}) {
  const [confirming, setConfirming] = useState(false);
  const [pending, startTransition] = useTransition();

  if (!confirming) {
    return (
      <Button
        type="button"
        variant={destructive ? "destructive" : "outline"}
        className="min-h-11"
        disabled={disabled}
        onClick={() => setConfirming(true)}
      >
        {destructive ? <Ban className="h-4 w-4" aria-hidden="true" /> : <RotateCw className="h-4 w-4" aria-hidden="true" />}
        {label}
      </Button>
    );
  }

  return (
    <div className="w-full space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-2">
      {description && <p className="text-sm text-amber-950">{description}</p>}
      <div className="flex flex-wrap gap-2">
      <Button
        type="button"
        variant={destructive ? "destructive" : "default"}
        className={cn("min-h-11", !destructive && "bg-teal-600 hover:bg-teal-700")}
        disabled={pending}
        onClick={() =>
          startTransition(async () => {
            await onConfirm();
            setConfirming(false);
          })
        }
      >
        {pending ? "Working…" : confirmLabel}
      </Button>
      <Button type="button" variant="ghost" className="min-h-11" disabled={pending} onClick={() => setConfirming(false)}>
        {cancelLabel}
      </Button>
      </div>
    </div>
  );
}

export function OrderInstallationLinkActions({
  orderId,
  linked,
  canIssue,
  issueBlockedReason,
}: {
  orderId: string;
  linked: boolean;
  canIssue: boolean;
  issueBlockedReason: string | null;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [manualCopy, setManualCopy] = useState<string | null>(null);

  function copyCurrentLink() {
    setManualCopy(null);
    startTransition(async () => {
      try {
        const result = await issueLink({ kind: "customer", orderId, rotate: false, existingOnly: true });
        if (!result.ok) {
          toast.error(result.error);
          return;
        }
        try {
          await navigator.clipboard.writeText(result.data.url);
          toast.success("Booking link copied");
        } catch {
          setManualCopy(result.data.url);
          toast.error("Clipboard unavailable. Select and copy the verified link below.");
        }
      } catch {
        toast.error("Could not verify the booking link. Try again.");
      } finally {
        router.refresh();
      }
    });
  }

  function generate() {
    startTransition(async () => {
      try {
        const result = await issueLink({ kind: "customer", orderId, rotate: false });
        if (result.ok) {
          toast.success("Booking link is active now");
        } else {
          toast.error(result.error);
        }
      } catch {
        toast.error("Could not generate the booking link. Try again.");
      } finally {
        router.refresh();
      }
    });
  }

  function rotate() {
    return async () => {
      setManualCopy(null);
      try {
        const result = await issueLink({ kind: "customer", orderId, rotate: true });
        if (result.ok) {
          toast.success("Replacement booking link is active now");
        } else {
          toast.error(result.error);
        }
      } catch {
        toast.error("Could not rotate the booking link. Try again.");
      } finally {
        router.refresh();
      }
    };
  }

  function revoke() {
    return async () => {
      setManualCopy(null);
      try {
        const result = await revokeLink({ kind: "customer", orderId });
        if (result.ok) {
          toast.success(result.data);
        } else {
          toast.error(result.error);
        }
      } catch {
        toast.error("Could not revoke the booking link. Try again.");
      } finally {
        router.refresh();
      }
    };
  }

  return (
    <div className="space-y-3">
      {linked ? (
        <p className="text-sm text-slate-600">The existing invitation stays active until it expires or is revoked.</p>
      ) : (
        <p className="text-sm text-slate-600">
          No customer booking link is active. A new link is active immediately.
        </p>
      )}
      {linked && canIssue && manualCopy && (
        <div>
          <Input
            readOnly
            value={manualCopy}
            aria-label="Customer booking link"
            className="min-h-11 font-mono text-xs"
            onFocus={(event) => event.currentTarget.select()}
          />
        </div>
      )}

      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        {!linked ? (
          <Button
            type="button"
            className="min-h-11 bg-teal-600 hover:bg-teal-700"
            disabled={pending || !canIssue}
            onClick={generate}
          >
            <Link2 className="h-4 w-4" aria-hidden="true" />
            {pending ? "Generating…" : "Generate booking link"}
          </Button>
        ) : null}
        {linked ? (
          <>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={pending || !canIssue}
              onClick={copyCurrentLink}
            >
              <Copy className="h-4 w-4" aria-hidden="true" />
              {pending ? "Checking…" : "Copy existing link"}
            </Button>
            <ConfirmActionButton
              label="Rotate link"
              confirmLabel="Confirm rotate"
              description="The old link and its unlocked sessions will expire immediately."
              disabled={pending || !canIssue}
              onConfirm={rotate()}
            />
            <ConfirmActionButton
              label="Revoke link"
              confirmLabel="Confirm revoke"
              description="This closes the link and any sessions opened through it."
              destructive
              disabled={pending}
              onConfirm={revoke()}
            />
          </>
        ) : null}
      </div>
      {!canIssue && issueBlockedReason ? (
        <p className="text-sm text-amber-800">
          {issueBlockedReason}
        </p>
      ) : null}
    </div>
  );
}

export function ResolveTaskButton({ taskId }: { taskId: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();

  return (
    <Button
      type="button"
      variant="outline"
      className="min-h-11"
      disabled={pending}
      onClick={() =>
        startTransition(async () => {
          try {
            const result = await resolveTask({ taskId });
            if (result.ok) {
              toast.success(result.data);
            } else {
              toast.error(result.error);
            }
          } catch {
            toast.error("Could not resolve the follow-up. Try again.");
          } finally {
            router.refresh();
          }
        })
      }
    >
      <Check className="h-4 w-4" aria-hidden="true" />
      {pending ? "Resolving…" : "Resolve"}
    </Button>
  );
}
