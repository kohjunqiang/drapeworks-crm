import { requireRole } from "@/lib/auth/require-role";
import { loadQuickQuoteOptions } from "@/lib/db/quick-quote";
import { loadActiveCombos } from "@/lib/db/combos";
import { loadCurtainPackages } from "@/lib/db/product-pricing-settings";
import { loadCalcConfig, loadMeshCalcConfig } from "@/lib/pricing/order-quote";
import { PricingCalculator } from "@/components/pricing-calculator";
import { PricingUnavailable } from "@/components/pricing-calculator/unavailable";

export const dynamic = "force-dynamic";
export const metadata = { title: "Pricing Calculator — Drapeworks CRM" };
export default async function PricingCalculatorPage() {
  const session = await requireRole(["consultant", "admin"]);
  const [options, config, packages, combos, mesh] = await Promise.all([
    loadQuickQuoteOptions(), loadCalcConfig(), loadCurtainPackages(), loadActiveCombos(), loadMeshCalcConfig(),
  ]);
  if (!config || (options.length === 0 && !mesh?.categories.some((category) => category.selectable && mesh.book.rates[category.id]?.saleSgdCentsPerSqm != null))) return <PricingUnavailable />;
  return <PricingCalculator key={session.profile.id} profileId={session.profile.id} data={{ options, config, mesh, packages: packages.filter((p) => p.isActive), combos }} />;
}
