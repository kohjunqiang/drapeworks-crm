import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const ROOM = "550e8400-e29b-41d4-a716-446655440000";

const state = vi.hoisted(() => ({
  userId: "user-1",
  role: "consultant" as "consultant" | "ops" | "admin",
  // The room's order. Lock status is deliberately absent: room photos are
  // not lock-gated, so the actions never look at it.
  room: null as null | { order_id: string; consultant_id: string; stage?: string },
  photos: new Map<string, { id: string }>(), // storage_path → row
  inserted: [] as { room_id: string; storage_path: string; uploaded_by: string }[],
  deleted: [] as string[],
  nextPhotoId: 1,
  storage: {
    createSignedUploadUrl: vi.fn(async (path: string) => ({
      data: { token: "tok", signedUrl: `https://sign/${path}`, path },
      error: null,
    })),
    list: vi.fn(async () => ({ data: [] as { name: string }[], error: null })),
    remove: vi.fn(async () => ({ error: null })),
  },
}));

// Enforces the allowed-role list like the real guard (which 404s), so a role
// an action does not admit is refused before any lookup.
vi.mock("@/lib/auth/require-role", () => ({
  requireRole: async (allowed: string[]) => {
    if (!allowed.includes(state.role)) throw new Error("NEXT_NOT_FOUND");
    return { user: { id: state.userId }, profile: { role: state.role } };
  },
}));

vi.mock("@/lib/db/kysely", () => ({
  db: {
    selectFrom(table: string) {
      const wheres: Record<string, unknown> = {};
      const q: Record<string, unknown> = {};
      q.innerJoin = () => q;
      q.select = () => q;
      q.where = (column: string, _op: string, value: unknown) => {
        wheres[column] = value;
        return q;
      };
      q.executeTakeFirst = async () => {
        if (table === "rooms") return state.room ?? undefined;
        if (table === "room_photos") {
          if (wheres.storage_path != null) {
            return state.photos.get(wheres.storage_path as string);
          }
          const id = wheres["room_photos.id"];
          const entry = [...state.photos].find(([, row]) => row.id === id);
          if (!entry) return undefined;
          // The join result shape deleteRoomPhoto selects.
          return {
            id: entry[1].id,
            storage_path: entry[0],
            order_id: state.room?.order_id,
            consultant_id: state.room?.consultant_id,
          };
        }
        return undefined;
      };
      return q;
    },
    insertInto() {
      const q: Record<string, unknown> = {};
      let values: { room_id: string; storage_path: string; uploaded_by: string } | null = null;
      q.values = (v: typeof values) => {
        values = v;
        return q;
      };
      q.returning = () => q;
      q.executeTakeFirstOrThrow = async () => {
        if (!values) throw new Error("no values");
        const id = `photo-${state.nextPhotoId++}`;
        state.photos.set(values.storage_path, { id });
        state.inserted.push(values);
        return { id };
      };
      return q;
    },
    deleteFrom() {
      const q: Record<string, unknown> = {};
      q.where = (_column: string, _op: string, value: string) => {
        state.deleted.push(value);
        return q;
      };
      q.execute = async () => [];
      return q;
    },
  },
}));

vi.mock("@/lib/supabase/admin", () => ({
  adminClient: () => ({ storage: { from: () => state.storage } }),
}));
vi.mock("@/lib/errors", () => ({
  userMessage: (_e: unknown, fallback: string) => fallback,
}));

import {
  cleanupOrphanUpload,
  confirmRoomPhotoUpload,
  deleteRoomPhoto,
  requestRoomPhotoUpload,
} from "./photos";

const goodPath = `orders/order-1/rooms/${ROOM}/file-1.jpg`;

const request = () =>
  requestRoomPhotoUpload({
    roomId: ROOM,
    mime: "image/jpeg",
    sizeBytes: 120_000,
    originalName: "site.jpg",
  });

const confirm = () =>
  confirmRoomPhotoUpload({
    roomId: ROOM,
    path: goodPath,
    mime: "image/jpeg",
    sizeBytes: 120_000,
    originalName: "site.jpg",
  });

function as(role: "consultant" | "ops" | "admin", userId: string) {
  state.role = role;
  state.userId = userId;
}

beforeEach(() => {
  as("consultant", "owner");
  state.room = { order_id: "order-1", consultant_id: "owner", stage: "order" };
  state.photos = new Map();
  state.inserted = [];
  state.deleted = [];
  state.nextPhotoId = 1;
  vi.clearAllMocks();
  state.storage.createSignedUploadUrl.mockImplementation(async (path: string) => ({
    data: { token: "tok", signedUrl: `https://sign/${path}`, path },
    error: null,
  }));
  state.storage.list.mockResolvedValue({ data: [{ name: "file-1.jpg" }], error: null });
  state.storage.remove.mockResolvedValue({ error: null });
});

