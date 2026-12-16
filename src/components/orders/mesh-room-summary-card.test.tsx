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

import { MESH_BLIND_CHOICES } from "@/lib/orders/mesh-blind-choices";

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

function renderSummary(
  panels: MeshPanelSummary[],
  showRuleNotices?: boolean,
  stackTablesOnMobile = false,
): string {
  return renderToStaticMarkup(
    <MeshRoomSummaryCard
      label="Living Room"
      type="Living Room"
      panels={panels}
      photos={[]}
      showRuleNotices={showRuleNotices}
      stackTablesOnMobile={stackTablesOnMobile}
    />,
  );
}

const textOf = (html: string) =>
  html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const missingPoInput = "Not set — needed before manufacture";

function expectMobileLabel(html: string, label: string): void {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  expect(html).toMatch(
    new RegExp(`<span class="[^"]*md:hidden[^"]*">${escaped}</span>`),
  );
}

describe("MeshRoomSummaryCard Phase 19 PO inputs", () => {
  it("keeps a legacy mesh card byte-identical even when stale input values are present", () => {
    const bare = renderSummary([panel()]);
    const legacy = renderSummary([
      panel({
        mesh_po_enabled: false,
        top_track_install: "front",
        bottom_track_install: "downward",
        top_track_concrete: true,
        has_support_frame: true,
        frame_top_install: "upward",
        track_width: "narrow",
        door_base: "single",
        blind_code: "NF-0107",
        is_inverted: true,
      }),
    ]);
    expect(legacy).toBe(bare);
  });

  it("shows a drilled support-frame panel's applicable inputs read-only", () => {
    const html = renderSummary([
      panel({
        mesh_po_enabled: true,
        category_drill_holes: true,
        category_allows_support_frame: true,
        top_track_install: "front",
        bottom_track_install: "downward",
        top_track_concrete: true,
        bottom_track_concrete: false,
        has_support_frame: true,
        frame_top_install: "upward",
        frame_bottom_install: "downward",
        frame_side_install: "outward",
      }),
    ]);
    const text = textOf(html);
    expect(text).toContain("PO installation inputs");
    expect(text).toContain("Top track installation: Front");
    expect(text).toContain("Bottom track installation: Downward");
    expect(text).toContain("Top track concrete: Yes");
    expect(text).toContain("Bottom track concrete: No");
    expect(text).toContain("Support frame: Yes");
    expect(text).toContain("Top frame installation: Upward");
    expect(text).toContain("Bottom frame installation: Downward");
    expect(text).toContain("Side frame installation: Outward");
    expect(text).not.toContain(missingPoInput);
  });

  it("shows the 2-in-1 track, door, blind and invert choices", () => {
    const html = renderSummary([
      panel({
        mesh_po_enabled: true,
        category_allows_track_choice: true,
        category_allows_door_choice: true,
        category_allows_invert: true,
        category_po_requires_blind_choice: true,
        track_width: "narrow",
        door_base: "single",
        blind_code: "NF-0107",
        is_inverted: true,
      }),
    ]);
    const text = textOf(html);
    expect(text).toContain("Track width: 窄边 thin");
    expect(text).toContain("Door base: 单面 single-sided");
    expect(text).toContain("Blind: 沙色全遮光 NF-0107");
    expect(text).toContain("Blackout");
    expect(text).toContain("Inverted: Yes");
  });

  it("marks exactly the four blackout blind choices and no semi-blackout choice", () => {
    for (const choice of MESH_BLIND_CHOICES.filter((c) => c.blackout)) {
      const text = textOf(renderSummary([
        panel({
          mesh_po_enabled: true,
          category_po_requires_blind_choice: true,
          blind_code: choice.code,
        }),
      ]));
      expect(text).toContain(`Blind: ${choice.labelCn} ${choice.code}`);
      expect(text).toContain("Blackout");
    }

    const sheer = MESH_BLIND_CHOICES.find((c) => !c.blackout)!;
    const text = textOf(renderSummary([
      panel({
        mesh_po_enabled: true,
        category_po_requires_blind_choice: true,
        blind_code: sheer.code,
      }),
    ]));
    expect(text).toContain(`Blind: ${sheer.labelCn} ${sheer.code}`);
    expect(text).not.toContain("Blackout");
  });

  it("uses the manufacture warning only for missing required choices", () => {
    const html = renderSummary([
      panel({
        mesh_po_enabled: true,
        category_drill_holes: true,
        category_allows_support_frame: true,
        top_track_install: null,
        bottom_track_install: null,
        has_support_frame: null,
      }),
    ]);
    expect(html.match(new RegExp(missingPoInput, "g"))).toHaveLength(3);
  });

  it("warns for each missing conditional frame direction when the frame is Yes", () => {
    const html = renderSummary([
      panel({
        mesh_po_enabled: true,
        category_drill_holes: true,
        category_allows_support_frame: true,
        top_track_install: null,
        bottom_track_install: null,
        has_support_frame: true,
        frame_top_install: null,
        frame_bottom_install: null,
        frame_side_install: null,
      }),
    ]);
    expect(html.match(new RegExp(missingPoInput, "g"))).toHaveLength(5);
  });

  it("warns for missing track, door and blind choices without demanding invert", () => {
    const html = renderSummary([
      panel({
        mesh_po_enabled: true,
        category_allows_track_choice: true,
        category_allows_door_choice: true,
        category_allows_invert: true,
        category_po_requires_blind_choice: true,
        track_width: null,
        door_base: null,
        blind_code: null,
        is_inverted: null,
      }),
    ]);
    expect(html.match(new RegExp(missingPoInput, "g"))).toHaveLength(3);
  });

  it("shows optional concrete and invert neutrally without demanding them", () => {
    const html = renderSummary([
      panel({
        mesh_po_enabled: true,
        category_drill_holes: true,
        category_allows_support_frame: true,
        category_allows_invert: true,
        top_track_install: "front",
        bottom_track_install: "front",
        top_track_concrete: null,
        bottom_track_concrete: null,
        has_support_frame: false,
        is_inverted: null,
      }),
    ]);
    const text = textOf(html);
    expect(text).toContain("Top track concrete: —");
    expect(text).toContain("Bottom track concrete: —");
    expect(text).toContain("Inverted: —");
    expect(text).not.toContain(missingPoInput);
  });

  it("warns on a blank category, blank colour, missing draw and unsupported draw", () => {
    const blank = textOf(renderSummary([
      panel({
        mesh_po_enabled: true,
        category_name: null,
        colour_name: null,
        draw: null,
      }),
    ]));
    expect((blank.match(new RegExp(missingPoInput, "g")) ?? [])).toHaveLength(3);

    const unsupported = textOf(renderSummary([
      panel({ mesh_po_enabled: true, draw: "Single Top" }),
    ]));
    expect(unsupported).toContain("Single Top is not supported for a mesh PO");
  });

  it("ignores stale values their category does not allow", () => {
    const html = renderSummary([
      panel({
        mesh_po_enabled: true,
        category_drill_holes: false,
        category_allows_support_frame: false,
        category_allows_track_choice: true,
        category_allows_door_choice: false,
        category_allows_invert: false,
        category_po_requires_blind_choice: false,
        top_track_install: "front",
        bottom_track_install: "downward",
        top_track_concrete: true,
        has_support_frame: true,
        frame_top_install: "upward",
        track_width: "wide",
        door_base: "double",
        blind_code: "NF-0107",
        is_inverted: true,
      }),
    ]);
    const text = textOf(html);
    expect(text).toContain("Track width: 宽边 thick");
    expect(text).not.toContain("Top track installation");
    expect(text).not.toContain("Top track concrete");
    expect(text).not.toContain("Support frame");
    expect(text).not.toContain("Door base");
    expect(text).not.toContain("Blind:");
    expect(text).not.toContain("Inverted");
  });

  it("ignores stale frame directions when the support frame is No", () => {
    const text = textOf(renderSummary([
      panel({
        mesh_po_enabled: true,
        category_drill_holes: true,
        category_allows_support_frame: true,
        top_track_install: "front",
        bottom_track_install: "downward",
        has_support_frame: false,
        frame_top_install: "upward",
        frame_bottom_install: "downward",
        frame_side_install: "outward",
      }),
    ]));
    expect(text).toContain("Support frame: No");
    expect(text).not.toContain("Top frame installation");
    expect(text).not.toContain("Bottom frame installation");
    expect(text).not.toContain("Side frame installation");
  });

  it("hides every CRM-only PO detail and warning from the installer card", () => {
    const html = renderSummary([
      panel({
        mesh_po_enabled: true,
        category_name: null,
        colour_name: null,
        draw: "Single Bottom",
        category_drill_holes: true,
        category_po_requires_blind_choice: true,
        top_track_install: null,
        blind_code: "NF-0107",
      }),
    ], false);
    expect(html).not.toContain("PO installation inputs");
    expect(html).not.toContain("Top track installation");
    expect(html).not.toContain("Blackout");
    expect(html).not.toContain(missingPoInput);
    expect(html).not.toContain("not supported for a mesh PO");
  });
});

