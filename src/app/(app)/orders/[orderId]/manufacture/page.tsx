import Link from "next/link";
import { notFound, redirect } from "next/navigation";

import {
  AmendDialog,
  type AmendLine,
} from "@/components/manufacture/amend-dialog";
import {
  FrozenMeasurements,
  type FrozenLine,
  type FrozenRoom,
} from "@/components/manufacture/frozen-measurements";
import {
  PoGenerationButton,
  PoList,
  type PoListItem,
} from "@/components/manufacture/po-list";
import { ShipsToSelect } from "@/components/manufacture/ships-to-select";
import { CustomerReferenceInput } from "@/components/manufacture/customer-reference-input";
import { PoNumberInput } from "@/components/manufacture/po-number-input";
import { SendToVendorButton } from "@/components/manufacture/send-to-vendor-button";
import { customerReference } from "@/lib/po/customer-reference";
import { ensurePoNumber } from "@/lib/po/assign-number";
import { TrackOrderCard } from "@/components/manufacture/track-order-card";
import {
  Reconciliation,
  type ReconRoom,
} from "@/components/manufacture/reconciliation";
import type { ReconLine } from "@/components/manufacture/reconciliation-row";
import { StatusBadge } from "@/components/orders/status-badge";
import { requireSession } from "@/lib/auth/require-role";
import { db } from "@/lib/db/kysely";
import {
  loadActiveMeshSystemBands,
  loadMeshDrawRules,
} from "@/lib/db/mesh-catalogue";
import { loadDeliveryVendors, loadOrderPos } from "@/lib/db/procurement";
import { buildPos } from "@/lib/po/build";
import { buildMeshPos } from "@/lib/po/mesh-build";
import { loadMeshPoInput, loadPoInput } from "@/lib/po/load";
import {
  overlapTrackOrderText,
  trackOrderText,
} from "@/lib/po/track-order";
import {
  hasExtraOrder,
  onStandardTrackOrder,
  railShipmentKind,
} from "@/lib/po/track-options";
import { loadTrackOrder } from "@/lib/po/track-order-load";
import {
  applyAllowance,
  applyTrackAllowance,
  effectiveAllowance,
  resolveAllowance,
} from "@/lib/manufacture/allowance";
import { meshVendorDecidesOrderNotes } from "@/lib/manufacture/mesh-vendor-decides";
import { meshPanelLabel, windowLabel } from "@/lib/orders/window-label";
import type { AllowanceLine } from "@/lib/manufacture/allowance";
import {
  CURTAIN_HEIGHT_PREFERENCES,
  curtainHeightOptionLabel,
  recordedAdjustmentLabel,
  standardAllowanceLabel,
  type CurtainHeightPreference,
} from "@/lib/curtain-height-preference";
import {
  loadAllowanceBook,
  loadManufactureLines,
  type ManufactureLine,
} from "@/lib/manufacture/load";
import {
  meshPoBlockerPresentation,
  meshPoReadinessForLine,
  type MeshPoBlockerPresentation,
} from "@/lib/manufacture/preconditions";
import type { FreightMode, FulfilmentStatus, ProductLine } from "@/lib/db/schema";
import { isLocked, statusIndex } from "@/lib/status-flow";
import { orderVisibleTo } from "@/lib/orders/visibility";

export const dynamic = "force-dynamic";

export const metadata = { title: "Manufacturing measurements — Drapeworks CRM" };

const SG_DATE = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit",
  month: "short",
  year: "numeric",
});

// Documents are stamped to the minute: two regenerations on one afternoon have
// to be told apart, and "which one did we send" is the question this screen
// exists to answer. Singapore time explicitly — the business's clock, not the
// server's, and not the reader's browser either, since the string is formatted
// here and shipped as text.
const SG_DATE_TIME = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
  timeZone: "Asia/Singapore",
});

const LINE_LABELS: Record<AllowanceLine, string> = {
  curtain: "Curtains",
  blind: "Blinds",
  mesh: "Mesh",
};

// Positions are stored 0-based (the consultation form indexes them), so the
// display is +1 — nobody calls the first window on the wall "window 0". A
// consultant-written location label wins over the positional fallback, the
// same naming the PO and installer documents use.
function labelOf(line: ManufactureLine): string {
  return line.kind === "window"
    ? windowLabel(line.position, line.windowName)
    : meshPanelLabel(line.position, line.windowName);
}

// Lines arrive ordered by room position then item position, so rooms group by
// walking the list rather than sorting again.
function groupByRoom<T>(
  lines: ManufactureLine[],
  make: (line: ManufactureLine) => T,
): { roomId: string; label: string; lines: T[] }[] {
  const rooms: { roomId: string; label: string; lines: T[] }[] = [];
  for (const line of lines) {
    const key = `${line.roomPosition}::${line.roomLabel}`;
    let room = rooms[rooms.length - 1];
    if (!room || room.roomId !== key) {
      // Room labels are what the consultant wrote on site — verbatim.
      room = { roomId: key, label: line.roomLabel, lines: [] };
      rooms.push(room);
    }
    room.lines.push(make(line));
  }
  return rooms;
}

