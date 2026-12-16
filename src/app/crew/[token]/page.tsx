import { notFound } from "next/navigation";
import { z } from "zod";

import { PortalGate } from "@/components/installations/portal-gate";
import { todayInSingapore } from "@/lib/leads/sg-date";
import { addCrewMonths, getCrewView } from "@/lib/scheduling/crew";

import { CrewCalendar } from "./crew-calendar";

export const dynamic = "force-dynamic";
export const metadata = {
  title: "Installer portal — Drapeworks",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
} as const;

export default async function CrewPage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ month?: string | string[] }>;
}) {
  const [{ token }, query] = await Promise.all([params, searchParams]);
  if (!z.uuid().safeParse(token).success) notFound();

  const currentMonth = todayInSingapore().slice(0, 7);
  const months = Array.from({ length: 13 }, (_, index) => addCrewMonths(currentMonth, index));
  const month = typeof query.month === "string" && months.includes(query.month) ? query.month : currentMonth;
  const view = await getCrewView(token, month);

  return (
    <main className="mx-auto w-full max-w-2xl px-4 py-6 sm:px-6 sm:py-8">
      {view ? <CrewCalendar key={`${token}:${month}`} token={token} view={view} months={months} /> : <PortalGate token={token} kind="crew" />}
    </main>
  );
}
