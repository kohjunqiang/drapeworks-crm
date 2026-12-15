import {
  ConsultationForm,
  type AppointmentPrefill,
} from "@/components/orders/consultation-form";
import type {
  CustomerLeadOption,
  ExistingCustomerOption,
} from "@/components/orders/consultation-form/customer-section";
import { MeshConsultationForm } from "@/components/orders/mesh-form";
import { ProductLineChooser } from "@/components/orders/product-line-chooser";
import { StaleBookingNotice } from "@/components/orders/stale-booking-notice";
import { requireRole } from "@/lib/auth/require-role";
import { loadActiveCombos } from "@/lib/db/combos";
import { loadActiveCurtainTypeOptions } from "@/lib/db/curtain-types";
import {
  loadActiveMeshSystemBands,
  loadActiveMeshSystemSpecs,
  loadMeshInstallationFlags,
  meshIsSellable,
} from "@/lib/db/mesh-catalogue";
import { loadActivePromotions } from "@/lib/db/promotions";
import { loadCurtainPackages } from "@/lib/db/product-pricing-settings";
import { db } from "@/lib/db/kysely";
import { todayInSingapore, type SgDate } from "@/lib/leads/sg-date";
import { loadEntryLeads, loadEntryLeadsByCustomer } from "@/lib/orders/entry";
import type { EntryLead } from "@/lib/orders/entry-rules";
import { loadCalcConfig, loadMeshCalcConfig } from "@/lib/pricing/order-quote";
import {
  loadCurtainOrderTemplate,
  loadMeshOrderTemplate,
} from "@/lib/orders/order-template";
import {
  consultationCustomerCookie,
  type ConsultationProduct,
} from "@/lib/orders/consultation-selection";
import {
  loadConsultationLeadRows,
  loadRepeatCustomerRows,
  overlayAppointmentOntoDefaults,
} from "@/lib/orders/consultation-customers";
import { loadAppointmentPrefill } from "@/lib/orders/appointment-prefill";
import { cookies } from "next/headers";

export const dynamic = "force-dynamic";

export const metadata = { title: "New Consultation — Drapeworks CRM" };

type SearchParams = {
  product?: string;
  appointmentId?: string;
  leadId?: string;
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function NewConsultationPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const session = await requireRole(["consultant", "admin"]);
  const { product, appointmentId, leadId } = await searchParams;
  const cookieStore = await cookies();
  const sessionProduct: ConsultationProduct =
    product === "mesh" ? "mesh" : "curtain";
  const sessionCustomerId = product === "mesh" || product === "curtain"
    ? cookieStore.get(consultationCustomerCookie(sessionProduct))?.value
    : undefined;
  const prefillResult = await loadAppointmentPrefill(
    appointmentId,
    leadId,
    appointmentId || leadId ? undefined : sessionCustomerId,
    sessionProduct,
  );
  const appointment = prefillResult.prefill;
  // Phase 18 §C (UI 13/14): the loaded lead's or customer's enquiry state.
  const entryLead: EntryLead | null = appointment?.leadId
    ? (await loadEntryLeads(db, [appointment.leadId])).get(appointment.leadId) ?? null
    : appointment?.customerId
      ? (await loadEntryLeadsByCustomer(db, [appointment.customerId])).get(appointment.customerId) ?? null
      : null;
  const sgToday = todayInSingapore();
  const consultationLeads = await loadConsultationLeadRows();
  const leadOptions: CustomerLeadOption[] = consultationLeads.map(item => ({
    leadId: item.lead_id,
    leadName: item.lead_name,
    mobile: item.customer_mobile ?? "",
    development: item.appointment_development ?? item.lead_development,
  }));
  const leadCustomerIds = new Set(consultationLeads.map(item => item.customer_id));
  const repeatCustomers = (await loadRepeatCustomerRows())
    .filter(item => !leadCustomerIds.has(item.customer_id));
  const customerOptions: ExistingCustomerOption[] = repeatCustomers
    .filter(item => item.has_pre_deposit_order)
    .map(item => ({
      customerId: item.customer_id,
      customerName: item.customer_name,
      mobile: item.customer_mobile ?? "",
      development: item.development,
    }))
    .sort((a, b) => a.customerName.localeCompare(b.customerName));
  const pastCustomerOptions: ExistingCustomerOption[] = repeatCustomers
    .filter(item => !item.has_pre_deposit_order)
    .map(item => ({
      customerId: item.customer_id,
      customerName: item.customer_name,
      mobile: item.customer_mobile ?? "",
      development: item.development,
    }))
    .sort((a, b) => a.customerName.localeCompare(b.customerName));
  if (appointment?.leadId && !leadOptions.some(item => item.leadId === appointment.leadId)) {
    leadOptions.unshift({
      leadId: appointment.leadId,
      leadName: appointment.customer.name,
      mobile: appointment.customer.mobile,
      development: appointment.development ?? null,
    });
  }

  const today = new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  }).format(new Date());

  const consultantName =
    session.profile.full_name?.trim() || session.profile.email.split("@")[0];

  // A mesh consultation is only reachable when mesh is actually sellable, so a
  // hand-typed ?product=mesh can't produce a $0 quote either.
  const meshEnabled = await meshIsSellable();
  const chosen =
    product === "mesh" && meshEnabled
      ? "mesh"
      : product === "curtain"
        ? "curtain"
        : null;

  const heading =
    chosen === "mesh"
      ? {
          title: "New Mesh Consultation",
          blurb: "Capture panel sizes, draw and colour on-site",
        }
      : chosen === "curtain"
        ? {
            title: "New Consultation",
            blurb: "Capture measurements and fabric details on-site",
          }
        : {
            title: "New Consultation",
            blurb: "Pick what you're quoting for this customer",
          };

  const bookingRecoveryHref = leadId && UUID_RE.test(leadId)
    ? `/leads/${leadId}`
    : "/leads?view=work";

  return (
    <main className="max-w-5xl mx-auto px-4 sm:px-6 py-6 sm:py-8">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-6">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-slate-900">
            {heading.title}
          </h1>
          <p className="text-sm text-slate-500 mt-1">{heading.blurb}</p>
        </div>
        <div className="text-xs text-slate-500 bg-white border border-slate-200 rounded px-3 py-2 sm:text-right">
          <div>
            Consultant:{" "}
            <span className="font-medium text-slate-700">{consultantName}</span>
          </div>
          <div>
            Date: <span className="font-medium text-slate-700">{today}</span>
          </div>
        </div>
      </div>

      {prefillResult.staleBookingLink ? (
        <StaleBookingNotice
          recoveryHref={bookingRecoveryHref}
          canOpenLead={Boolean(leadId && UUID_RE.test(leadId))}
        />
      ) : (
        <>
          {/* The appointment link lands here with no ?product, so the chooser has
              to carry the booking through the choice — dropping it would lose the
              prefill at the very click that leads to the form. */}
          {chosen === null && (
            <ProductLineChooser
              meshEnabled={meshEnabled}
              appointmentId={appointment?.id}
              leadId={appointment?.leadId}
            />
          )}
          {chosen === "curtain" && (
            <CurtainConsultation
              key={appointment?.id ?? appointment?.leadId ?? appointment?.customerId ?? "brand-new"}
              appointment={appointment}
              leadOptions={leadOptions}
              customerOptions={customerOptions}
              pastCustomerOptions={pastCustomerOptions}
              entryLead={entryLead}
              today={sgToday}
            />
          )}
          {chosen === "mesh" && (
            <MeshConsultation
              key={appointment?.id ?? appointment?.leadId ?? appointment?.customerId ?? "brand-new"}
              appointment={appointment}
              leadOptions={leadOptions}
              customerOptions={customerOptions}
              pastCustomerOptions={pastCustomerOptions}
              entryLead={entryLead}
              today={sgToday}
            />
          )}
        </>
      )}
    </main>
  );
}

