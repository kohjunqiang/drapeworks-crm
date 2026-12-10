"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useForm, useWatch } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { toast } from "sonner";

import { DialogActionBar } from "@/components/forms/form-action-bar";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { updateMeshCategoryDrawRules } from "@/lib/actions/mesh-catalogue";
import type { MeshCategoryRow } from "@/lib/db/mesh-catalogue";
import {
  bpsToPercentagePoints,
  cmToMetres,
  meshCategoryDrawRulesSchema,
  type MeshCategoryDrawRulesInput,
} from "@/lib/validation/mesh-catalogue";

import { CatalogueSection } from "./catalogue-shell";

const CHECKBOX =
  "h-4 w-4 rounded border-slate-300 text-teal-600 focus:ring-teal-500";

function parseOptionalMetres(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function formatMetres(value: number): string {
  return String(Number(value.toFixed(2)));
}

/** The width ceiling implied by the leaf cap and any whole-panel cap. */
function combinedLimit(panelMax: number | null, leafFactorMax: number | null): string {
  if (panelMax == null && leafFactorMax == null) return "no limit";
  if (panelMax == null) return `${formatMetres(leafFactorMax!)} m`;
  if (leafFactorMax == null) return `${formatMetres(panelMax)} m`;
  return `${formatMetres(Math.min(panelMax, leafFactorMax))} m`;
}

function derivedRuleLine(single: string | undefined, double: string | undefined): string {
  const singleMax = parseOptionalMetres(single);
  const doubleMax = parseOptionalMetres(double);
  const leaf = singleMax == null ? "no limit" : `${formatMetres(singleMax)} m`;
  const even = combinedLimit(
    doubleMax,
    singleMax == null ? null : singleMax * 2,
  );
  const uneven = combinedLimit(
    doubleMax,
    singleMax == null ? null : singleMax * 1.5,
  );
  return `Each leaf ≤ ${leaf} · even split up to ${even} · 2/3 + 1/3 split up to ${uneven}`;
}

function surchargeSummary(category: MeshCategoryRow): string {
  if (!category.double_draw_dynamic_enabled) return "Off";
  const minimum = bpsToPercentagePoints(category.double_draw_min_surcharge_bps);
  const step = bpsToPercentagePoints(category.double_draw_margin_step_bps);
  return `On · min ${minimum}% · +${step} pt${step === "1" ? "" : "s"}`;
}

function valuesFor(category: MeshCategoryRow): MeshCategoryDrawRulesInput {
  return {
    id: category.id,
    double_draw_dynamic_enabled: category.double_draw_dynamic_enabled,
    double_draw_min_surcharge_pct: bpsToPercentagePoints(
      category.double_draw_min_surcharge_bps,
    ),
    double_draw_margin_step_pts: bpsToPercentagePoints(
      category.double_draw_margin_step_bps,
    ),
    single_draw_max_m: cmToMetres(category.single_draw_max_cm),
    double_draw_max_m: cmToMetres(category.double_draw_max_cm),
    over_limit_action: category.over_limit_action === "warn" ? "warn" : "block",
    allows_sliding_door: category.allows_sliding_door,
    allows_l_shape: category.allows_l_shape,
  };
}

function DrawRulesDialog({
  category,
  open,
  onOpenChange,
}: {
  category: MeshCategoryRow;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const form = useForm<MeshCategoryDrawRulesInput>({
    resolver: zodResolver(meshCategoryDrawRulesSchema),
    defaultValues: valuesFor(category),
  });

  const singleMax = useWatch({
    control: form.control,
    name: "single_draw_max_m",
  });
  const doubleMax = useWatch({
    control: form.control,
    name: "double_draw_max_m",
  });
  const singleNumber = parseOptionalMetres(singleMax);
  const doubleNumber = parseOptionalMetres(doubleMax);
  const doubleBelowSingle =
    singleNumber != null && doubleNumber != null && doubleNumber < singleNumber;

  const onSubmit = form.handleSubmit((values) => {
    startTransition(async () => {
      try {
        await updateMeshCategoryDrawRules(values);
        toast.success(`${category.name} draw rules updated`);
        onOpenChange(false);
        router.refresh();
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Save failed");
      }
    });
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg md:scroll-pb-24">
        <DialogHeader>
          <DialogTitle>Draw rules — {category.name}</DialogTitle>
        </DialogHeader>
        <Form {...form}>
          <form onSubmit={onSubmit} className="space-y-4">
            <div className="space-y-3 rounded border border-slate-200 p-3">
              <FormField
                name="double_draw_dynamic_enabled"
                control={form.control}
                render={({ field }) => (
                  <FormItem>
                    <label className="flex min-h-11 items-center gap-2 text-sm font-medium text-slate-700">
                      <input
                        type="checkbox"
                        className={CHECKBOX}
                        checked={field.value}
                        onChange={(event) => field.onChange(event.target.checked)}
                      />
                      Double-draw surcharge
                    </label>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <FormField
                  name="double_draw_min_surcharge_pct"
                  control={form.control}
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Minimum %</FormLabel>
                      <FormControl>
                        <Input inputMode="decimal" placeholder="10" {...field} />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  name="double_draw_margin_step_pts"
                  control={form.control}
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel>Margin step (pts)</FormLabel>
                      <FormControl>
                        <Input inputMode="decimal" placeholder="1" {...field} />
                      </FormControl>
                      <p className="text-xs text-slate-500">
                        Extra margin a double draw must earn over a single. 1 pt is standard; each extra point raises small-window prices.
                      </p>
                      <FormMessage />
                    </FormItem>
                  )}
                />
              </div>
              <p className="text-xs text-slate-500">
                Per-window customer charge for a double draw. It is at least the
                minimum and rises when the supplier&rsquo;s doubled minimum area would
                otherwise cost the extra margin. Vendor cost is not affected.
              </p>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <FormField
                name="single_draw_max_m"
                control={form.control}
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Single-draw max width (m)</FormLabel>
                    <FormControl>
                      <Input
                        inputMode="decimal"
                        placeholder="No limit"
                        {...field}
                        value={field.value ?? ""}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                name="double_draw_max_m"
                control={form.control}
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Double-draw max width (m)</FormLabel>
                    <FormControl>
                      <Input
                        inputMode="decimal"
                        placeholder="No limit"
                        {...field}
                        value={field.value ?? ""}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
            {doubleBelowSingle && (
              <p className="text-xs text-red-600">
                Double-draw max must be at least the single-draw max.
              </p>
            )}
            <p className="rounded bg-slate-50 px-3 py-2 text-xs text-slate-600">
              {derivedRuleLine(singleMax, doubleMax)}
            </p>

            <FormField
              name="over_limit_action"
              control={form.control}
              render={({ field }) => (
                <FormItem>
                  <FormLabel>Over the limit</FormLabel>
                  <div className="space-y-2 pt-1">
                    <label className="flex items-center gap-2 text-sm text-slate-700">
                      <input
                        type="radio"
                        className={CHECKBOX}
                        checked={field.value === "block"}
                        onChange={() => field.onChange("block")}
                      />
                      Block — can&rsquo;t be submitted
                    </label>
                    <label className="flex items-center gap-2 text-sm text-slate-700">
                      <input
                        type="radio"
                        className={CHECKBOX}
                        checked={field.value === "warn"}
                        onChange={() => field.onChange("warn")}
                      />
                      Allow and flag
                    </label>
                  </div>
                  <FormMessage />
                </FormItem>
              )}
            />

            <div className="grid gap-2 sm:grid-cols-2">
              <FormField
                name="allows_sliding_door"
                control={form.control}
                render={({ field }) => (
                  <FormItem>
                    <label className="flex min-h-11 items-center gap-2 text-sm text-slate-700">
                      <input
                        type="checkbox"
                        className={CHECKBOX}
                        checked={field.value}
                        onChange={(event) => field.onChange(event.target.checked)}
                      />
                      Sliding door
                    </label>
                    <FormMessage />
                  </FormItem>
                )}
              />
              <FormField
                name="allows_l_shape"
                control={form.control}
                render={({ field }) => (
                  <FormItem>
                    <label className="flex min-h-11 items-center gap-2 text-sm text-slate-700">
                      <input
                        type="checkbox"
                        className={CHECKBOX}
                        checked={field.value}
                        onChange={(event) => field.onChange(event.target.checked)}
                      />
                      L shape
                    </label>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>

            <input type="hidden" {...form.register("id")} />
            <DialogActionBar className="flex items-center justify-end gap-2 pt-2">
              <Button
                type="button"
                variant="ghost"
                onClick={() => onOpenChange(false)}
                disabled={pending}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={pending || doubleBelowSingle}
                className="bg-teal-600 hover:bg-teal-700 text-white"
              >
                {pending ? "Saving…" : "Save"}
              </Button>
            </DialogActionBar>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}

export function MeshDrawRulesTable({
  categories,
}: {
  categories: MeshCategoryRow[];
}) {
  const [editing, setEditing] = useState<MeshCategoryRow | null>(null);

  return (
    <>
      <CatalogueSection
        title="Draw rules"
        description="What each category allows and the dynamic per-window surcharge for double draw. Each leaf of a double draw is capped at the single-draw max."
        isEmpty={categories.length === 0}
        emptyMessage="No categories yet. Add a category above before setting draw rules."
      >
        <table className="w-full min-w-[48rem] text-sm">
          <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
            <tr>
              <th className="px-4 py-3 text-left font-medium">Category</th>
              <th className="px-4 py-3 text-left font-medium">Double-draw surcharge</th>
              <th className="px-4 py-3 text-right font-medium">Single max (m)</th>
              <th className="px-4 py-3 text-right font-medium">Double max (m)</th>
              <th className="px-4 py-3 text-left font-medium">Over the limit</th>
              <th className="px-4 py-3 text-left font-medium">Sliding door</th>
              <th className="px-4 py-3 text-left font-medium">L shape</th>
              <th className="px-4 py-3 text-right font-medium">Edit</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {categories.map((category) => {
              const inactive = !category.is_active;
              const hasLimits =
                category.single_draw_max_cm != null ||
                category.double_draw_max_cm != null;
              return (
                <tr
                  key={category.id}
                  className={inactive ? "bg-slate-50/60 text-slate-400" : "hover:bg-slate-50"}
                >
                  <td className={`px-4 py-3 font-medium ${inactive ? "text-slate-400" : "text-slate-900"}`}>
                    {category.name}
                  </td>
                  <td className="px-4 py-3 tabular-nums">
                    {surchargeSummary(category)}
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums">
                    {cmToMetres(category.single_draw_max_cm) || "—"}
                  </td>
                  <td className="px-4 py-3 text-right tabular-nums">
                    {cmToMetres(category.double_draw_max_cm) || "—"}
                  </td>
                  <td className="px-4 py-3">
                    {!hasLimits ? (
                      <span className="text-slate-400">—</span>
                    ) : category.over_limit_action === "warn" ? (
                      <span className="inline-block rounded bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-800">
                        Allow and flag
                      </span>
                    ) : (
                      <span className="inline-block rounded bg-red-50 px-2 py-0.5 text-xs font-medium text-red-700">
                        Block
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-3">{category.allows_sliding_door ? "Yes" : "No"}</td>
                  <td className="px-4 py-3">{category.allows_l_shape ? "Yes" : "No"}</td>
                  <td className="px-4 py-3 text-right">
                    <button
                      type="button"
                      onClick={() => setEditing(category)}
                      className="text-xs text-slate-600 hover:text-teal-700"
                    >
                      Edit
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </CatalogueSection>

      {editing && (
        <DrawRulesDialog
          key={editing.id}
          category={editing}
          open
          onOpenChange={(open) => {
            if (!open) setEditing(null);
          }}
        />
      )}
    </>
  );
}
