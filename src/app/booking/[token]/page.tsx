import { notFound } from "next/navigation";
import { z } from "zod";

import { PortalGate } from "@/components/installations/portal-gate";
import { getCustomerView } from "@/lib/scheduling/customer";

import { CustomerBooking } from "./customer-booking";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Installation booking — Drapeworks",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
} as const;

const tokenSchema = z.string().uuid();

type Params = { token: string };

export default async function CustomerBookingPage({
  params,
}: {
  params: Promise<Params>;
}) {
  const { token } = await params;
  if (!tokenSchema.safeParse(token).success) notFound();

  const view = await getCustomerView(token);

  return (
    <main className="mx-auto w-full max-w-2xl px-4 py-6 sm:px-6 sm:py-8">
      {view ? (
        <CustomerBooking key={token} token={token} view={view} />
      ) : (
        <PortalGate token={token} kind="customer" />
      )}
    </main>
  );
}
