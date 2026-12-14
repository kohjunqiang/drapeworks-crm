import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  redirect: vi.fn(),
  findSubmittedJob: vi.fn(),
  resolveJobLead: vi.fn(),
  loadJobRoomIds: vi.fn(),
  isSubmissionKeyConflict: vi.fn(),
  inserts: [] as { table: string; values: Record<string, unknown> }[],
}));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: async () => ({ user: { id: "operator" }, profile: { role: "consultant" } }) }));
vi.mock("@/lib/db/kysely", () => ({ db: { transaction: mocks.transaction } }));
vi.mock("@/lib/db/mesh-catalogue", () => ({ loadActiveMeshSystemBands: async () => [], loadMeshDrawRules: async () => ({}) }));
vi.mock("@/lib/orders/mesh-system", () => ({ meshSystemProblems: () => [] }));
vi.mock("@/lib/orders/entry", async () => ({
  ...(await vi.importActual<typeof import("@/lib/orders/entry-error")>("@/lib/orders/entry-error")),
  findSubmittedJob: mocks.findSubmittedJob,
  resolveJobLead: mocks.resolveJobLead,
  loadJobRoomIds: mocks.loadJobRoomIds,
  isSubmissionKeyConflict: mocks.isSubmissionKeyConflict,
}));
vi.mock("@/lib/actions/order-customer", () => ({ resolveOrderCustomer: async () => ({ customerId: "customer", appointmentId: null, leadId: null, resyncAppointmentIds: [] }), completeAppointmentForOrder: vi.fn(), updateOrderCustomerIdentity: vi.fn() }));
vi.mock("@/lib/actions/order-shared", () => ({ SEQ_PLACEHOLDERS: {}, orderMetaColumns: () => ({}), stampQuoteBaseline: vi.fn(), cloneTemplateRoomPhotos: vi.fn(), cloneTemplateWindowPhotos: vi.fn(), sweepPhotoStorage: vi.fn(), sweepWindowPhotoStorage: vi.fn(), collectOrphanPhotoPaths: vi.fn(), collectDroppedWindowPhotoPaths: vi.fn(async () => []), collectOrphanWindowPhotoPaths: vi.fn(async () => []), deleteDroppedRooms: vi.fn() }));
vi.mock("@/lib/zoho/salutation-sync", () => ({ syncZohoSalutation: vi.fn(), queueZohoSalutationSync: vi.fn() }));
vi.mock("@/lib/calendar/google", () => ({ deleteEvent: vi.fn(), isCalendarConfigured: () => false }));
vi.mock("@/lib/calendar/fulfilment-sync", () => ({ syncFulfilmentArrangement: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ adminClient: vi.fn() }));
vi.mock("@/lib/db/window-addons", () => ({ loadAddonCatalogue: async () => [], loadWindowAddonIds: vi.fn() }));
vi.mock("@/lib/pricing/order-quote", () => ({ computeOrderQuote: vi.fn(), loadCurtainRates: vi.fn() }));

import { EntryRefusalError } from "@/lib/orders/entry-error";

import { createMeshOrder, createMeshOrderDraft } from "./mesh-orders";
import { createOrder, createOrderDraft } from "./orders";

// Phase 18 §C: every consultation create carries a per-mount submission key
// (a repeat returns the first job) and joins the enquiry resolveJobLead
// picks — or returns its refusal so the form keeps its input (disposition A).

