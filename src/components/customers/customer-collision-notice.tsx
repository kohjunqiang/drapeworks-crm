"use client";

import Link from "next/link";

import { Button } from "@/components/ui/button";
import { ASK_ADMIN_TO_MERGE, type CustomerCollisionRefusal } from "@/lib/customers/collision-types";

import { useRevealOnShow } from "./use-reveal-on-show";

/**
 * "Matches <customer>, lead <ref>" with Link (when this user may link) or the
 * reason Link is not offered. Link re-submits the same form with the confirmed
 * customer id; the server merges and saves in one transaction. The notice
 * scrolls into view and takes focus when it appears.
 */
export function CustomerCollisionNotice({
  refusal,
  pending,
  onLink,
  linkLabel = "Link customers and save",
}: {
  refusal: CustomerCollisionRefusal;
  pending: boolean;
  onLink: (customerId: string) => void;
  linkLabel?: string;
}) {
  const collision = refusal.collision;
  const ref = useRevealOnShow<HTMLDivElement>(refusal);
  return (
    <div
      ref={ref}
      role="alert"
      tabIndex={-1}
      className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900 outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
    >
      {collision ? (
        <>
          <p>
            Matches <span className="font-medium">{collision.name}</span>
            {collision.leadRef ? (
              <>
                {", lead "}
                {collision.leadId ? (
                  <Link href={`/leads/${collision.leadId}`} className="font-mono text-teal-700 underline">
                    {collision.leadRef}
                  </Link>
                ) : (
                  <span className="font-mono">{collision.leadRef}</span>
                )}
              </>
            ) : null}
            .{" "}
            <Link href={`/customers/${collision.customerId}`} className="text-teal-700 underline">
              Open customer
            </Link>
          </p>
          {collision.canLink ? (
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => onLink(collision.customerId)}
              className="mt-2 min-h-11 border-teal-300 bg-white text-teal-700 hover:bg-teal-50"
            >
              {linkLabel}
            </Button>
          ) : (
            <p className="mt-1 font-medium">{collision.refusal ?? ASK_ADMIN_TO_MERGE} Nothing was saved.</p>
          )}
        </>
      ) : (
        <p>{refusal.error}</p>
      )}
    </div>
  );
}
