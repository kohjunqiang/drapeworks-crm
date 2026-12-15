"use client";

// The purchase orders generated from an order's frozen measurements.
//
// Two jobs, and the second is the one that matters today. The first is to hand
// somebody the document — download on a desktop, the Web Share API on a phone,
// which is what puts it into WeChat, where the vendors actually are and why 微信
// is on the letterhead. The second is to explain, on the days there is no
// document at all, EXACTLY WHY NOT. That is the normal case right now: most of
// the Chinese labels are still null, generation refuses on each one, and this is
// the screen where a person finds that out. "No documents" would tell them
// nothing and send them to ask a developer.

import { useState, useSyncExternalStore, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  generateOrderPos,
  getPoDownloadUrl,
} from "@/lib/actions/procurement";

export type PoListItem = {
  id: string;
  category: string | null;
  /** The vendor's Latin name, or null if the vendor row has gone. */
  vendorName: string | null;
  vendorNameCn: string | null;
  /** Snapshot of order_reference at generation — what the PDF itself says. */
  poNumber: string;
  /** Preformatted on the server: this is Singapore's day, not the browser's. */
  generatedLabel: string;
  supersededLabel: string | null;
  notes: string | null;
};

const BUTTON =
  "px-3 py-1.5 text-sm border border-slate-300 rounded hover:bg-slate-50 " +
  "disabled:opacity-50 disabled:hover:bg-transparent whitespace-nowrap";

const CATEGORY_LABELS: Record<string, string> = {
  day: "Day curtains",
  night: "Night curtains",
  blind: "Blinds",
  mesh: "Mesh",
};

// Mesh vendor rows carry a Chinese print name for the PDF. The CRM's own
// vendor name remains primary everywhere in the CRM; the PDF is the only
// place the print name leads. Curtain rows keep their established order.
function vendorNames(po: PoListItem): { primary: string; secondary: string | null } {
  if (po.category === "mesh") {
    return {
      primary: po.vendorName ?? po.vendorNameCn ?? "Vendor no longer listed",
      secondary: po.vendorName && po.vendorNameCn ? po.vendorNameCn : null,
    };
  }
  return {
    primary: po.vendorNameCn ?? po.vendorName ?? "Vendor no longer listed",
    secondary: po.vendorNameCn && po.vendorName ? po.vendorName : null,
  };
}

/**
 * Whether this device can share a file at all.
 *
 * Sharing is the point of this screen on a phone: it is what puts the PDF into
 * WeChat, which is how the vendors are actually reached. Desktop Chrome has
 * navigator.share on Android and ChromeOS only, so this resolves to
 * download-only on a laptop by itself, with no user-agent sniffing.
 */
function hasWebShare(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.share === "function" &&
    typeof navigator.canShare === "function"
  );
}

/** The capability never changes within a page's life, so there is nothing to
 *  subscribe to — useSyncExternalStore is here for its server snapshot. */
function subscribeNever(): () => void {
  return () => {};
}

async function fetchPo(poId: string): Promise<{ file: File; url: string }> {
  const { url, fileName } = await getPoDownloadUrl(poId);
  const response = await fetch(url);
  if (!response.ok) throw new Error("Could not fetch that purchase order.");
  const blob = await response.blob();
  return {
    file: new File([blob], fileName, { type: "application/pdf" }),
    url,
  };
}

/**
 * The document itself, on screen, before anyone sends it.
 *
 * It renders the STORED PDF rather than a second HTML version of the same
 * layout. A replica would be one more thing to keep in step with the vendor's
 * copy, and the day the two drift the preview is worse than none — you would be
 * approving a page nobody receives. The browser's own viewer shows the bytes
 * that were uploaded.
 *
 * The signed URL is fetched by the caller, before this opens, so there is no
 * loading state in here to get wrong. iOS Safari will not render a PDF inside
 * an iframe, so "Open in a new tab" is a real fallback, not decoration.
 */
