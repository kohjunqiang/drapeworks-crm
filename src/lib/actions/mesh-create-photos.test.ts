import { beforeEach, expect, it, vi } from "vitest";
import { revalidatePath } from "next/cache";
const mocks = vi.hoisted(() => ({ transaction: vi.fn(), redirect: vi.fn(), clone: vi.fn() }));
vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));
vi.mock("@/lib/auth/require-role", () => ({ requireRole: async () => ({ user: { id: "operator" }, profile: { role: "admin" } }) }));
vi.mock("@/lib/db/kysely", () => ({ db: { transaction: mocks.transaction } }));
vi.mock("@/lib/db/mesh-catalogue", () => ({ loadActiveMeshSystemBands: async () => [], loadMeshDrawRules: async () => ({}) }));
vi.mock("@/lib/orders/mesh-system", () => ({ meshSystemProblems: () => [] }));
// Phase 18 §C entry routing has its own tests; these cover photo-id returns.
vi.mock("@/lib/orders/entry", () => ({ resolveJobLead: async () => "lead-1", findSubmittedJob: async () => null, isSubmissionKeyConflict: () => false, loadJobRoomIds: vi.fn() }));
vi.mock("@/lib/actions/order-customer", () => ({ resolveOrderCustomer: async () => ({ customerId: "customer", appointmentId: null, leadId: null, resyncAppointmentIds: [] }), completeAppointmentForOrder: vi.fn(), updateOrderCustomerIdentity: vi.fn() }));
vi.mock("@/lib/actions/order-shared", () => ({ SEQ_PLACEHOLDERS: {}, orderMetaColumns: () => ({}), stampQuoteBaseline: vi.fn(), cloneTemplateRoomPhotos: mocks.clone, sweepPhotoStorage: vi.fn(), collectOrphanPhotoPaths: vi.fn(), deleteDroppedRooms: vi.fn() }));
import { createMeshOrder, createMeshOrderDraft } from "./mesh-orders";
const input = {
  customer: { name: "Test", mobile: "91234567" }, order: { site_address: "12 Lynwood Grove, Singapore 358172" },
  rooms: ["Living", "Bedroom"].map((label, position) => ({ type: "Living Room", label, position, panels: [{ position: 0, width_cm: 120.25, height_cm: 140.5, draw: "Single Left" }] })),
};
beforeEach(() => {
  vi.clearAllMocks();
  let room = 0;
  const trx = { insertInto: (table: string) => {
    const query = { values: () => query, returning: () => query, execute: async () => [], executeTakeFirstOrThrow: async () => ({ id: table === "rooms" ? `room-${room++}` : "order-1" }) };
    return query;
  } };
  mocks.transaction.mockReturnValue({ execute: async (fn: (tx: typeof trx) => unknown) => fn(trx) });
  mocks.redirect.mockImplementation(() => { throw new Error("NEXT_REDIRECT"); });
});
it.each([createMeshOrder, createMeshOrderDraft])("returns committed room IDs in form order for photo uploads", async (create) => {
  expect(await create(input, true)).toEqual({ orderId: "order-1", roomIds: ["room-0", "room-1"] });
  expect(mocks.redirect).not.toHaveBeenCalled();
  expect(revalidatePath).toHaveBeenCalledWith("/orders");
});
it.each([createMeshOrder, createMeshOrderDraft])("preserves default redirect for callers without pending photos", async (create) => {
  await expect(create(input)).rejects.toThrow("NEXT_REDIRECT");
  expect(mocks.redirect).toHaveBeenCalledWith("/orders/order-1");
  expect(revalidatePath).toHaveBeenCalledWith("/orders");
});
it.each([createMeshOrder, createMeshOrderDraft])("does not report a refreshed list when creation rolls back", async (create) => {
  mocks.transaction.mockReturnValue({ execute: async () => { throw new Error("save failed"); } });
  await expect(create(input, true)).rejects.toThrow("save failed");
  expect(revalidatePath).not.toHaveBeenCalled();
  expect(mocks.redirect).not.toHaveBeenCalled();
});
