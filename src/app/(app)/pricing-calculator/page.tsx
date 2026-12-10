import { requireRole } from "@/lib/auth/require-role";
import { loadEstimate } from "@/lib/db/appointment-estimates";
import { loadQuickQuoteData } from "@/lib/db/quick-quote";
import { PricingCalculator } from "@/components/pricing-calculator";
import { PricingUnavailable } from "@/components/pricing-calculator/unavailable";

export const dynamic = "force-dynamic";
export const metadata = { title: "Pricing Calculator — Drapeworks CRM" };

export default async function PricingCalculatorPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const session = await requireRole(["consultant", "admin"]);
  const params = await searchParams;
  const estimateParam = params.estimate;
  const [data, estimate] = await Promise.all([
    loadQuickQuoteData(),
    loadEstimate(estimateParam),
  ]);
  if (!data) return <PricingUnavailable />;
  const appointmentId = estimate?.appointmentId ?? "scratch";
  const revision = estimate?.revision ?? 0;
  return <PricingCalculator
    key={`${session.profile.id}:${appointmentId}:${revision}`}
    profileId={session.profile.id}
    data={data}
    estimate={estimate}
    notice={estimateParam && !estimate ? "That estimate couldn't be opened." : null}
  />;
}
