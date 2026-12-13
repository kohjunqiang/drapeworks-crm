import Link from "next/link";

// Phase 18A "Past customer" marker. Shared by /customers and the lead views;
// whether to show it is computed server-side (see lib/customers/past-customer).
// In lead views it links to the customer page (pass customerId).
const BADGE = "inline-flex rounded-full bg-teal-100 px-2 py-0.5 text-xs font-medium text-teal-700";

export function PastCustomerBadge({ customerId, className = "" }: { customerId?: string | null; className?: string }) {
  if (customerId) {
    return <Link href={`/customers/${customerId}`} title="Open customer page" className={`${BADGE} hover:bg-teal-200 hover:underline ${className}`.trim()}>Past customer</Link>;
  }
  return <span className={`${BADGE} ${className}`.trim()}>Past customer</span>;
}