const KEY = "00000000-0000-4000-8000-00000000c0de";
const curtainInput = {
  customer: { name: "Synthetic", mobile: "91234567" }, order: { site_address: "1 Fixture Way" },
  rooms: [{ type: "Living Room", label: "Living", position: 0, windows: [{ variant: "regular", position: 0, width_cm: 120, height_cm: 140 }] }],
};
const meshInput = {
  customer: { name: "Synthetic", mobile: "91234567" }, order: { site_address: "1 Fixture Way, Singapore 000001" },
  rooms: [{ type: "Living Room", label: "Living", position: 0, panels: [{ position: 0, width_cm: 120, height_cm: 140, draw: "Single Left" }] }],
};
const actions = [
  { name: "createOrder", run: createOrder, input: curtainInput, line: "curtain", draft: false },
  { name: "createOrderDraft", run: createOrderDraft, input: curtainInput, line: "curtain", draft: true },
  { name: "createMeshOrder", run: createMeshOrder, input: meshInput, line: "mesh", draft: false },
  { name: "createMeshOrderDraft", run: createMeshOrderDraft, input: meshInput, line: "mesh", draft: true },
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.inserts = [];
  let n = 0;
  const trx = {
    deleteFrom: () => ({ where: () => ({ execute: async () => [] }) }),
    insertInto: (table: string) => {
      const query = {
        values: (values: Record<string, unknown>) => { mocks.inserts.push({ table, values }); return query; },
        returning: () => query,
        execute: async () => [],
        executeTakeFirstOrThrow: async () => ({ id: table === "orders" ? "order-new" : `${table}-${n++}` }),
      };
      return query;
    },
  };
  mocks.transaction.mockReturnValue({ execute: async (fn: (tx: typeof trx) => unknown) => fn(trx) });
  mocks.redirect.mockImplementation(() => { throw new Error("NEXT_REDIRECT"); });
  mocks.findSubmittedJob.mockResolvedValue(null);
  mocks.resolveJobLead.mockResolvedValue("lead-1");
  mocks.isSubmissionKeyConflict.mockReturnValue(false);
  mocks.loadJobRoomIds.mockResolvedValue({ roomIds: ["room-first"], windowIds: [["window-first"]] });
});

describe.each(actions)("$name", ({ run, input, line, draft }) => {
  it("returns the first job for a repeated submission key without creating another", async () => {
    mocks.findSubmittedJob.mockResolvedValue("order-first");
    const result = await run({ ...input, submission_key: KEY }, true);
    expect(result).toMatchObject({ orderId: "order-first", roomIds: ["room-first"] });
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.findSubmittedJob).toHaveBeenCalledWith(expect.anything(), KEY);
  });

  it("stores the key and the resolved lead on the new job", async () => {
    await run({ ...input, submission_key: KEY, enquiry_choice: "add", lead_source: "Referral", confirm_same_line: true }, true);
    expect(mocks.resolveJobLead).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      customerId: "customer", leadId: null, userId: "operator", enquiryChoice: "add", leadSource: "Referral",
      productLine: line, confirmSameLine: true, ...(draft ? { isDraft: true } : {}),
    }));
    const order = mocks.inserts.find((insert) => insert.table === "orders");
    expect(order?.values).toMatchObject({ lead_id: "lead-1", submission_key: KEY });
  });

  it("returns an entry refusal (Reopen / Add-or-New / same line) instead of throwing", async () => {
    mocks.resolveJobLead.mockRejectedValue(new EntryRefusalError("Reopen it to start a new enquiry.", {
      kind: "reopen", leadId: "lead-1", leadRef: "MN-1", customerName: "Synthetic", stage: "Lost",
    }));
    expect(await run({ ...input, submission_key: KEY }, true)).toEqual({
      refused: true, error: "Reopen it to start a new enquiry.", collision: null,
      entry: { kind: "reopen", leadId: "lead-1", leadRef: "MN-1", customerName: "Synthetic", stage: "Lost" },
    });
  });

  it("answers a concurrent repeat (unique key violation) with the first job", async () => {
    mocks.resolveJobLead.mockRejectedValue(new Error("duplicate key value violates unique constraint \"orders_submission_key_unique\""));
    mocks.isSubmissionKeyConflict.mockReturnValue(true);
    mocks.findSubmittedJob.mockResolvedValueOnce(null).mockResolvedValueOnce("order-first");
    expect(await run({ ...input, submission_key: KEY }, true)).toMatchObject({ orderId: "order-first" });
  });

  it("returns a raced one-live-lead unique violation as a form refusal", async () => {
    mocks.resolveJobLead.mockRejectedValue(Object.assign(new Error("duplicate key"), {
      code: "23505",
      constraint: "leads_one_live_per_customer_idx",
    }));
    expect(await run({ ...input, submission_key: KEY }, true)).toEqual({
      refused: true,
      error: "This customer already has an open lead. Reload the page and open it instead.",
      collision: null,
    });
  });
});