describe("adding room photos", () => {
  // Phase 18 §C: a quote's rooms do not exist for ops.
  it.each(["quote", "declined"])("refuses ops on a %s job as an unknown room", async (stage) => {
    as("ops", "ops-1");
    state.room = { order_id: "order-1", consultant_id: "owner", stage };
    await expect(request()).rejects.toThrow("Room not found");
    await expect(confirm()).rejects.toThrow("Room not found");
    expect(state.storage.createSignedUploadUrl).not.toHaveBeenCalled();
    expect(state.inserted).toHaveLength(0);
  });

  it("still lets the owning consultant add photos to a quote", async () => {
    state.room = { order_id: "order-1", consultant_id: "owner", stage: "quote" };
    await expect(request()).resolves.toMatchObject({ path: expect.stringContaining("orders/order-1/") });
  });

  it.each([
    ["the order's consultant", "consultant", "owner"],
    ["an admin", "admin", "admin-1"],
    ["ops, on any order", "ops", "ops-1"],
  ] as const)("lets %s request and confirm an upload", async (_who, role, userId) => {
    as(role, userId);
    const res = await request();
    expect(res.path).toMatch(new RegExp(`^orders/order-1/rooms/${ROOM}/.+\\.jpg$`));

    const confirmed = await confirm();
    expect(confirmed.photoId).toBe("photo-1");
    expect(state.inserted).toEqual([
      expect.objectContaining({ room_id: ROOM, storage_path: goodPath, uploaded_by: userId }),
    ]);
  });

  it("refuses a consultant who does not own the order", async () => {
    as("consultant", "someone-else");
    await expect(request()).rejects.toThrow("Forbidden");
    await expect(confirm()).rejects.toThrow("Forbidden");
    expect(state.storage.createSignedUploadUrl).not.toHaveBeenCalled();
    expect(state.inserted).toHaveLength(0);
  });

  it("rejects an unknown room and an upload path outside the room's folder", async () => {
    as("ops", "ops-1");
    await expect(
      confirmRoomPhotoUpload({
        roomId: ROOM,
        path: "orders/order-2/rooms/other/file-1.jpg",
        mime: "image/jpeg",
        sizeBytes: 1,
        originalName: "x.jpg",
      }),
    ).rejects.toThrow("Upload path does not match room");
    state.room = null;
    await expect(request()).rejects.toThrow("Room not found");
  });
});

describe("deleting room photos", () => {
  beforeEach(() => {
    state.photos.set(goodPath, { id: "photo-1" });
  });

  it("lets the order's consultant and an admin delete", async () => {
    await deleteRoomPhoto("photo-1");
    expect(state.storage.remove).toHaveBeenCalledWith([goodPath]);

    as("admin", "admin-1");
    state.storage.remove.mockClear();
    await deleteRoomPhoto("photo-1");
    expect(state.storage.remove).toHaveBeenCalledWith([goodPath]);
  });

  it("refuses ops, who may add but never delete", async () => {
    as("ops", "ops-1");
    await expect(deleteRoomPhoto("photo-1")).rejects.toThrow();
    expect(state.deleted).toHaveLength(0);
    expect(state.storage.remove).not.toHaveBeenCalled();
  });

  it("refuses a consultant who does not own the order", async () => {
    as("consultant", "someone-else");
    await expect(deleteRoomPhoto("photo-1")).rejects.toThrow("Forbidden");
    expect(state.storage.remove).not.toHaveBeenCalled();
  });
});

describe("cleanupOrphanUpload", () => {
  it("removes an upload that never got confirmed, for ops too", async () => {
    as("ops", "ops-1");
    await cleanupOrphanUpload({ roomId: ROOM, path: goodPath });
    expect(state.storage.remove).toHaveBeenCalledWith([goodPath]);
  });

  it("refuses to remove an object a saved photo row points at", async () => {
    // Otherwise any adder — ops included — could delete a live photo by
    // naming its path, which deleteRoomPhoto forbids them.
    state.photos.set(goodPath, { id: "photo-1" });
    for (const [role, userId] of [["ops", "ops-1"], ["consultant", "owner"], ["admin", "admin-1"]] as const) {
      as(role, userId);
      await expect(
        cleanupOrphanUpload({ roomId: ROOM, path: goodPath }),
      ).rejects.toThrow("already saved to the order");
    }
    expect(state.storage.remove).not.toHaveBeenCalled();
  });

  it("refuses a path outside the room's folder and a consultant who is not the owner", async () => {
    await expect(
      cleanupOrphanUpload({ roomId: ROOM, path: "orders/order-9/rooms/other/file.jpg" }),
    ).rejects.toThrow("Cleanup path does not match room");
    as("consultant", "someone-else");
    await expect(
      cleanupOrphanUpload({ roomId: ROOM, path: goodPath }),
    ).rejects.toThrow("Forbidden");
    expect(state.storage.remove).not.toHaveBeenCalled();
  });
});
