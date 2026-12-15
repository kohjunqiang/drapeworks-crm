import { sql } from "kysely";

import CustomerList from "@/components/customers/customer-list";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { requireRole } from "@/lib/auth/require-role";
import { customerJobCountSql } from "@/lib/customers/list-query";
import { pastCustomerCustomerSql } from "@/lib/customers/past-customer";
import { db } from "@/lib/db/kysely";
import { liveLeadSql } from "@/lib/leads/live-lead";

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
      ${customerJobCountSql()} as job_count,
      z.zoho_contact_id,
      ${pastCustomerCustomerSql(sql.ref("c.id"))} as past_customer,
      count(*) over () as total_count
    from public.customers c
    left join lateral (
      select leads.id, leads.lead_ref, leads.funnel_stage
      from public.leads
      where leads.customer_id = c.id and ${liveLeadSql("leads")}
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
    </div> : <CustomerList rows={rows}/>}
  </main>;
}