type Params = { orderId: string };

export default async function ManufacturePage({
  params,
}: {
  params: Promise<Params>;
}) {
  const { orderId } = await params;
  const session = await requireSession();

  // Ops and admin only. A redirect rather than requireRole's 404: a consultant
  // following a link from the order they wrote should land back on it, not on
  // a dead end that reads like the order is gone.
  if (session.profile.role !== "ops" && session.profile.role !== "admin") {
    redirect(`/orders/${orderId}`);
  }

  const order = await db
    .selectFrom("orders")
    .innerJoin("customers", "customers.id", "orders.customer_id")
    .leftJoin("profiles", "profiles.id", "orders.consultant_id")
    .select([
      "orders.id as id",
      "orders.display_id as display_id",
      "orders.order_reference as order_reference",
      "orders.po_customer_reference as po_customer_reference",
      "orders.development as development",
      "orders.site_address as site_address",
      "orders.unit_type as unit_type",
      "orders.current_status as current_status",
      "orders.freight_mode as freight_mode",
      "orders.delivery_vendor_id as delivery_vendor_id",
      "orders.product_line as product_line",
      "orders.mesh_po_enabled as mesh_po_enabled",
      "customers.name as customer_name",
      "profiles.full_name as consultant_name",
      "orders.stage as stage",
    ])
    .where("orders.id", "=", orderId)
    .executeTakeFirst();
  if (!order) notFound();
  // Phase 18: ops see Orders only.
  if (!orderVisibleTo(session, order)) notFound();

  // There is nothing to review until the deposit is in — the measurements are
  // derived between taking the money and placing the vendor order.
  if (statusIndex(order.current_status) < statusIndex("deposit_received")) {
    redirect(`/orders/${order.id}`);
  }

  // A number shown here must already be the number generation will read. Do
  // this on the server so a stalled or disabled browser cannot display a
  // suggestion while the database still says the order has no PO number.
  order.order_reference = await ensurePoNumber(order.id);

  const locked = isLocked(order.current_status);
  const [lines, deliveryAddresses] = await Promise.all([
    loadManufactureLines(order.id),
    loadDeliveryVendors(),
  ]);

  return (
    <Shell order={order}>
      {locked ? (
        <FrozenView
          orderId={order.id}
          status={order.current_status}
          lines={lines}
          canAmend={session.profile.role === "admin"}
          order={order}
          deliveryAddresses={deliveryAddresses}
        />
      ) : (
        <>
          <PoDetailsSection order={order} deliveryAddresses={deliveryAddresses} />
          <EditableView
            order={order}
            lines={lines}
            isAdmin={session.profile.role === "admin"}
          />
        </>
      )}
    </Shell>
  );
}

type DeliveryAddress = Awaited<ReturnType<typeof loadDeliveryVendors>>[number];

function PoDetailsSection({
  order,
  deliveryAddresses,
  measurements,
  collapseMeasurements = false,
}: {
  order: OrderHeader;
  deliveryAddresses: DeliveryAddress[];
  measurements?: React.ReactNode;
  collapseMeasurements?: boolean;
}) {
  return (
    <section className="mb-4 rounded-lg border border-slate-200 bg-white overflow-hidden">
      <div className="border-b border-slate-200 bg-slate-50 px-4 py-2">
        <h2 className="text-sm font-semibold text-slate-800">PO details</h2>
        <p className="mt-0.5 text-xs text-slate-500">
          These details are printed on every vendor PDF for this order.
        </p>
      </div>
      <div className="grid gap-4 p-4 md:grid-cols-2">
        <PoNumberInput
          key={`${order.id}:${order.order_reference}`}
          orderId={order.id}
          initialValue={order.order_reference ?? ""}
          embedded
        />
        <ShipsToSelect
          orderId={order.id}
          addresses={deliveryAddresses.map((address) => ({
            id: address.id,
            label: address.label,
            isDefault: address.is_default,
            isActive: address.is_active,
          }))}
          selectedId={order.delivery_vendor_id}
          isAir={order.freight_mode === "air"}
          embedded
        />
        <div className="md:col-span-2 border-t border-slate-100 pt-4">
          <CustomerReferenceInput
            key={`${order.id}:${order.po_customer_reference ?? ""}`}
            orderId={order.id}
            initialValue={customerReference(order) ?? ""}
            embedded
          />
        </div>
      </div>
      {measurements && (collapseMeasurements ? (
        <details className="group border-t border-slate-200">
          <summary className="cursor-pointer list-none bg-slate-50 px-4 py-3 text-sm font-medium text-slate-700 hover:bg-slate-100">
            <span className="inline-flex items-center gap-2">
              <span className="transition-transform group-open:rotate-90">›</span>
              View finalized installation measurements
            </span>
          </summary>
          <div className="border-t border-slate-200 p-4">{measurements}</div>
        </details>
      ) : (
        <div className="border-t border-slate-200 p-4">{measurements}</div>
      ))}
    </section>
  );
}