async function CurtainConsultation({
  appointment,
  leadOptions,
  customerOptions,
  pastCustomerOptions,
  entryLead,
  today,
}: {
  appointment?: AppointmentPrefill;
  leadOptions: CustomerLeadOption[];
  customerOptions: ExistingCustomerOption[];
  pastCustomerOptions: ExistingCustomerOption[];
  entryLead: EntryLead | null;
  today: SgDate;
}) {
  const [curtainTypes, calcConfig, promotions, combos, curtainPackages, template] =
    await Promise.all([
      loadActiveCurtainTypeOptions(),
      loadCalcConfig(),
      loadActivePromotions(),
      loadActiveCombos(),
      loadCurtainPackages(),
      appointment?.customerId
        ? loadCurtainOrderTemplate(appointment.customerId)
        : undefined,
    ]);
  const activeTypeIds = new Set(curtainTypes.map((item) => item.id));
  const activeComboIds = new Set(combos.map((item) => item.id));
  const activeAddonIds = new Set(
    (calcConfig?.addonCatalogue ?? [])
      .filter((item) => item.isActive)
      .map((item) => item.id),
  );
  const templateDefaults = template ? {
    ...template.defaults,
    rooms: template.defaults.rooms.map((room) => ({
      ...room,
      windows: room.windows.map((window) => window.variant === "blind"
        ? {
            ...window,
            blind_type_id: activeTypeIds.has(window.blind_type_id ?? "")
              ? window.blind_type_id
              : "",
            addon_ids: window.addon_ids.filter((id) => activeAddonIds.has(id)),
          }
        : window.variant === "track"
        ? {
            ...window,
            addon_ids: window.addon_ids.filter((id) => activeAddonIds.has(id)),
          }
        : {
            ...window,
            day_curtain_type_id: activeTypeIds.has(window.day_curtain_type_id ?? "")
              ? window.day_curtain_type_id
              : "",
            night_curtain_type_id: activeTypeIds.has(window.night_curtain_type_id ?? "")
              ? window.night_curtain_type_id
              : "",
            // The series follows its product: a dropped product must take its
            // series with it, or the copied window opens as an incomplete
            // "series chosen, no fabric" layer.
            day_series_id: activeTypeIds.has(window.day_curtain_type_id ?? "")
              ? window.day_series_id
              : "",
            night_series_id: activeTypeIds.has(window.night_curtain_type_id ?? "")
              ? window.night_series_id
              : "",
            combo_id: activeComboIds.has(window.combo_id ?? "")
              ? window.combo_id
              : "",
            addon_ids: window.addon_ids.filter((id) => activeAddonIds.has(id)),
          }),
    })),
  } : undefined;
  // The template supplies rooms and measurements; the booked appointment (or
  // remembered customer) supplies the current identity and address so the new
  // consultation isn't silently pointed at the old order's site.
  const mergedDefaults =
    templateDefaults && appointment
      ? overlayAppointmentOntoDefaults(templateDefaults, appointment)
      : templateDefaults;

  return (
    <>
      {appointment?.customerId && (
        <TemplateNotice
          sourceDisplayId={template?.sourceDisplayId}
          productLabel="curtain or blind"
        />
      )}
      <ConsultationForm
        key={appointment?.id ?? appointment?.leadId ?? appointment?.customerId ?? "brand-new"}
        mode="create"
        curtainTypes={curtainTypes}
        calcConfig={calcConfig}
        promotions={promotions}
        combos={combos}
        curtainPackages={curtainPackages.filter((item) => item.isActive)}
        appointment={appointment}
        leadOptions={leadOptions}
        customerOptions={customerOptions}
        pastCustomerOptions={pastCustomerOptions}
        entryLead={entryLead}
        today={today}
        defaultValues={mergedDefaults}
        roomPhotos={template?.roomPhotos}
        windowPhotos={template?.windowPhotos}
      />
    </>
  );
}

