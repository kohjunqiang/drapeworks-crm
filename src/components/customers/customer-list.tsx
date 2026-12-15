import Link from "next/link";

import { PastCustomerBadge } from "@/components/customers/past-customer-badge";

export type CustomerListRow = {
  id: string;
  name: string;
  mobile: string | null;
  telegram_chat_id: string | null;
  lead_id: string | null;
  lead_ref: string | null;
  funnel_stage: string | null;
  job_count: string;
  zoho_contact_id: string | null;
  past_customer: boolean;
};

export function CustomerDesktopTable({ rows }: { rows: readonly CustomerListRow[] }) {
  return (
    <div className="hidden overflow-hidden rounded-lg border border-slate-200 bg-white md:block">
      <table className="w-full text-sm">
        <thead><tr className="border-b border-slate-200 bg-slate-50 text-left text-xs font-medium uppercase tracking-wide text-slate-500">
          {["Name", "Mobile", "Telegram", "Lead", "Jobs", "Zoho", ""].map((label) => <th key={label} className="px-4 py-3">{label}</th>)}
        </tr></thead>
        <tbody>{rows.map((row) => <tr key={row.id} className="border-b border-slate-100 last:border-b-0 hover:bg-slate-50">
          <td className="px-4 py-3"><div className="flex flex-wrap items-center gap-2"><Link href={`/customers/${row.id}`} className="font-medium text-teal-700 hover:underline">{row.name}</Link>{row.past_customer && <PastCustomerBadge/>}</div></td>
          <td className="px-4 py-3 text-slate-700">{row.mobile ?? "—"}</td>
          <td className="px-4 py-3 font-mono text-xs text-slate-600">{row.telegram_chat_id ?? "—"}</td>
          <td className="px-4 py-3">{row.lead_id ? <Link href={`/leads/${row.lead_id}`} className="text-teal-700 hover:underline">{row.lead_ref}</Link> : "—"}{row.funnel_stage ? <span className="ml-2 text-xs text-slate-500">{row.funnel_stage}</span> : null}</td>
          <td className="px-4 py-3">{Number(row.job_count)}</td>
          <td className="px-4 py-3 text-xs text-slate-600">{row.zoho_contact_id ?? "Not linked"}</td>
          <td className="px-4 py-3 text-right"><Link href={`/customers/${row.id}`} className="text-sm font-medium text-teal-700 hover:underline">Open</Link></td>
        </tr>)}</tbody>
      </table>
    </div>
  );
}

export function CustomerMobileCards({ rows }: { rows: readonly CustomerListRow[] }) {
  return (
    <div className="space-y-3 md:hidden">{rows.map((row) => <article key={row.id} className="rounded-lg border border-slate-200 bg-white p-4">
      <div className="flex flex-wrap items-center gap-2"><Link href={`/customers/${row.id}`} className="font-medium text-teal-700 hover:underline">{row.name}</Link>{row.past_customer && <PastCustomerBadge/>}</div>
      <dl className="mt-3 grid grid-cols-2 gap-3 text-sm">
        <div><dt className="text-xs text-slate-500">Mobile</dt><dd className="mt-1">{row.mobile ?? "—"}</dd></div>
        <div><dt className="text-xs text-slate-500">Telegram</dt><dd className="mt-1 font-mono text-xs">{row.telegram_chat_id ?? "—"}</dd></div>
        <div>
          <dt className="text-xs text-slate-500">Lead</dt>
          <dd className="mt-1">{row.lead_id ? <Link href={`/leads/${row.lead_id}`} className="text-teal-700">{row.lead_ref}</Link> : "—"}{row.funnel_stage ? <span className="ml-2 text-xs text-slate-500">{row.funnel_stage}</span> : null}</dd>
        </div>
        <div><dt className="text-xs text-slate-500">Jobs</dt><dd className="mt-1">{Number(row.job_count)}</dd></div>
        <div className="col-span-2"><dt className="text-xs text-slate-500">Zoho</dt><dd className="mt-1 break-all text-xs text-slate-600">{row.zoho_contact_id ?? "Not linked"}</dd></div>
      </dl>
    </article>)}</div>
  );
}

export default function CustomerList({ rows }: { rows: readonly CustomerListRow[] }) {
  return <>
    <CustomerDesktopTable rows={rows}/>
    <CustomerMobileCards rows={rows}/>
  </>;
}