function VendorHandoffCard({
  orderId,
  status,
  productLine,
  meshPoEnabled,
  hasCurrentPos,
  hasDocuments,
  currentMeshPoIds,
  problems,
}: {
  orderId: string;
  status: FulfilmentStatus;
  productLine: ProductLine;
  meshPoEnabled: boolean;
  hasCurrentPos: boolean;
  hasDocuments: boolean;
  currentMeshPoIds: string[];
  problems: string[];
}) {
  const handoffConfirmed = statusIndex(status) >= statusIndex("sent_to_vendor");
  const manualMeshOrder = productLine === "mesh" && !meshPoEnabled;
  const generatedMeshPo = productLine === "mesh" && meshPoEnabled;
  const canGeneratePos = productLine !== "mesh" || generatedMeshPo;
  const vendorFilesReady = manualMeshOrder || hasCurrentPos;
  // Curtain and blind orders keep the pre-mesh generate rule and copy. Only
  // a flagged mesh order splits first generation from a retry and offers
  // recovery after the handoff, where a failed reissue otherwise strands it.
  const legacyGenerate =
    productLine !== "mesh" && status === "po_ready" &&
    !vendorFilesReady && problems.length === 0;
  const meshGenerateFirst =
    generatedMeshPo && status === "po_ready" && !vendorFilesReady &&
    !hasDocuments && problems.length === 0;
  // Recovery is for a replacement that failed after the old file was
  // superseded. At Sent to Vendor it is offered even when there is no history:
  // an order flagged after handoff must not be stranded without a control.
  // Known loader blockers still suppress it because pressing it would only
  // reproduce the refusal already listed below.
  const meshRetryGeneration =
    generatedMeshPo && !vendorFilesReady && problems.length === 0 &&
    ((status === "po_ready" && hasDocuments) || handoffConfirmed);
  const meshMissingReplacementAfterHandoff =
    generatedMeshPo && handoffConfirmed && !vendorFilesReady;
  const meshRecoveryHeader = `${
    hasDocuments
      ? "The previous vendor handoff is recorded, but there is no current replacement mesh PO."
      : "The previous vendor handoff is recorded, but there is no current mesh PO."
  } ${
    problems.length > 0
      ? "Resolve the PO issues below, then use Retry generation and send the files to the vendor by hand."
      : hasDocuments
        ? "Retry generation, then send the revised files to the vendor by hand."
        : "Use Retry generation, then send the files to the vendor by hand."
  }`;
  const meshRecoveryDetail = problems.length > 0
    ? "Generation is not offered while these blockers are known to prevent it. Fix them, then use Retry generation."
    : hasDocuments
      ? "The superseded files below are history only, not current replacements. Generation does not send anything; send the revised files manually."
      : "No mesh purchase-order history is available. Generation does not send anything; send the generated files manually.";
  const steps = [
    { label: "Measurements finalized", done: true },
    { label: manualMeshOrder ? "Manual order reviewed" : "Vendor files ready", done: vendorFilesReady },
    { label: "Handoff confirmed", done: handoffConfirmed },
  ];

  return (
    <section className="mb-4 overflow-hidden rounded-lg border border-slate-200 bg-white">
      <div className="border-b border-slate-200 bg-slate-50 px-4 py-3 sm:px-5">
        <h2 className="text-base font-semibold text-slate-900">Vendor handoff</h2>
        <p className="mt-0.5 text-xs text-slate-500">
          {handoffConfirmed
            ? meshMissingReplacementAfterHandoff
              ? meshRecoveryHeader
              : "Handoff is confirmed. The files recorded for the vendor are available below."
            : vendorFilesReady
              ? "Files are ready. Review or share them below, then confirm the manual handoff."
              : "Prepare the vendor files, review them, then confirm they were sent."}
        </p>
      </div>
      <ol className="grid gap-px bg-slate-200 sm:grid-cols-3">
        {steps.map((step, index) => {
          const current = !step.done && steps.slice(0, index).every((item) => item.done);
          return (
            <li key={step.label} className="flex items-center gap-3 bg-white px-4 py-3">
              <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-bold ${
                step.done
                  ? "bg-emerald-100 text-emerald-700"
                  : current
                    ? "bg-orange-100 text-orange-700 ring-2 ring-orange-200"
                    : "bg-slate-100 text-slate-500"
              }`}>
                {step.done ? "✓" : index + 1}
              </span>
              <span className={`text-sm ${step.done ? "font-medium text-slate-800" : "text-slate-600"}`}>
                {step.label}
              </span>
            </li>
          );
        })}
      </ol>
      <div className="flex flex-col gap-3 border-t border-slate-200 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5">
        <p className="text-xs text-slate-500">
          {handoffConfirmed
            ? meshMissingReplacementAfterHandoff
              ? meshRecoveryDetail
              : "Creating a revised PO does not send it; the new revision must be handed off again."
            : problems.length > 0
              ? "Resolve the PO issues listed below before continuing."
              : vendorFilesReady
                ? "Generating and sending are separate: confirm only after every current file is sent."
                : generatedMeshPo && hasDocuments
                  ? "The superseded files below are history only, not current replacements. Retry generation, then review every current replacement before handoff."
                  : "Generation creates the files only—it does not contact the vendor."}
        </p>
        <div className="flex shrink-0 flex-wrap items-center gap-2 sm:justify-end">
          {handoffConfirmed && (
            <span className="rounded bg-emerald-50 px-3 py-1.5 text-sm font-medium text-emerald-700">
              ✓ Sent to vendor
            </span>
          )}
          {canGeneratePos && vendorFilesReady && (
            <PoGenerationButton
              orderId={orderId}
              hasDocuments={hasDocuments}
              variant="secondary"
              meshPo={generatedMeshPo}
              label={handoffConfirmed ? "Create revised POs" : "Regenerate POs"}
            />
          )}
          {legacyGenerate && (
            <PoGenerationButton orderId={orderId} hasDocuments={hasDocuments} />
          )}
          {meshRetryGeneration && (
            <PoGenerationButton
              orderId={orderId}
              hasDocuments={hasDocuments}
              meshPo
              label="Retry generation"
            />
          )}
          {meshGenerateFirst && (
            <PoGenerationButton
              orderId={orderId}
              hasDocuments={hasDocuments}
              meshPo
            />
          )}
          {status === "po_ready" && vendorFilesReady && (
            <SendToVendorButton
              key={generatedMeshPo ? currentMeshPoIds.join("|") : "legacy"}
              orderId={orderId}
              meshPo={generatedMeshPo}
              reviewedPoIds={currentMeshPoIds}
            />
          )}
        </div>
      </div>
    </section>
  );
}

type OrderHeader = {
  id: string;
  display_id: string;
  order_reference: string | null;
  po_customer_reference: string | null;
  development: string | null;
  site_address: string | null;
  unit_type: string | null;
  current_status: FulfilmentStatus;
  freight_mode: FreightMode;
  delivery_vendor_id: string | null;
  customer_name: string;
  consultant_name: string | null;
  product_line: ProductLine;
  mesh_po_enabled: boolean;
};

function Shell({
  order,
  children,
}: {
  order: OrderHeader;
  children: React.ReactNode;
}) {
  return (
    <main className="max-w-5xl mx-auto px-4 sm:px-6 py-6 sm:py-8">
      <div className="text-xs text-slate-500 mb-3">
        <Link href="/orders" className="hover:text-slate-700">
          Orders
        </Link>
        <span className="mx-1">/</span>
        <Link href={`/orders/${order.id}`} className="hover:text-slate-700">
          {order.display_id}
        </Link>
        <span className="mx-1">/</span>
        <span className="text-slate-700">Manufacturing measurements</span>
      </div>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between mb-5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-xl sm:text-2xl font-bold text-slate-900">
              Manufacturing measurements
            </h1>
            <StatusBadge status={order.current_status} />
          </div>
          <p className="text-sm text-slate-500 mt-1 break-words">
            {order.display_id} — {order.customer_name}
            {order.order_reference && ` · PO ${order.order_reference}`}
          </p>
        </div>
        <Link
          href={`/orders/${order.id}`}
          className="px-3 py-1.5 text-sm border border-slate-300 rounded hover:bg-white whitespace-nowrap self-start"
        >
          Back to order
        </Link>
      </div>

      {children}
    </main>
  );
}

// ── before confirmation ────────────────────────────────────────────────────
type ManufactureBlocker = {
  message: string;
  guidance?: string | null;
  href?: string;
  hrefLabel?: string;
};

function addBlocker(
  blockers: ManufactureBlocker[],
  blocker: MeshPoBlockerPresentation | ManufactureBlocker,
) {
  if (
    !blockers.some((existing) => existing.message === blocker.message)
  ) {
    blockers.push(blocker);
  }
}

async function EditableView({
  order,
  lines,
  isAdmin,
}: {
  order: OrderHeader;
  lines: ManufactureLine[];
  /** Ops is the primary reader of this screen but can open neither remedy:
   *  /admin/product/allowances is admin-only, and the edit route 404s for a
   *  non-owner. Offering them a link that dead-ends is worse than telling them
   *  who to ask, so the remedy is named rather than linked for ops. */
  isAdmin: boolean;
}) {
  const [book, meshRules] = await Promise.all([
    loadAllowanceBook(),
    loadMeshDrawRules(),
  ]);

  // Everything that makes this order unconfirmable, gathered before the grid
  // is built. The confirm action refuses these too; showing them here instead
  // of a grid of half-numbers means nobody types an override against a line
  // that could never have been sent anyway.
  const blockers: ManufactureBlocker[] = [];

  if (lines.length === 0) {
    addBlocker(blockers, { message: "This order has nothing to manufacture." });
  }

  const unconfigured = [
    ...new Set(
      lines.filter((l) => !resolveAllowance(book, l.line)).map((l) => l.line),
    ),
  ];
  for (const line of unconfigured) {
    addBlocker(blockers, {
      message: `${LINE_LABELS[line]} have no manufacturing allowance configured, so there is no way to work out what to build.`,
      guidance: isAdmin ? null : "Ask an admin to set it under Product → Allowances.",
      href: isAdmin ? "/admin/product/allowances" : undefined,
      hrefLabel: isAdmin ? "Set the allowance" : undefined,
    });
  }

  // Kept lines in order, plus their computed candidates. The two are held
  // apart so grouping can walk the ManufactureLine list (which carries the
  // room) while the client component receives plain numbers only.
  const kept: ManufactureLine[] = [];
  const candidates = new Map<string, ReconLine>();

  for (const line of lines) {
    const allowance = resolveAllowance(book, line.line);
    if (!allowance) {
      for (const problem of meshPoReadinessForLine(line, null, null)) {
        addBlocker(
          blockers,
          meshPoBlockerPresentation(problem, {
            orderId: order.id,
            isAdmin,
            consultantName: order.consultant_name,
          }),
        );
      }
      continue;
    }
    // A track-only rail confirms on width alone — the same rule the confirm
    // action enforces in preconditions.ts — and no curtain drop applies to a
    // window with no fabric. Every other line derives its height from the
    // window's saved drop, which replaces the configured height delta — same
    // effectiveAllowance the action and the precondition check use, so the
    // screen cannot show a number the action would reject.
    const effective = effectiveAllowance(
      line.line,
      line.trackOnly ? null : line.curtainHeightPreference,
      allowance,
      {
        meshPoEnabled: line.meshPoEnabled,
        hasInsetHorizontal: line.hasInsetHorizontal,
        hasInsetVertical: line.hasInsetVertical,
        mfgInsetDeductionCm: allowance.mfgInsetDeductionCm,
      },
    );
    if (effective.missingInsetDeductionAxes.length > 0) {
      const axes = effective.missingInsetDeductionAxes;
      const axisText = axes.length === 2 ? "width and height" : axes[0];
      const problem = `${line.roomLabel} — ${labelOf(line)} has an inset affecting the ${axisText}, but the mesh inset deduction is not configured.`;
      addBlocker(blockers, {
        message: problem,
        guidance: isAdmin ? null : "Ask an admin to set it under Product → Allowances.",
        href: isAdmin ? "/admin/product/allowances" : undefined,
        hrefLabel: isAdmin ? "Set the inset deduction" : undefined,
      });
      for (const readiness of meshPoReadinessForLine(line, null, null)) {
        addBlocker(
          blockers,
          meshPoBlockerPresentation(readiness, {
            orderId: order.id,
            isAdmin,
            consultantName: order.consultant_name,
          }),
        );
      }
      continue;
    }
    const applied = line.trackOnly
      ? applyTrackAllowance(
          { widthCm: line.widthCm, heightCm: line.heightCm },
          allowance,
        )
      : applyAllowance(
          { widthCm: line.widthCm, heightCm: line.heightCm },
          effective.allowance,
        );
    if (!applied) {
      addBlocker(blockers, {
        message: `${line.roomLabel} — ${labelOf(line)} has no measured ${line.trackOnly ? "width" : "width and height"} to work from.`,
        guidance: isAdmin
          ? null
          : `Ask ${order.consultant_name?.trim() || "the consultant"} or an admin to add them.`,
        href: isAdmin ? `/orders/${order.id}/edit` : undefined,
        hrefLabel: isAdmin ? "Fix the measurement" : undefined,
      });
      for (const problem of meshPoReadinessForLine(line, null, null)) {
        addBlocker(
          blockers,
          meshPoBlockerPresentation(problem, {
            orderId: order.id,
            isAdmin,
            consultantName: order.consultant_name,
          }),
        );
      }
      continue;
    }
    for (const problem of meshPoReadinessForLine(
      line,
      applied.mfgWidthCm,
      applied.mfgHeightCm,
    )) {
      addBlocker(
        blockers,
        meshPoBlockerPresentation(problem, {
          orderId: order.id,
          isAdmin,
          consultantName: order.consultant_name,
        }),
      );
    }
    kept.push(line);
    candidates.set(line.lineId, {
      lineId: line.lineId,
      kind: line.kind,
      label: labelOf(line),
      description: line.description,
      trackOnly: line.trackOnly === true ? true : undefined,
      sourceWidthCm: applied.sourceWidthCm,
      // A rail stores 0 for "no height to cut" — the row shows no height axis.
      sourceHeightCm: applied.sourceHeightCm || null,
      mfgWidthCm: applied.mfgWidthCm,
      mfgHeightCm: applied.mfgHeightCm || null,
      splitLeftCm: line.splitLeftCm,
      splitRightCm: line.splitRightCm,
      meshSplitLeftCm: line.meshSplitLeftCm,
      meshSplitRightCm: line.meshSplitRightCm,
      meshCategoryId: line.meshCategoryId,
      meshDraw: line.meshDraw,
      openingType: line.openingType,
      isLShape: line.isLShape,
      drawRulesExempt: line.drawRulesExempt,
      meshPoEnabled: line.meshPoEnabled === true,
      hasInsetHorizontal: line.hasInsetHorizontal === true,
      hasInsetVertical: line.hasInsetVertical === true,
      insetDeductionCm: allowance.mfgInsetDeductionCm ?? null,
      meshPo: line.meshPo == null
        ? undefined
        : {
            drill: line.meshPo.panel.category?.drill === true,
            drillEdgeMm: line.meshPo.context.drillEdgeMm,
            supportFrameInput: line.meshPo.panel.category?.supportFrameInput === true,
            trackInput: line.meshPo.panel.category?.trackInput === true,
            doorInput: line.meshPo.panel.category?.doorInput === true,
            requiresBlindChoice: line.meshPo.panel.category?.requiresBlindChoice === true,
            allowsInvert: line.meshPo.allowsInvert,
            topTrackInstall: line.meshPo.panel.topTrackInstall,
            bottomTrackInstall: line.meshPo.panel.bottomTrackInstall,
            topTrackConcrete: line.meshPo.topTrackConcrete,
            bottomTrackConcrete: line.meshPo.bottomTrackConcrete,
            hasSupportFrame: line.meshPo.panel.hasSupportFrame,
            topFrameInstall: line.meshPo.panel.topFrameInstall,
            bottomFrameInstall: line.meshPo.panel.bottomFrameInstall,
            sideFrameInstall: line.meshPo.panel.sideFrameInstall,
            trackWidth: line.meshPo.panel.trackWidth,
            doorBase: line.meshPo.panel.doorBase,
            blindCode: line.meshPo.panel.blindCode,
            isInverted: line.meshPo.isInverted,
          },
      sFold: line.sFold,
      draw: line.draw,
      // What produced the height delta — the saved drop, or the configured
      // allowance on a legacy window. Only covered curtains carry the label;
      // blinds, mesh and track-only rails never gain a preference.
      heightBasisLabel:
        line.line === "curtain" && !line.trackOnly
          ? effective.heightPreference
            ? curtainHeightOptionLabel(effective.heightPreference)
            : standardAllowanceLabel(effective.allowance.heightDeltaCm)
          : null,
    });
  }

  if (blockers.length > 0) {
    return (
      <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 sm:p-5">
        <h2 className="text-base font-semibold text-amber-900">
          This order cannot be sent to a vendor yet
        </h2>
        <ul className="mt-3 space-y-2 text-sm text-amber-900">
          {blockers.map((b) => (
            <li key={`${b.message}:${b.guidance ?? ""}`} className="flex flex-wrap items-baseline gap-2">
              <span>⚠ {b.message}</span>
              {b.guidance && <span className="text-amber-800">{b.guidance}</span>}
              {b.href && (
                <Link
                  href={b.href}
                  className="font-medium underline underline-offset-2 hover:text-amber-950"
                >
                  {b.hrefLabel}
                </Link>
              )}
            </li>
          ))}
        </ul>
      </div>
    );
  }

  const rooms: ReconRoom[] = groupByRoom(kept, (line) =>
    candidates.get(line.lineId)!,
  );

  return (
    <>
      <p className="mb-4 text-sm text-slate-600 max-w-3xl">
        The left column is what was measured on site. The right column is what
        the vendor will be told to build — the opening plus the manufacturing
        allowance. Every difference is flagged. Change anything that needs
        changing, with a reason, then confirm.
      </p>
      <Reconciliation orderId={order.id} rooms={rooms} meshRules={meshRules} />
    </>
  );
}

// ── after confirmation ─────────────────────────────────────────────────────
async function FrozenView({
  orderId,
  status,
  lines,
  canAmend,
  order,
  deliveryAddresses,
}: {
  orderId: string;
  status: FulfilmentStatus;
  lines: ManufactureLine[];
  canAmend: boolean;
  order: OrderHeader;
  deliveryAddresses: DeliveryAddress[];
}) {
  const stored = await db
    .selectFrom("manufacture_measurements")
    .select([
      "window_id",
      "mesh_panel_id",
      "source_width_cm",
      "source_height_cm",
      "width_delta_cm",
      "height_delta_cm",
      "mfg_width_cm",
      "mfg_height_cm",
      "mfg_split_left_cm",
      "mfg_split_right_cm",
      "sfold_bead_count",
      "sfold_bead_count_left",
      "sfold_bead_count_right",
      "is_overridden",
      "override_reason",
      "confirmed_at",
      "curtain_height_preference",
    ])
    .where("order_id", "=", orderId)
    .execute();

  const byLine = new Map(
    stored.map((r) => [(r.window_id ?? r.mesh_panel_id) as string, r]),
  );
  const [meshBands, meshRules] = await Promise.all([
    loadActiveMeshSystemBands(),
    loadMeshDrawRules(),
  ]);
  const frozenWidthCmByLine = new Map<string, number>();
  for (const line of lines) {
    const row = byLine.get(line.lineId);
    if (row) frozenWidthCmByLine.set(line.lineId, row.mfg_width_cm);
  }
  const vendorDecidesNotes = meshVendorDecidesOrderNotes(
    lines,
    frozenWidthCmByLine,
    meshBands,
    meshRules,
  );

  // Labels and ordering come from the line items; every NUMBER comes from the
  // stored row. A line with no stored row is dropped rather than recomputed —
  // showing a candidate here would read as "this is what the vendor has".
  const rooms: FrozenRoom[] = groupByRoom<FrozenLine | null>(lines, (line) => {
    const row = byLine.get(line.lineId);
    if (!row) return null;
    return {
      lineId: line.lineId,
      label: labelOf(line),
      description: line.description,
      trackOnly: line.trackOnly === true ? true : undefined,
      sourceWidthCm: row.source_width_cm,
      // A track-only rail stores 0 for "no height to cut" — show nothing.
      sourceHeightCm: row.source_height_cm || null,
      widthDeltaCm: row.width_delta_cm,
      heightDeltaCm: row.mfg_height_cm ? row.height_delta_cm : null,
      mfgWidthCm: row.mfg_width_cm,
      mfgHeightCm: row.mfg_height_cm || null,
      sourceSplitLeftCm: line.splitLeftCm ?? null,
      sourceSplitRightCm: line.splitRightCm ?? null,
      mfgSplitLeftCm: row.mfg_split_left_cm,
      mfgSplitRightCm: row.mfg_split_right_cm,
      sFold: line.sFold,
      draw: line.draw,
      beadCount: row.sfold_bead_count,
      beadLeft: row.sfold_bead_count_left,
      beadRight: row.sfold_bead_count_right,
      // The snapshotted drop, not the window's current one — a frozen row
      // explains where ITS height came from. Null on a curtain window means
      // the configured allowance produced the stored delta — unless the row
      // was manually overridden, in which case the delta is a recorded
      // adjustment and calling it "standard" would misdescribe history.
      heightBasisLabel:
        line.line === "curtain" && !line.trackOnly
          ? row.curtain_height_preference &&
              (CURTAIN_HEIGHT_PREFERENCES as readonly string[]).includes(
                row.curtain_height_preference,
              )
            ? curtainHeightOptionLabel(
                row.curtain_height_preference as CurtainHeightPreference,
              )
            : row.is_overridden
              ? recordedAdjustmentLabel(row.height_delta_cm)
              : standardAllowanceLabel(row.height_delta_cm)
          : null,
      isOverridden: row.is_overridden,
      overrideReason: row.override_reason,
    };
  })
    .map((room) => ({
      ...room,
      lines: room.lines.filter((l): l is FrozenLine => l !== null),
    }))
    .filter((room) => room.lines.length > 0);

  // The documents, and — from the same loader generation itself uses — why
  // there are none. Asking both every time is what lets the screen say "these
  // are stale and here is what is blocking a fresh one", which is the state an
  // amendment leaves behind when generation refuses.
  const generatedMeshPo =
    order.product_line === "mesh" && order.mesh_po_enabled === true;
  const generatedAt = new Date();
  const [poRows, legacyPoLoad, meshPoLoad, trackOrder] = await Promise.all([
    loadOrderPos(orderId),
    generatedMeshPo
      ? Promise.resolve(null)
      : loadPoInput(orderId, generatedAt),
    generatedMeshPo
      ? loadMeshPoInput(orderId, generatedAt)
      : Promise.resolve(null),
    loadTrackOrder(orderId),
  ]);
  const poProblems = generatedMeshPo
    ? meshPoLoad!.input
      ? buildMeshPos(meshPoLoad!.input).problems
      : meshPoLoad!.problems
    : order.product_line === "mesh"
      ? []
      : legacyPoLoad!.input
        ? buildPos(legacyPoLoad!.input).problems
        : legacyPoLoad!.problems;
  const pos: PoListItem[] = poRows.map((row) => ({
    id: row.id,
    category: row.category,
    vendorName: row.vendor_name,
    vendorNameCn: row.vendor_name_cn,
    poNumber: row.po_number,
    generatedLabel: SG_DATE_TIME.format(new Date(row.generated_at)),
    supersededLabel: row.superseded_at
      ? SG_DATE_TIME.format(new Date(row.superseded_at))
      : null,
    notes: row.notes,
  }));
  const hasCurrentPos = generatedMeshPo
    ? pos.some((po) => po.supersededLabel === null && po.category === "mesh")
    : pos.some((po) => po.supersededLabel === null);
  const currentMeshPoIds = generatedMeshPo
    ? pos
        .filter((po) => po.supersededLabel === null && po.category === "mesh")
        .map((po) => po.id)
        .sort()
    : [];
  const hasDocumentHistory = generatedMeshPo
    ? pos.some((po) => po.category === "mesh")
    : pos.length > 0;

  // Built on the server so the page ships the finished text: what is copied is
  // exactly what is on screen, with no second assembly in the browser.
  const standardTrackOrder = trackOrderText(
    trackOrder.lines.filter((line) => onStandardTrackOrder(line.options)),
    trackOrder.noteCn,
  );
  const sFoldTrackOrder = trackOrderText(
    trackOrder.lines.filter(
      (line) => railShipmentKind(line.options) === "s_fold_tracks",
    ),
    trackOrder.noteCn,
  );
  const overlapTrackOrder = overlapTrackOrderText(
    trackOrder.lines,
    trackOrder.noteCn,
  );

  const confirmedAt = stored.reduce<Date | null>((earliest, r) => {
    const at = new Date(r.confirmed_at);
    return earliest && earliest <= at ? earliest : at;
  }, null);

  // Flattened for the amend dialog, which edits across rooms in one pass and
  // so needs the room in each label to keep two "Window 1"s apart.
  const amendLines: AmendLine[] = rooms.flatMap((room) =>
    room.lines.map((l) => ({
      lineId: l.lineId,
      label: `${room.label} — ${l.label}`,
      sourceWidthCm: l.sourceWidthCm,
      sourceHeightCm: l.sourceHeightCm,
      mfgWidthCm: l.mfgWidthCm,
      mfgHeightCm: l.mfgHeightCm,
      trackOnly: l.trackOnly === true ? true : undefined,
      mfgSplitLeftCm: l.mfgSplitLeftCm,
      mfgSplitRightCm: l.mfgSplitRightCm,
      sFold: l.sFold,
      draw: l.draw,
      beadCount: l.beadCount,
      beadLeft: l.beadLeft,
      beadRight: l.beadRight,
    })),
  );

  return (
    <>
      <VendorHandoffCard
        orderId={orderId}
        status={status}
        productLine={order.product_line}
        meshPoEnabled={order.mesh_po_enabled}
        hasCurrentPos={hasCurrentPos}
        hasDocuments={hasDocumentHistory}
        currentMeshPoIds={currentMeshPoIds}
        problems={poProblems}
      />
      <PoDetailsSection
        order={order}
        deliveryAddresses={deliveryAddresses}
        collapseMeasurements
        measurements={(
          <>
            <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <h3 className="text-sm font-semibold text-slate-800">
                  Installation measurements
                </h3>
                <p className="mt-0.5 text-xs text-slate-500">
                  Frozen{confirmedAt && ` on ${SG_DATE.format(confirmedAt)}`}.
                  {status === "po_ready" ? " Review before generating." : " These are the figures recorded for the vendor."}
                </p>
              </div>
              {canAmend && amendLines.length > 0 && (
                <AmendDialog
                  orderId={orderId}
                  status={status}
                  lines={amendLines}
                  meshPo={generatedMeshPo}
                  hasDocuments={hasDocumentHistory}
                />
              )}
            </div>
            <FrozenMeasurements rooms={rooms} />
          </>
        )}
      />
      <div className="mb-4">
        {order.product_line === "mesh" && !generatedMeshPo ? (
          <section className="rounded-lg border border-slate-200 bg-white p-4">
            <h2 className="text-sm font-semibold text-slate-800">Mesh vendor order</h2>
            <p className="mt-1 text-xs text-slate-500">
              Review the frozen panel measurements above, then record the manual vendor handoff. Mesh panels are not on the document yet.
            </p>
            {vendorDecidesNotes.length > 0 && (
              <div className="mt-3 rounded border border-amber-200 bg-amber-50 px-3 py-2">
                <ul className="space-y-1 text-xs text-amber-900">
                  {vendorDecidesNotes.map((note) => (
                    <li key={note}>{note}</li>
                  ))}
                </ul>
              </div>
            )}
          </section>
        ) : (
          <>
            {generatedMeshPo && vendorDecidesNotes.length > 0 && (
              <section className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2">
                <h2 className="text-sm font-semibold text-amber-900">Mesh vendor notes</h2>
                <ul className="mt-1 space-y-1 text-xs text-amber-900">
                  {vendorDecidesNotes.map((note) => (
                    <li key={note}>{note}</li>
                  ))}
                </ul>
              </section>
            )}
            <PoList
              pos={pos}
              problems={poProblems}
              hasCurtains={lines.some((line) => line.line === "curtain")}
              hasBlinds={lines.some((line) => line.line === "blind")}
              hasMesh={generatedMeshPo}
              meshPo={generatedMeshPo}
              isAdmin={canAmend}
            />
          </>
        )}
      </div>
      {/* Nothing at all on a blinds-only or mesh order: there are no rails to
          order, and an empty card is a thing to wonder about. */}
      {(standardTrackOrder || sFoldTrackOrder || overlapTrackOrder) && (
        <div className="mb-4 space-y-3">
          {standardTrackOrder && (
            <TrackOrderCard
              title="Standard track order"
              text={standardTrackOrder}
              unmeasured={trackOrder.unmeasured
                .filter((line) => onStandardTrackOrder(line.options))
                .map((line) => line.label)}
            />
          )}
          {sFoldTrackOrder && (
            <TrackOrderCard
              title="S-fold track order"
              text={sFoldTrackOrder}
              unmeasured={trackOrder.unmeasured
                .filter(
                  (line) => railShipmentKind(line.options) === "s_fold_tracks",
                )
                .map((line) => line.label)}
            />
          )}
          {overlapTrackOrder && (
            <TrackOrderCard
              title="Overlap track / attachment order"
              text={overlapTrackOrder}
              unmeasured={trackOrder.unmeasured
                .filter((line) => hasExtraOrder(line.options))
                .map((line) => line.label)}
            />
          )}
        </div>
      )}
    </>
  );
}