async function MeshConsultation({
  appointment,
  leadOptions,
  customerOptions,
  pastCustomerOptions,
  entryLead,
  today,
}: {
  appointment?: AppointmentPrefill;
  leadOptions: CustomerLeadOption[];
  customerOptions: ExistingCustomerOption[];
  pastCustomerOptions: ExistingCustomerOption[];
  entryLead: EntryLead | null;
  today: SgDate;
}) {
  const templatePromise = appointment?.customerId
    ? loadMeshOrderTemplate(appointment.customerId)
    : undefined;
  const [template, promotions, systemBands, systemSpecs, installationFlags] =
    await Promise.all([
      templatePromise,
      loadActivePromotions(),
      loadActiveMeshSystemBands(),
      loadActiveMeshSystemSpecs(),
      loadMeshInstallationFlags(),
    ]);
  const meshConfig = await loadMeshCalcConfig();

  if (!meshConfig) {
    return (
      <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
        Mesh pricing isn&rsquo;t configured yet.
      </div>
    );
  }

  const activeCategoryIds = new Set(
    meshConfig.categories.filter((item) => item.selectable).map((item) => item.id),
  );
  const activeColourIds = new Set(
    meshConfig.colours.filter((item) => item.selectable).map((item) => item.id),
  );
  const templateDefaults = template ? {
    ...template.defaults,
    rooms: template.defaults.rooms.map((room) => ({
      ...room,
      panels: room.panels.map((panel) => ({
        ...panel,
        category_id: activeCategoryIds.has(panel.category_id ?? "")
          ? panel.category_id
          : "",
        colour_id: activeColourIds.has(panel.colour_id ?? "")
          ? panel.colour_id
          : "",
      })),
    })),
  } : undefined;
  // Same overlay as the curtain form: booked identity/address wins over the
  // template order's, while the template's panels and measurements carry over.
  const mergedDefaults =
    templateDefaults && appointment
      ? overlayAppointmentOntoDefaults(templateDefaults, appointment)
      : templateDefaults;

  return (
    <>
      {appointment?.customerId && (
        <TemplateNotice
          sourceDisplayId={template?.sourceDisplayId}
          productLabel="mesh"
        />
      )}
      <MeshConsultationForm
        key={appointment?.id ?? appointment?.leadId ?? appointment?.customerId ?? "brand-new"}
        mode="create"
        meshConfig={meshConfig}
        installationFlags={installationFlags}
        systemBands={systemBands}
        systemSpecs={systemSpecs}
        promotions={promotions}
        appointment={appointment}
        leadOptions={leadOptions}
        customerOptions={customerOptions}
        pastCustomerOptions={pastCustomerOptions}
        entryLead={entryLead}
        today={today}
        defaultValues={mergedDefaults}
        roomPhotos={template?.roomPhotos}
      />
    </>
  );
}

function TemplateNotice({
  sourceDisplayId,
  productLabel,
}: {
  sourceDisplayId?: string;
  productLabel: string;
}) {
  return (
    <div className="mb-4 rounded-lg border border-teal-200 bg-teal-50 px-4 py-3 text-sm text-teal-900">
      {sourceDisplayId
        ? `Rooms and measurements copied from ${sourceDisplayId}, the latest unpaid ${productLabel} consultation. Review the options, adjust what changed, and save to create a separate order.`
        : `Customer details loaded. No unpaid ${productLabel} consultation was found, so add the new measurements below.`}
    </div>
  );
}
