import Link from "next/link";

import { PastCustomerBadge } from "./past-customer-badge";

/**
 * The lead's customer, shown the same way on the lead page and in the lead
 * modal: the Past customer badge (when it applies) and a link to the
 * customer page.
 */
export function LeadCustomerMarkers({ customerId, pastCustomer }: { customerId: string | null | undefined; pastCustomer: boolean }) {
  if (!customerId) return null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-2 text-sm">
      {pastCustomer ? <PastCustomerBadge customerId={customerId}/> : null}
      <Link href={`/customers/${customerId}`} className="font-medium text-teal-700 underline underline-offset-2 hover:text-teal-800">Customer page</Link>
    </div>
  );
}
