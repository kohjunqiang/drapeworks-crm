import { centsToDisplay } from "@/lib/money";

/**
 * Customer-facing reassurance that the double-draw surcharge is already included
 * in the price being shown — not an extra still to add.
 */
export function MeshSurchargeBadge({
  surchargePct,
  surchargeCents,
  className = "",
}: {
  surchargePct: number;
  surchargeCents: number;
  className?: string;
}) {
  return (
    <span className={`inline-block px-2 py-0.5 rounded text-xs font-medium bg-teal-50 text-teal-700 ${className}`.trim()}>
      Surcharge +{surchargePct.toFixed(1)}% · S${centsToDisplay(surchargeCents)} included
    </span>
  );
}
