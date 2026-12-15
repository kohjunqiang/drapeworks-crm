"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useForm, type Control } from "react-hook-form";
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
import { updateMeshCategoryPoConfig } from "@/lib/actions/mesh-catalogue";
import type { MeshCategoryRow } from "@/lib/db/mesh-catalogue";
import {
  meshCategoryPoConfigEligible,
  meshCategoryPoConfigSchemaForFlags,
  type MeshCategoryPoCapabilityFlags,
  type MeshCategoryPoConfigInput,
} from "@/lib/validation/mesh-catalogue";

import { CatalogueSection } from "./catalogue-shell";

const CHOSEN_ON_FORM = "Chosen on the form";

type SourceFieldName = "po_blinds_cn" | "po_track_cn" | "po_door_cn";
type FixedFieldName = "po_product_label" | "po_model_code" | "po_mesh_type_cn";

function flagsFor(category: MeshCategoryRow): MeshCategoryPoCapabilityFlags {
  return {
    allowsTrackChoice: category.allows_track_choice,
    allowsDoorChoice: category.allows_door_choice,
    poRequiresBlindChoice: category.po_requires_blind_choice,
  };
}

function hasText(value: string | null): boolean {
  return value != null && value.trim().length > 0;
}

function poConfigReady(category: MeshCategoryRow): boolean {
  return (
    hasText(category.po_product_label) &&
    hasText(category.po_model_code) &&
    hasText(category.po_mesh_type_cn) &&
    (category.po_requires_blind_choice || hasText(category.po_blinds_cn)) &&
    (category.allows_track_choice || hasText(category.po_track_cn)) &&
    (category.allows_door_choice || hasText(category.po_door_cn))
  );
}

function sourceDisplay(value: string | null, chosen: boolean): string {
  if (chosen) return CHOSEN_ON_FORM;
  return hasText(value) ? value! : "—";
}

function valuesFor(category: MeshCategoryRow): MeshCategoryPoConfigInput {
  return {
    id: category.id,
    po_product_label: category.po_product_label ?? "",
    po_model_code: category.po_model_code ?? "",
    po_mesh_type_cn: category.po_mesh_type_cn ?? "",
    po_blinds_cn: category.po_requires_blind_choice
      ? ""
      : category.po_blinds_cn ?? "",
    po_track_cn: category.allows_track_choice ? "" : category.po_track_cn ?? "",
    po_door_cn: category.allows_door_choice ? "" : category.po_door_cn ?? "",
  };
}

function capabilityRows(category: MeshCategoryRow): [string, string][] {
  return [
    ["Drill holes", category.drill_holes ? "Yes" : "No"],
    ["Support frame", category.allows_support_frame ? "Yes" : "No"],
    ["Track", category.allows_track_choice ? CHOSEN_ON_FORM : "Fixed text"],
    ["Door base", category.allows_door_choice ? CHOSEN_ON_FORM : "Fixed text"],
    ["Invert", category.allows_invert ? "Yes" : "No"],
    [
      "Blinds",
      category.po_requires_blind_choice ? CHOSEN_ON_FORM : "Fixed text",
    ],
  ];
}

