"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { saveManufactureAllowance } from "@/lib/actions/manufacture";
import { applyAllowance } from "@/lib/manufacture/allowance";
import {
  allowanceSchema,
  isPlainDecimalCmText,
  isSignedIntegerCmText,
} from "@/lib/validation/manufacture";

export type AllowanceRow = {
  productLine: "curtain" | "blind" | "mesh";
  widthDeltaCm: number | null;
  heightDeltaCm: number | null;
  mfgInsetDeductionCm: number | null;
};

type Draft = { width: string; height: string; inset: string };

const LABELS: Record<AllowanceRow["productLine"], string> = {
  curtain: "Curtains",
  blind: "Blinds",
  mesh: "Mesh",
};

const CELL_INPUT =
  "w-20 px-2 py-1 border border-slate-200 rounded text-sm text-right " +
  "focus:outline-none focus:border-teal-500 bg-white tabular-nums";

// The opening the preview is worked out against. A concrete example is the
// clearest possible statement of which way the sign points.
const EXAMPLE = { widthCm: 150, heightCm: 220 };

// A true minus sign when READING. A hyphen at 12px is easy to lose, and losing
// it here means a vendor is told to build the piece bigger than the opening.
// The inputs stay plain ASCII so typing is never ambiguous.
const MINUS = "−";
const signed = (n: number) => `${n < 0 ? MINUS : ""}${Math.abs(n)}`;
const dimension = (n: number) => String(Number(n.toFixed(2)));

const toDraft = (r: AllowanceRow): Draft => ({
  width: r.widthDeltaCm == null ? "" : String(r.widthDeltaCm),
  height: r.heightDeltaCm == null ? "" : String(r.heightDeltaCm),
  inset: r.mfgInsetDeductionCm == null ? "" : String(r.mfgInsetDeductionCm),
});