describe("MeshRoomSummaryCard — installer mobile stacking", () => {
  it("uses one responsive table whose panels become labelled fields below md", () => {
    const html = renderSummary(
      [
        panel({
          label: "Kitchen window",
          installation_width_cm: 118,
          installation_height_cm: 148,
          installation_overridden: true,
          system: "System 80",
          trackCm: "114",
          dropCm: "145",
          notes: "A very long installation note that must wrap instead of scrolling",
          mesh_po_enabled: true,
          category_drill_holes: true,
          top_track_install: null,
        }),
      ],
      false,
      true,
    );

    expect(html).toContain('class="block w-full text-sm md:table md:min-w-[44rem]"');
    expect(html).toContain("md:table-cell");
    expect(html).toContain("hidden md:table-header-group");
    for (const label of [
      "Panel",
      "Category",
      "Colour",
      "Measured W × H (cm)",
      "Installation W × H (cm)",
      "Area (m²)",
      "Fixing to",
      "Draw",
      "System",
      "Track × drop (cm)",
      "Split (cm)",
      "Notes",
    ]) {
      expectMobileLabel(html, label);
    }

    expect(html.match(/120 × 150/g)).toHaveLength(1);
    expect(html.match(/118 × 148/g)).toHaveLength(1);
    expect(html).toContain("Installation correction — original measurement unchanged");
    expect(html).toContain("A very long installation note that must wrap instead of scrolling");
    expect(html).not.toContain("PO installation inputs");
    expect(html).not.toContain(missingPoInput);
  });

  it("keeps the internal order-page table untouched unless opted in", () => {
    const html = renderSummary([panel()]);
    expect(html).toContain('class="w-full text-sm min-w-[44rem]"');
    expect(html).not.toContain("md:table-cell");
    expect(html).not.toContain("hidden md:table-header-group");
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
