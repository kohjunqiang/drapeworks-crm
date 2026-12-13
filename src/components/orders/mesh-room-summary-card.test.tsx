import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// OrderRoomPhotos is a client component wired to the photo server actions;
// rendering it to markup needs neither, so both are stubbed.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("@/lib/actions/photos", () => ({
  cleanupOrphanUpload: vi.fn(),
  confirmRoomPhotoUpload: vi.fn(),
  deleteRoomPhoto: vi.fn(),
  requestRoomPhotoUpload: vi.fn(),
}));
vi.mock("@/lib/actions/window-photos", () => ({
  cleanupOrphanWindowUpload: vi.fn(),
  confirmWindowPhotoUpload: vi.fn(),
  deleteWindowPhoto: vi.fn(),
  requestWindowPhotoUpload: vi.fn(),
}));

import {
  MeshRoomSummaryCard,
  type MeshPanelSummary,
} from "./mesh-room-summary-card";
import { OrderRoomPhotos, PhotoUploader } from "./photo-uploader";

function panel(over: Partial<MeshPanelSummary> = {}): MeshPanelSummary {
  return {
    id: "panel-1",
    position: 0,
    category_name: "HomeGuard",
    colour_name: "White",
    width_cm: 120,
    height_cm: 150,
    has_window: true,
    has_inset_horizontal: false,
    has_inset_vertical: false,
    draw: "Single Left",
    system: null,
    trackCm: null,
    dropCm: null,
    split_left_cm: null,
    split_right_cm: null,
    notes: null,
    ...over,
  };
}

const firstCell = (html: string) =>
  html.split("<tbody")[1].split("<td")[1].split("</td>")[0];

describe("MeshRoomSummaryCard window names", () => {
  it("shows the window name beside the panel number", () => {
    const html = renderToStaticMarkup(
      <MeshRoomSummaryCard
        label="Living Room"
        type="Living Room"
        panels={[panel({ label: "Window 1 (smaller window)" })]}
        photos={[]}
      />,
    );
    const cell = firstCell(html);
    expect(cell).toContain("1");
    expect(cell).toContain("Window 1 (smaller window)");
  });

  it("renders an unnamed panel exactly as the bare number", () => {
    const unnamed = renderToStaticMarkup(
      <MeshRoomSummaryCard
        label="Living Room"
        type="Living Room"
        panels={[panel()]}
        photos={[]}
      />,
    );
    const blank = renderToStaticMarkup(
      <MeshRoomSummaryCard
        label="Living Room"
        type="Living Room"
        panels={[panel({ label: "   " })]}
        photos={[]}
      />,
    );
    expect(firstCell(unnamed)).toBe(' class="px-4 py-2 text-slate-500">1');
    expect(blank).toBe(unnamed);
  });
});

const PHOTO = {
  id: "ph-1",
  signedUrl: "https://signed/ph-1",
  originalName: "site.jpg",
};

function renderWithManager(canDelete: boolean, photos = [PHOTO]): string {
  return renderToStaticMarkup(
    <MeshRoomSummaryCard
      label="Balcony"
      type="Balcony"
      panels={[panel()]}
      photos={photos}
      photoManager={
        <OrderRoomPhotos roomId="room-1" photos={photos} canDelete={canDelete} />
      }
    />,
  );
}

describe("MeshRoomSummaryCard photos", () => {
  it("stays read-only and hides an empty photo section without a manager", () => {
    const html = renderToStaticMarkup(
      <MeshRoomSummaryCard
        label="Balcony"
        type="Balcony"
        panels={[panel()]}
        photos={[]}
      />,
    );
    expect(html).not.toContain("Reference photos");
    expect(html).not.toContain("Add photo");
  });

  it("keeps the read-only enlarge strip when there is no manager (installer page)", () => {
    const html = renderToStaticMarkup(
      <MeshRoomSummaryCard
        label="Balcony"
        type="Balcony"
        panels={[panel()]}
        photos={[PHOTO]}
      />,
    );
    expect(html).toContain('aria-label="View site.jpg"');
    expect(html).not.toContain("Add photo");
    expect(html).not.toContain('aria-label="Remove photo"');
  });

  it("shows the add control even when the room has no photos yet", () => {
    const html = renderWithManager(false, []);
    expect(html).toContain("Reference photos");
    expect(html).toContain("Add photo");
  });

  it("lets photos be enlarged from the order page's photo manager", () => {
    const html = renderWithManager(true);
    expect(html).toContain('title="Click to enlarge"');
    expect(html).toContain('aria-label="View site.jpg"');
    expect(html).toContain("Add photo");
  });

  it("offers delete only when the viewer may delete (not to ops)", () => {
    const owner = renderWithManager(true);
    expect(owner).toContain('aria-label="Remove photo"');

    const ops = renderWithManager(false);
    expect(ops).not.toContain('aria-label="Remove photo"');
    // Ops still add and enlarge.
    expect(ops).toContain("Add photo");
    expect(ops).toContain('aria-label="View site.jpg"');
  });
});

describe("PhotoUploader (edit form)", () => {
  it("is unchanged: plain tiles with delete, no enlarge trigger", () => {
    const html = renderToStaticMarkup(
      <PhotoUploader roomId="room-1" photos={[PHOTO]} />,
    );
    expect(html).toContain('aria-label="Remove photo"');
    expect(html).not.toContain("Click to enlarge");
    expect(html).not.toContain('aria-label="View site.jpg"');
  });
});