export function AllowancesTable({ rows }: { rows: AllowanceRow[] }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [savingLine, setSavingLine] = useState<string | null>(null);

  const stored = useMemo(
    () => Object.fromEntries(rows.map((r) => [r.productLine, toDraft(r)])),
    [rows],
  );

  // `saved` tracks what is on the server so each row's Save button can tell
  // whether anything actually changed. It is separate from the prop because a
  // save updates it immediately, before the refreshed page arrives.
  const [saved, setSaved] = useState<Record<string, Draft>>(stored);
  const [draft, setDraft] = useState<Record<string, Draft>>(stored);

  function set(line: string, field: keyof Draft, value: string) {
    setDraft((d) => ({ ...d, [line]: { ...d[line], [field]: value } }));
  }

  function save(line: AllowanceRow["productLine"]) {
    const next = draft[line];

    // Validated client-side against the same schema the action uses, so a
    // decimal or an out-of-range value gets a readable message instead of the
    // opaque one a thrown ZodError produces across the server-action boundary.
    if (next.width.trim() === "" || next.height.trim() === "") {
      toast.error("Enter both a width and a height allowance.");
      return;
    }
    if (line === "mesh" && next.inset.trim() === "") {
      toast.error("Enter the mesh inset deduction.");
      return;
    }
    if (
      !isSignedIntegerCmText(next.width) ||
      !isSignedIntegerCmText(next.height)
    ) {
      toast.error("Width and height allowances must be whole centimetres.");
      return;
    }
    if (line === "mesh" && !isPlainDecimalCmText(next.inset)) {
      toast.error(
        "Enter the inset deduction as a decimal number of centimetres, without exponent notation.",
      );
      return;
    }

    const input: {
      productLine: AllowanceRow["productLine"];
      widthDeltaCm: number;
      heightDeltaCm: number;
      mfgInsetDeductionCm?: number;
    } = {
      productLine: line,
      widthDeltaCm: Number(next.width),
      heightDeltaCm: Number(next.height),
    };
    if (line === "mesh") {
      input.mfgInsetDeductionCm = Number(next.inset);
    }

    const parsed = allowanceSchema.safeParse(input);
    if (!parsed.success) {
      toast.error(parsed.error.issues[0]?.message ?? "Invalid allowance.");
      return;
    }

    setSavingLine(line);
    startTransition(async () => {
      try {
        await saveManufactureAllowance(parsed.data);
        setSaved((s) => ({ ...s, [line]: next }));
        toast.success(`${LABELS[line]} allowance saved`);
        router.refresh();
      } catch (e) {
        toast.error(e instanceof Error ? e.message : "Save failed");
      } finally {
        setSavingLine(null);
      }
    });
  }

  return (
    <section className="mb-8">
      <div className="mb-3">
        <h2 className="text-base font-semibold text-slate-900">
          Manufacturing allowances
        </h2>
        <p className="text-sm text-slate-600 mt-1 max-w-3xl">
          The manufacturing size is the{" "}
          <span className="font-medium text-slate-900">
            measured opening plus this number
          </span>
          , so a{" "}
          <span className="font-medium text-slate-900">
            negative allowance makes the piece smaller
          </span>{" "}
          than the opening — which is the normal case, a hem down the height and
          clearance across the width. A positive number would make it larger.
          Width and height allowances are signed whole centimetres.
        </p>
        <p className="text-sm text-slate-600 mt-2 max-w-3xl">
          The mesh inset deduction is different: it is a positive length, up to
          two decimal places, and applies only to new mesh orders using the
          generated purchase order flow. It is subtracted in addition to the
          base allowance once from the width for a horizontal inset and once
          from the height for a vertical inset — never twice per dimension.
          Check the worked example on each row before saving.
        </p>
      </div>

      <div className="bg-white rounded-lg border border-slate-200 overflow-x-auto">
        <table className="w-full text-sm min-w-[54rem]">
          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
            <tr>
              <th className="text-left px-4 py-3 font-medium">Product line</th>
              <th className="text-right px-4 py-3 font-medium">Width allowance</th>
              <th className="text-right px-4 py-3 font-medium">Height allowance</th>
              <th className="text-right px-4 py-3 font-medium">
                Mesh inset deduction
              </th>
              <th className="text-left px-4 py-3 font-medium">
                A {EXAMPLE.widthCm} × {EXAMPLE.heightCm} cm opening is made at
              </th>
              <th className="px-4 py-3" />
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {rows.map((row) => {
              const line = row.productLine;
              const label = LABELS[line];
              const d = draft[line];
              const s = saved[line];
              const dirty =
                d.width !== s.width ||
                d.height !== s.height ||
                (line === "mesh" && d.inset !== s.inset);
              const busy = pending && savingLine === line;
              const notSet = s.width === "" && s.height === "";
              const insetNotSet = line === "mesh" && s.inset === "";

              const w = Number(d.width);
              const h = Number(d.height);
              const inset = Number(d.inset);
              const preview =
                d.width.trim() === "" ||
                d.height.trim() === "" ||
                !Number.isFinite(w) ||
                !Number.isFinite(h)
                  ? null
                  : applyAllowance(EXAMPLE, {
                      widthDeltaCm: w,
                      heightDeltaCm: h,
                    });
              const insetWidthExample =
                line === "mesh" &&
                preview &&
                d.inset.trim() !== "" &&
                Number.isFinite(inset) &&
                inset > 0
                  ? preview.mfgWidthCm - inset
                  : null;

              return (
                <tr key={line}>
                  <td className="px-4 py-3 align-middle">
                    <div className="font-medium text-slate-900">{label}</div>
                    {notSet ? (
                      <span className="inline-block mt-1 px-2 py-0.5 rounded text-xs font-medium bg-amber-50 text-amber-700">
                        Not set
                      </span>
                    ) : (
                      <div className="mt-1 text-xs text-slate-500 tabular-nums">
                        Saved: {signed(Number(s.width))} cm wide,{" "}
                        {signed(Number(s.height))} cm high
                      </div>
                    )}
                    {line === "mesh" && (
                      <div className="mt-1 text-xs text-slate-500 tabular-nums">
                        {insetNotSet ? (
                          <span className="inline-block px-2 py-0.5 rounded font-medium bg-amber-50 text-amber-700">
                            Inset deduction not set
                          </span>
                        ) : (
                          <>
                            New mesh orders: subtract {s.inset} cm once from
                            width for a horizontal inset and once from height
                            for a vertical inset
                          </>
                        )}
                      </div>
                    )}
                  </td>
                  <td className="px-4 py-3 text-right align-middle">
                    <label className="inline-flex items-center gap-1">
                      <input
                        aria-label={`${label} width allowance in cm`}
                        inputMode="text"
                        placeholder="—"
                        className={CELL_INPUT}
                        value={d.width}
                        onChange={(e) => set(line, "width", e.target.value)}
                      />
                      <span className="text-xs text-slate-400">cm</span>
                    </label>
                  </td>
                  <td className="px-4 py-3 text-right align-middle">
                    <label className="inline-flex items-center gap-1">
                      <input
                        aria-label={`${label} height allowance in cm`}
                        inputMode="text"
                        placeholder="—"
                        className={CELL_INPUT}
                        value={d.height}
                        onChange={(e) => set(line, "height", e.target.value)}
                      />
                      <span className="text-xs text-slate-400">cm</span>
                    </label>
                  </td>
                  <td className="px-4 py-3 text-right align-middle">
                    {line === "mesh" ? (
                      <label className="inline-flex items-center gap-1">
                        <input
                          aria-label="Mesh inset deduction in cm"
                          inputMode="decimal"
                          placeholder="1.5"
                          className={CELL_INPUT}
                          value={d.inset}
                          onChange={(e) => set(line, "inset", e.target.value)}
                        />
                        <span className="text-xs text-slate-400">cm</span>
                      </label>
                    ) : (
                      <span className="text-xs text-slate-400">Mesh only</span>
                    )}
                  </td>
                  <td className="px-4 py-3 align-middle text-xs">
                    {preview ? (
                      <div className="space-y-1">
                        <span className="text-slate-700 tabular-nums">
                          {signed(preview.mfgWidthCm)} ×{" "}
                          {signed(preview.mfgHeightCm)} cm
                          <span className="text-slate-400">
                            {" "}
                            (
                            {preview.mfgWidthCm < EXAMPLE.widthCm ||
                            preview.mfgHeightCm < EXAMPLE.heightCm
                              ? "smaller than the opening"
                              : preview.mfgWidthCm === EXAMPLE.widthCm &&
                                  preview.mfgHeightCm === EXAMPLE.heightCm
                                ? "exactly the opening"
                                : "larger than the opening"}
                            )
                          </span>
                        </span>
                        {insetWidthExample != null && (
                          <div className="text-slate-500 tabular-nums">
                            Horizontal inset example: {EXAMPLE.widthCm} cm →{" "}
                            {dimension(insetWidthExample)} cm wide after the base
                            allowance and −{dimension(inset)} cm.
                          </div>
                        )}
                      </div>
                    ) : notSet ? (
                      <span className="text-amber-700">
                        Not set — an order containing{" "}
                        {label.toLowerCase()} cannot be sent to a vendor until
                        this is filled in.
                      </span>
                    ) : (
                      <span className="text-slate-400">—</span>
                    )}
                  </td>
                  <td className="px-4 py-3 text-right align-middle">
                    <Button
                      onClick={() => save(line)}
                      disabled={pending || !dirty}
                      className="bg-teal-600 hover:bg-teal-700 text-white"
                    >
                      {busy ? "Saving…" : "Save"}
                    </Button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