function FixedWordingField({
  control,
  name,
  label,
  placeholder,
}: {
  control: Control<MeshCategoryPoConfigInput>;
  name: FixedFieldName;
  label: string;
  placeholder?: string;
}) {
  return (
    <FormField
      name={name}
      control={control}
      render={({ field }) => (
        <FormItem>
          <FormLabel>{label}</FormLabel>
          <FormControl>
            <Input placeholder={placeholder} {...field} />
          </FormControl>
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

function SourceWordingField({
  control,
  name,
  label,
  chosen,
  chosenHint,
  fixedHint,
  placeholder,
}: {
  control: Control<MeshCategoryPoConfigInput>;
  name: SourceFieldName;
  label: string;
  chosen: boolean;
  chosenHint: string;
  fixedHint: string;
  placeholder?: string;
}) {
  return (
    <FormField
      name={name}
      control={control}
      render={({ field }) => (
        <FormItem>
          <FormLabel>{label}</FormLabel>
          {chosen ? (
            <>
              <FormControl>
                <Input value={CHOSEN_ON_FORM} readOnly aria-readonly="true" />
              </FormControl>
              <p className="text-xs text-slate-500">{chosenHint}</p>
            </>
          ) : (
            <>
              <FormControl>
                <Input
                  placeholder={placeholder}
                  {...field}
                  value={field.value ?? ""}
                />
              </FormControl>
              <p className="text-xs text-slate-500">{fixedHint}</p>
            </>
          )}
          <FormMessage />
        </FormItem>
      )}
    />
  );
}

function ReadOnlyCapabilities({ category }: { category: MeshCategoryRow }) {
  return (
    <div className="rounded border border-slate-200 bg-slate-50 p-3">
      <h3 className="text-xs font-medium text-slate-700">
        Capabilities <span className="font-normal text-slate-500">(read-only)</span>
      </h3>
      <dl className="mt-2 grid grid-cols-1 gap-x-4 gap-y-1.5 text-xs sm:grid-cols-2">
        {capabilityRows(category).map(([label, value]) => (
          <div key={label} className="flex items-center justify-between gap-3">
            <dt className="text-slate-500">{label}</dt>
            <dd className="font-medium text-slate-700">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function PoConfigDialog({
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
  const flags = flagsFor(category);
  const form = useForm<MeshCategoryPoConfigInput>({
    resolver: zodResolver(meshCategoryPoConfigSchemaForFlags(flags)),
    defaultValues: valuesFor(category),
  });

  const onSubmit = form.handleSubmit((values) => {
    startTransition(async () => {
      try {
        await updateMeshCategoryPoConfig(values);
        toast.success(`${category.name} purchase order wording saved`);
        onOpenChange(false);
        router.refresh();
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Save failed");
      }
    });
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl md:scroll-pb-24">
        <DialogHeader>
          <DialogTitle>Purchase order wording — {category.name}</DialogTitle>
        </DialogHeader>
        <Form {...form}>
          <form onSubmit={onSubmit} className="space-y-4">
            <p className="text-xs text-slate-500">
              Wording is printed verbatim, including spaces. <span className="font-mono">N/A</span> is a valid fixed value.
            </p>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <FixedWordingField
                control={form.control}
                name="po_product_label"
                label="Product"
                placeholder="AirGuard"
              />
              <FixedWordingField
                control={form.control}
                name="po_model_code"
                label="Model ID"
                placeholder="YX25"
              />
              <FixedWordingField
                control={form.control}
                name="po_mesh_type_cn"
                label="Mesh type"
                placeholder="PET 宠物"
              />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <SourceWordingField
                control={form.control}
                name="po_blinds_cn"
                label="Blinds"
                chosen={category.po_requires_blind_choice}
                chosenHint="Each panel supplies its own blind code for this column."
                fixedHint="Fixed text printed in the Blinds column."
                placeholder="N/A"
              />
              <SourceWordingField
                control={form.control}
                name="po_track_cn"
                label="Track type"
                chosen={category.allows_track_choice}
                chosenHint="Each panel supplies its narrow/wide choice for this column."
                fixedHint="Fixed text printed in the Track Type column."
                placeholder="上下轨"
              />
              <SourceWordingField
                control={form.control}
                name="po_door_cn"
                label="Door base"
                chosen={category.allows_door_choice}
                chosenHint="Each panel supplies its single/double choice for this column."
                fixedHint="Fixed text printed in the Door column. N/A is a value, not a blank."
                placeholder="N/A"
              />
            </div>
            <ReadOnlyCapabilities category={category} />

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
                disabled={pending}
                className="bg-teal-600 hover:bg-teal-700 text-white"
              >
                {pending ? "Saving…" : "Save wording"}
              </Button>
            </DialogActionBar>
          </form>
        </Form>
      </DialogContent>
    </Dialog>
  );
}

function ReadyBadge({ ready }: { ready: boolean }) {
  return (
    <span
      className={`inline-block rounded px-2 py-0.5 text-xs font-medium ${
        ready ? "bg-teal-50 text-teal-700" : "bg-red-50 text-red-700"
      }`}
    >
      {ready ? "Ready" : "Not set"}
    </span>
  );
}

export function MeshPoConfigTable({
  categories,
}: {
  categories: MeshCategoryRow[];
}) {
  const [editing, setEditing] = useState<MeshCategoryRow | null>(null);
  const configurableCategories = categories.filter(meshCategoryPoConfigEligible);

  return (
    <>
      <CatalogueSection
        title="Purchase order wording"
        description="Supplier-facing product wording for the mesh PO. Product capabilities are read-only; fixed wording is editable and prints verbatim."
        isEmpty={configurableCategories.length === 0}
        emptyMessage="No configurable categories yet. Add a category above before setting purchase order wording."
      >
        <table className="w-full min-w-[64rem] text-sm">
          <thead className="border-b border-slate-200 bg-slate-50 text-slate-600">
            <tr>
              <th className="px-4 py-3 text-left font-medium">Category</th>
              <th className="px-4 py-3 text-left font-medium">Product / ID / mesh</th>
              <th className="px-4 py-3 text-left font-medium">Blinds / track / door</th>
              <th className="px-4 py-3 text-left font-medium">Capabilities</th>
              <th className="px-4 py-3 text-left font-medium">Status</th>
              <th className="px-4 py-3 text-right font-medium">Edit</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {configurableCategories.map((category) => {
              const inactive = !category.is_active;
              const ready = poConfigReady(category);
              return (
                <tr
                  key={category.id}
                  className={inactive ? "bg-slate-50/60 text-slate-400" : "hover:bg-slate-50"}
                >
                  <td className={`px-4 py-3 align-top font-medium ${inactive ? "text-slate-400" : "text-slate-900"}`}>
                    {category.name}
                  </td>
                  <td className="px-4 py-3 align-top">
                    <div className="whitespace-pre-wrap font-medium text-slate-800">
                      {hasText(category.po_product_label) ? category.po_product_label : "—"}
                    </div>
                    <div className="mt-0.5 whitespace-pre-wrap text-xs text-slate-500">
                      {(hasText(category.po_model_code) ? category.po_model_code : "—")} ·{" "}
                      {(hasText(category.po_mesh_type_cn) ? category.po_mesh_type_cn : "—")}
                    </div>
                  </td>
                  <td className="px-4 py-3 align-top text-xs text-slate-600">
                    <div className="space-y-1">
                      <div>
                        <span className="text-slate-400">Blinds:</span>{" "}
                        <span className="whitespace-pre-wrap">
                          {sourceDisplay(category.po_blinds_cn, category.po_requires_blind_choice)}
                        </span>
                      </div>
                      <div>
                        <span className="text-slate-400">Track:</span>{" "}
                        <span className="whitespace-pre-wrap">
                          {sourceDisplay(category.po_track_cn, category.allows_track_choice)}
                        </span>
                      </div>
                      <div>
                        <span className="text-slate-400">Door:</span>{" "}
                        <span className="whitespace-pre-wrap">
                          {sourceDisplay(category.po_door_cn, category.allows_door_choice)}
                        </span>
                      </div>
                    </div>
                  </td>
                  <td className="px-4 py-3 align-top text-xs text-slate-500">
                    <div className="space-y-1">
                      <div>
                        Drill {category.drill_holes ? "yes" : "no"} · frame{" "}
                        {category.allows_support_frame ? "yes" : "no"} · invert{" "}
                        {category.allows_invert ? "yes" : "no"}
                      </div>
                      <div>
                        Track {category.allows_track_choice ? "form" : "fixed"} · door{" "}
                        {category.allows_door_choice ? "form" : "fixed"} · blinds{" "}
                        {category.po_requires_blind_choice ? "form" : "fixed"}
                      </div>
                    </div>
                  </td>
                  <td className="px-4 py-3 align-top">
                    <ReadyBadge ready={ready} />
                  </td>
                  <td className="px-4 py-3 align-top text-right">
                    <button
                      type="button"
                      aria-label={`Edit purchase order wording for ${category.name}`}
                      onClick={() => setEditing(category)}
                      className="inline-flex min-h-11 items-center px-2 text-xs text-slate-600 hover:text-teal-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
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
        <PoConfigDialog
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
