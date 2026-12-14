"use client";

import Link from "next/link";

import { Button } from "@/components/ui/button";
import { ASK_ADMIN_TO_MERGE } from "@/lib/customers/collision-types";

import { useRevealOnShow } from "./use-reveal-on-show";

export type CustomerMatch = {
  customerId: string;
  name: string;
  leadId?: string | null;
  leadRef: string | null;
  canLink: boolean;
  refusal?: string | null;
};

/**
 * "Matches <customer> · lead <ref>" inside a lead-side form. Link is a plain
 * button (never the form's default submit, so Enter cannot confirm it) and
 * hands the confirmed customer id straight to the caller. Without Link it
 * shows why: the merge rule, or that an admin must merge.
 */
export function CustomerMatchPanel({
  match,
  pending,
  onLink,
  linkLabel = "Link customers and save",
}: {
  match: CustomerMatch;
  pending: boolean;
  /** `form` is the form the panel sits in (null when it is outside one). */
  onLink: (customerId: string, form: HTMLFormElement | null) => void;
  linkLabel?: string;
}) {
  const ref = useRevealOnShow<HTMLDivElement>(match);
  return (
    <div
      ref={ref}
      role="alert"
      tabIndex={-1}
      className="rounded-lg border border-teal-200 bg-teal-50 p-3 text-sm text-teal-900 outline-none focus-visible:ring-2 focus-visible:ring-teal-300"
    >
      <p>
        Matches <span className="font-medium">{match.name}</span>
        {match.leadRef ? (
          <>
            {" · lead "}
            {match.leadId ? (
              <Link href={`/leads/${match.leadId}`} className="font-mono underline underline-offset-2">{match.leadRef}</Link>
            ) : (
              <span className="font-mono">{match.leadRef}</span>
            )}
          </>
        ) : null}
        .{" "}
        <Link href={`/customers/${match.customerId}`} className="underline underline-offset-2">Open customer</Link>
      </p>
      {match.canLink ? (
        <Button
          type="button"
          variant="outline"
          disabled={pending}
          onClick={(event) => onLink(match.customerId, event.currentTarget.form)}
          className="mt-2 min-h-11 border-teal-300 bg-white text-teal-700 hover:bg-teal-100"
        >
          {linkLabel}
        </Button>
      ) : (
        <p className="mt-1 text-xs">{match.refusal ?? ASK_ADMIN_TO_MERGE} Nothing was saved.</p>
      )}
    </div>
  );
}
