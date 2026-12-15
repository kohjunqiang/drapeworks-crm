import Link from "next/link";

export function StaleBookingNotice({
  recoveryHref,
  canOpenLead,
}: {
  recoveryHref: string;
  canOpenLead: boolean;
}) {
  return (
    <div role="alert" className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
      <p className="font-medium">This booking link is no longer available.</p>
      <p className="mt-1">
        The appointment may have been completed, cancelled, marked no-show, or belong to an earlier enquiry.
        No customer was prefilled, so this consultation cannot be attached to the wrong person.
      </p>
      <Link href={recoveryHref} className="mt-3 inline-flex min-h-11 items-center font-medium text-teal-700 underline underline-offset-2 sm:min-h-0">
        {canOpenLead ? "Open the lead to start again" : "Back to Active Queue"}
      </Link>
    </div>
  );
}