function PreviewDialog({
  po,
  url,
  onClose,
}: {
  po: PoListItem;
  /** Null when nothing is being previewed — the dialog is closed. */
  url: string | null;
  onClose: () => void;
}) {
  return (
    <Dialog open={url != null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="text-base">
            PO {po.poNumber} · {vendorNames(po).primary}
          </DialogTitle>
        </DialogHeader>
        {url && (
          <>
            <iframe
              src={url}
              title={`Purchase order ${po.poNumber}`}
              className="w-full h-[65vh] border border-slate-200 rounded bg-slate-50"
            />
            <a
              href={url}
              target="_blank"
              rel="noopener noreferrer"
              className="text-xs font-medium text-teal-700 underline underline-offset-2 hover:text-teal-800"
            >
              Open in a new tab
            </a>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

function PoRow({ po }: { po: PoListItem }) {
  const [busy, setBusy] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const canShare = useSyncExternalStore(
    subscribeNever,
    hasWebShare,
    // The server has no navigator, so it renders the desktop answer and the
    // button appears on the client pass. Reading navigator during render
    // instead would be a hydration mismatch.
    () => false,
  );

  const superseded = po.supersededLabel != null;
  const names = vendorNames(po);

  async function download() {
    setBusy(true);
    try {
      const { url } = await fetchPo(po.id);
      // The signed URL already carries a Content-Disposition, so a plain anchor
      // downloads rather than navigating away from the order.
      const a = document.createElement("a");
      a.href = url;
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not open that PO");
    } finally {
      setBusy(false);
    }
  }

  async function preview() {
    setBusy(true);
    try {
      // Inline, not as an attachment: this one is meant to be read on screen.
      const { url } = await getPoDownloadUrl(po.id, "inline");
      setPreviewUrl(url);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not open that PO");
    } finally {
      setBusy(false);
    }
  }

  async function share() {
    setBusy(true);
    try {
      const { file } = await fetchPo(po.id);
      if (!navigator.canShare({ files: [file] })) {
        toast.error("This device cannot share a PDF. Download it instead.");
        return;
      }
      await navigator.share({ files: [file], title: `PO ${po.poNumber}` });
    } catch (e) {
      // Dismissing the share sheet throws AbortError. That is a person changing
      // their mind, not a failure, and a red toast for it is noise.
      if (e instanceof DOMException && e.name === "AbortError") return;
      toast.error(e instanceof Error ? e.message : "Could not share that PO");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div
      className={`border-t border-slate-100 px-4 py-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between ${
        superseded ? "bg-slate-50/60" : ""
      }`}
    >
      <div className="min-w-0">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span
            className={`text-sm font-semibold break-words ${
              superseded ? "line-through text-slate-400" : "text-slate-900"
            }`}
          >
            {names.primary}
          </span>
          {names.secondary && (
            <span
              className={`text-xs break-words ${
                superseded ? "line-through text-slate-400" : "text-slate-500"
              }`}
            >
              {names.secondary}
            </span>
          )}
          <span className="text-xs text-slate-500 tabular-nums">
            PO {po.poNumber}
          </span>
          {po.category && (
            <span className="rounded bg-teal-50 px-1.5 py-0.5 text-[11px] font-medium text-teal-800">
              {CATEGORY_LABELS[po.category] ?? po.category}
            </span>
          )}
        </div>
        <p className="mt-0.5 text-xs text-slate-500">
          Generated {po.generatedLabel}
          {po.supersededLabel && (
            <>
              {" · "}
              <span className="font-medium text-amber-800">
                superseded {po.supersededLabel}
              </span>
            </>
          )}
        </p>
        {po.notes && (
          <p className="mt-1 text-xs text-slate-600 break-words">
            <span className="font-medium">备注:</span> {po.notes}
          </p>
        )}
      </div>

      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={preview}
          disabled={busy}
          className={BUTTON}
        >
          Preview
        </button>
        <PreviewDialog
          po={po}
          url={previewUrl}
          onClose={() => setPreviewUrl(null)}
        />
        {canShare && (
          <button type="button" onClick={share} disabled={busy} className={BUTTON}>
            Share
          </button>
        )}
        <button type="button" onClick={download} disabled={busy} className={BUTTON}>
          {busy ? "Opening…" : "Download"}
        </button>
      </div>
    </div>
  );
}

export function PoGenerationButton({
  orderId,
  hasDocuments,
  variant = "primary",
  label,
  meshPo = false,
}: {
  orderId: string;
  hasDocuments: boolean;
  variant?: "primary" | "secondary";
  label?: string;
  /** True only for orders flagged into generated mesh POs. */
  meshPo?: boolean;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [open, setOpen] = useState(false);

  function run() {
    startTransition(async () => {
      try {
        const { count } = await generateOrderPos(orderId);
        toast.success(
          `${count} purchase order${count === 1 ? "" : "s"} generated`,
        );
        setOpen(false);
        router.refresh();
      } catch (e) {
        // The refusal names every missing label, so it is worth reading in full
        // rather than being cut down to "Could not generate".
        toast.error(e instanceof Error ? e.message : "Could not generate", {
          duration: 12000,
        });
      }
    });
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        disabled={pending}
        className={variant === "primary"
          ? "px-3 py-1.5 text-sm bg-orange-600 hover:bg-orange-700 disabled:bg-slate-300 text-white rounded font-medium whitespace-nowrap"
          : "px-3 py-1.5 text-sm border border-slate-300 bg-white hover:bg-slate-50 disabled:bg-slate-100 text-slate-700 rounded font-medium whitespace-nowrap"}
      >
        {pending
          ? "Generating…"
          : label ?? (hasDocuments
            ? "Regenerate"
            : "Generate now")}
      </button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>
              {meshPo
                ? hasDocuments
                  ? "Regenerate the mesh purchase orders"
                  : "Generate the mesh purchase orders"
                : hasDocuments
                  ? "Regenerate the purchase orders"
                  : "Generate the purchase orders"}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3 text-sm text-slate-700">
            <p>
              {meshPo
                ? "This builds one Mesh purchase order for each vendor from the frozen panel measurements. It does not send anything; a person still sends each PDF to its vendor by hand."
                : "This builds separate Day curtain, Night curtain, and Blinds documents for each vendor from the frozen measurements."}
            </p>
            {hasDocuments && (
              <ul className="list-disc pl-5 space-y-1">
                <li>
                  The documents already generated are{" "}
                  <span className="font-medium">superseded</span>. They stay
                  downloadable, because a vendor may already be working from
                  one.
                </li>
                <li>
                  <span className="font-medium">
                    No vendor is notified.
                  </span>{" "}
                  Whoever sent the old document has to send the new one, by
                  hand, the same way.
                </li>
              </ul>
            )}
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
                onClick={run}
                disabled={pending}
                className="px-4 py-1.5 text-sm bg-orange-600 hover:bg-orange-700 disabled:bg-slate-300 text-white rounded font-medium"
              >
                {pending
                  ? "Generating…"
                  : hasDocuments
                    ? "Supersede and regenerate"
                    : "Generate"}
              </button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function PoList({
  pos,
  problems,
  hasCurtains,
  hasBlinds,
  hasMesh = false,
  meshPo = false,
  isAdmin = false,
}: {
  pos: PoListItem[];
  hasCurtains: boolean;
  hasBlinds: boolean;
  /** Show generated mesh documents. Unflagged mesh orders never reach this. */
  hasMesh?: boolean;
  /** True only for mesh orders flagged into generated POs. */
  meshPo?: boolean;
  /** Admin status from the server page; used only for flagged mesh remedies. */
  isAdmin?: boolean;
  /**
   * Why there is no current document, from the same loader generation uses.
   * Empty when the documents are up to date.
   */
  problems: string[];
}) {
  return (
    <div className="border border-slate-200 rounded overflow-hidden bg-white">
      <div className="bg-slate-50 px-4 py-2">
        <span className="text-sm font-semibold text-slate-800">
          Purchase orders <span className="text-slate-500">采购订单</span>
        </span>
      </div>

      {problems.length > 0 && (
        <div className="border-t border-amber-200 bg-amber-50 px-4 py-4">
          <p className="text-sm font-medium text-amber-900">
            {pos.length === 0
              ? "No purchase order could be generated for this order."
              : "The documents below cannot be regenerated as things stand."}
          </p>
          <p className="mt-1 text-xs text-amber-900/80">
            Every cell of a 采购订单 is a cutting instruction, so anything the
            system does not know it refuses to print rather than leaving blank.
            Fix these and generate again:
          </p>
          <ul className="mt-2 space-y-1 text-sm text-amber-900">
            {problems.map((problem) => (
              <li key={problem}>⚠ {problem}</li>
            ))}
          </ul>
          {meshPo ? (
            isAdmin ? (
              <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1">
                <Link
                  href="/admin/product/mesh"
                  className="text-sm font-medium text-teal-700 underline underline-offset-2 hover:text-teal-800"
                >
                  Admin → Product → Mesh
                </Link>
                <Link
                  href="/admin/procurement"
                  className="text-sm font-medium text-teal-700 underline underline-offset-2 hover:text-teal-800"
                >
                  Admin → Procurement
                </Link>
              </div>
            ) : (
              <p className="mt-3 text-sm font-medium text-amber-900">
                Ask an admin to fix the mesh catalogue or procurement configuration.
              </p>
            )
          ) : (
            <Link
              href="/admin/procurement"
              className="mt-3 inline-block text-sm font-medium text-teal-700 underline underline-offset-2 hover:text-teal-800"
            >
              Admin → Procurement
            </Link>
          )}
        </div>
      )}

      {hasCurtains && (
        <section className="border-t border-slate-200">
          <h3 className="bg-slate-50/70 px-4 py-2 text-sm font-semibold text-slate-700">
            Curtain orders
          </h3>
          {["day", "night"].map((category) => {
            const rows = pos.filter((po) => po.category === category);
            if (rows.length === 0) return null;
            return (
              <section key={category}>
                <h4 className="border-t border-slate-100 px-4 py-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500">
                  {CATEGORY_LABELS[category]}
                </h4>
                {rows.map((po) => <PoRow key={po.id} po={po} />)}
              </section>
            );
          })}
          {!pos.some((po) => po.category === "day" || po.category === "night") && (
            <p className="border-t border-slate-100 px-4 py-3 text-sm text-slate-500">
              Day and Night curtain PDFs will appear here after generation.
            </p>
          )}
        </section>
      )}

      {hasBlinds && (
        <section className="border-t border-slate-200">
          <h3 className="bg-slate-50/70 px-4 py-2 text-sm font-semibold text-slate-700">
            Blinds order
          </h3>
          {pos.filter((po) => po.category === "blind").map((po) => (
            <PoRow key={po.id} po={po} />
          ))}
          {!pos.some((po) => po.category === "blind") && (
            <p className="border-t border-slate-100 px-4 py-3 text-sm text-slate-500">
              The blinds PDF will appear here after generation.
            </p>
          )}
        </section>
      )}

      {hasMesh && (
        <section className="border-t border-slate-200">
          <h3 className="bg-slate-50/70 px-4 py-2 text-sm font-semibold text-slate-700">
            Mesh orders
          </h3>
          {pos.filter((po) => po.category === "mesh").map((po) => (
            <PoRow key={po.id} po={po} />
          ))}
          {!pos.some((po) => po.category === "mesh") && (
            <p className="border-t border-slate-100 px-4 py-3 text-sm text-slate-500">
              The mesh PDFs will appear here after generation.
            </p>
          )}
        </section>
      )}

      {pos.some((po) => !po.category || po.category === "legacy") && (
        <section className="border-t border-slate-200">
          <h3 className="bg-slate-50/70 px-4 py-2 text-xs font-semibold uppercase tracking-wide text-slate-600">
            Earlier combined POs
          </h3>
          {pos
            .filter((po) => !po.category || po.category === "legacy")
            .map((po) => <PoRow key={po.id} po={po} />)}
        </section>
      )}
    </div>
  );
}
