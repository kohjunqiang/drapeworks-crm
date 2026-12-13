import Link from "next/link";
import { sql } from "kysely";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { requireRole } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import { DEPOSITED_ORDER_STATUSES } from "@/lib/customers/past-customer";
import { PastCustomerBadge } from "@/components/customers/past-customer-badge";

export const dynamic = "force-dynamic";
export const metadata = { title: "Customers — Drapeworks CRM" };

type Row = {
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
  total_count: string;
};

const PAGE_LIMIT = 200;

export default async function CustomersPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  await requireRole(["consultant", "admin"]);
  const params = await searchParams;
  const term = params.q?.trim() ?? "";
  const escaped = term.replace(/[%_]/g, "");
  const digits = term.replace(/\D/g, "");
  const useSearch = term.length >= 2;
  const useDigits = digits.length >= 4;
  const result = await sql<Row>`
    select
      c.id, c.name, c.mobile, c.telegram_chat_id,
      l.id as lead_id, l.lead_ref, l.funnel_stage::text as funnel_stage,
      (select count(*) from public.orders o where o.customer_id = c.id) as job_count,
      z.zoho_contact_id,
      exists(
        select 1 from public.orders po
        where po.customer_id = c.id
          and po.current_status::text = any(${[...DEPOSITED_ORDER_STATUSES]}::text[])
      ) as past_customer,
      count(*) over () as total_count
    from public.customers c
    left join lateral (
      select leads.id, leads.lead_ref, leads.funnel_stage
      from public.leads
      where leads.customer_id = c.id and not leads.is_archived
      order by case when leads.lead_status in ('Active', 'Unresponsive') then 0 else 1 end, leads.created_at desc
      limit 1
    ) l on true
    left join public.customer_zoho_links z on z.customer_id = c.id
    where c.merged_into_id is null
      and (
        not ${useSearch}
        or c.name ilike ${`%${escaped}%`}
        or (${useDigits} and (
          regexp_replace(coalesce(c.mobile, ''), '\\D', '', 'g') like ${`%${digits}%`}
          or c.mobile_key like ${`%${digits}%`}
          or c.telegram_chat_id like ${`%${digits}%`}
        ))
      )
    order by c.name
    limit ${PAGE_LIMIT}
  `.execute(db);
  const rows = result.rows;
  // The window count is the full match count before the limit, so the list
  // never silently stops at the limit.
  const total = rows.length ? Number(rows[0].total_count) : 0;

  return <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6 sm:py-8">
    <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div>
        <h1 className="text-2xl font-bold text-slate-900">Customers</h1>
        <p className="mt-1 text-sm text-slate-500">One customer per person, recognised by mobile or Telegram chat.</p>
      </div>
      <form action="/customers" className="flex w-full gap-2 sm:w-auto">
        <Input name="q" defaultValue={term} placeholder="Search name, mobile or Telegram" className="h-10 border-slate-200 sm:w-80"/>
        <Button type="submit" className="bg-teal-600 text-white hover:bg-teal-700">Search</Button>
      </form>
    </div>

    {rows.length > 0 ? <p className="mb-3 text-sm text-slate-500" aria-live="polite">
      {total > rows.length
        ? `Showing ${rows.length} of ${total} customers (sorted by name). Search to find the rest.`
        : `${total} customer${total === 1 ? "" : "s"}`}
    </p> : null}

    {rows.length === 0 ? <div className="rounded-lg border border-dashed border-slate-300 bg-white px-4 py-12 text-center">
      <p className="font-medium text-slate-700">No customers found</p>
      <p className="mt-1 text-sm text-slate-500">Try a different name, mobile or Telegram chat ID.</p>
    </div> : <>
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

      <div className="space-y-3 md:hidden">{rows.map((row) => <article key={row.id} className="rounded-lg border border-slate-200 bg-white p-4">
        <div className="flex flex-wrap items-center gap-2"><Link href={`/customers/${row.id}`} className="font-medium text-teal-700 hover:underline">{row.name}</Link>{row.past_customer && <PastCustomerBadge/>}</div>
        <dl className="mt-3 grid grid-cols-2 gap-3 text-sm">
          <div><dt className="text-xs text-slate-500">Mobile</dt><dd className="mt-1">{row.mobile ?? "—"}</dd></div>
          <div><dt className="text-xs text-slate-500">Telegram</dt><dd className="mt-1 font-mono text-xs">{row.telegram_chat_id ?? "—"}</dd></div>
          <div><dt className="text-xs text-slate-500">Lead</dt><dd className="mt-1">{row.lead_id ? <Link href={`/leads/${row.lead_id}`} className="text-teal-700">{row.lead_ref}</Link> : "—"}</dd></div>
          <div><dt className="text-xs text-slate-500">Jobs</dt><dd className="mt-1">{Number(row.job_count)}</dd></div>
        </dl>
      </article>)}</div>
    </>}
  </main>;
}
