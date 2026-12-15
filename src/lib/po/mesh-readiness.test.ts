import { describe, expect, it } from "vitest";

import type { PoRoom, PoRoomLabel } from "./build";
import {
  meshPoReadiness,
  type MeshPoCategoryConfig,
  type MeshPoColourConfig,
  type MeshPoReadinessContext,
  type MeshPoReadinessPanel,
  type MeshPoReadinessProblem,
} from "./mesh-readiness";

const AIRGUARD: MeshPoCategoryConfig = {
  id: "air",
  name: "AirGuard",
  vendorId: "vendor-a",
  poProductLabel: "AirGuard",
  poModelCode: "YX25",
  poMeshTypeCn: "PET 宠物",
  poBlindsCn: "N/A",
  requiresBlindChoice: false,
  poTrackCn: "上下轨",
  poDoorCn: "N/A",
  drill: true,
  supportFrameInput: true,
  trackInput: false,
  doorInput: false,
};

const HOMEGUARD: MeshPoCategoryConfig = {
  ...AIRGUARD,
  id: "home",
  name: "HomeGuard",
  poProductLabel: "HomeGuard",
  poModelCode: "纱门66",
  poTrackCn: "上下轨",
  poDoorCn: "配纱门下轨",
  supportFrameInput: false,
};

const MAXGUARD: MeshPoCategoryConfig = {
  ...AIRGUARD,
  id: "max",
  name: "MaxGuard",
  poProductLabel: "MaxGuard",
  poModelCode: "HM6812FW",
  poMeshTypeCn: "GDF强力丝",
  poTrackCn: "窄边",
  poDoorCn: null,
  drill: false,
  supportFrameInput: false,
  doorInput: true,
};

const TWO_IN_ONE: MeshPoCategoryConfig = {
  ...MAXGUARD,
  id: "two",
  name: "MaxGuard 2-in-1 MeshBlind",
  poProductLabel: "MaxGuard 2-in-1",
  poModelCode: "HM7812FZ",
  poBlindsCn: "TBD",
  requiresBlindChoice: true,
  poTrackCn: null,
  trackInput: true,
  doorInput: true,
};

const WHITE: MeshPoColourConfig = {
  id: "white",
  name: "White",
  labelCn: "肌肤白 White",
};

const ROOMS: readonly PoRoom[] = [
  { id: "r1", type: "Bedroom", position: 0, label: "Bedroom 1" },
];
const ROOM_LABELS: ReadonlyMap<string, PoRoomLabel> = new Map([
  ["Bedroom", { nameCn: "次卧", code: "BR" }],
]);

function panel(overrides: Partial<MeshPoReadinessPanel> = {}): MeshPoReadinessPanel {
  return {
    id: "p1",
    displayLabel: "Bedroom 1 panel 1",
    roomId: "r1",
    position: 0,
    draw: "Double",
    categoryId: AIRGUARD.id,
    colourId: WHITE.id,
    category: AIRGUARD,
    colour: WHITE,
    mfgWidthCm: 240,
    mfgHeightCm: 130,
    splitLeftCm: null,
    splitRightCm: null,
    hasInsetHorizontal: false,
    hasInsetVertical: false,
    topTrackInstall: "front",
    bottomTrackInstall: "front",
    hasSupportFrame: false,
    topFrameInstall: null,
    bottomFrameInstall: null,
    sideFrameInstall: null,
    blindCode: null,
    trackWidth: null,
    doorBase: null,
    ...overrides,
  };
}

function context(overrides: Partial<MeshPoReadinessContext> = {}): MeshPoReadinessContext {
  return {
    rooms: ROOMS,
    roomLabels: ROOM_LABELS,
    drillEdgeMm: 300,
    ...overrides,
  };
}

function codes(problems: readonly MeshPoReadinessProblem[]): string[] {
  return problems.map((problem) => problem.code);
}

describe("meshPoReadiness — valid panels", () => {
  it("accepts a complete drilled AirGuard panel without a support frame", () => {
    expect(meshPoReadiness(panel(), context())).toEqual([]);
  });

  it("accepts a complete drilled AirGuard panel with a support frame", () => {
    expect(
      meshPoReadiness(
        panel({
          hasSupportFrame: true,
          topFrameInstall: "upward",
          bottomFrameInstall: "front",
          sideFrameInstall: "outward",
        }),
        context(),
      ),
    ).toEqual([]);
  });

  it("accepts a complete non-drilled choice product", () => {
    expect(
      meshPoReadiness(
        panel({
          categoryId: TWO_IN_ONE.id,
          category: TWO_IN_ONE,
          topTrackInstall: null,
          bottomTrackInstall: null,
          hasSupportFrame: null,
          blindCode: "LV03-0101",
          trackWidth: "wide",
          doorBase: "single",
        }),
        context(),
      ),
    ).toEqual([]);
  });
});

describe("meshPoReadiness — §8 A panel inputs", () => {
  it("names the panel and group A when draw is missing", () => {
    const problems = meshPoReadiness(panel({ draw: null }), context());

    expect(codes(problems)).toEqual(["missing-draw"]);
    expect(problems[0]).toMatchObject({
      group: "A",
      panelId: "p1",
      panelLabel: "Bedroom 1 panel 1",
    });
    expect(problems[0].message).toContain("Bedroom 1 panel 1");
    expect(problems[0].message).not.toContain("Fix it on the order");
  });

  it.each(["Single Top", "Single Bottom"] as const)("rejects unsupported draw %s", (draw) => {
    const problems = meshPoReadiness(panel({ draw }), context());

    expect(codes(problems)).toEqual(["unsupported-draw"]);
    expect(problems[0].group).toBe("A");
  });

  it("distinguishes no selected category from missing category configuration", () => {
    const noCategory = meshPoReadiness(
      panel({ categoryId: null, category: null }),
      context(),
    );
    expect(codes(noCategory)).toContain("missing-category");
    expect(codes(noCategory)).not.toContain("category-missing-po-config");
    expect(noCategory.find((p) => p.code === "missing-category")?.group).toBe("A");

    const missingConfig = meshPoReadiness(
      panel({
        category: { ...AIRGUARD, poProductLabel: null },
      }),
      context(),
    );
    expect(codes(missingConfig)).toContain("category-missing-po-config");
    expect(codes(missingConfig)).not.toContain("missing-category");
    expect(missingConfig.find((p) => p.code === "category-missing-po-config")?.group).toBe("B");
  });

  it("distinguishes no selected colour from a colour missing its Chinese PO label", () => {
    const noColour = meshPoReadiness(
      panel({ colourId: null, colour: null }),
      context(),
    );
    expect(codes(noColour)).toContain("missing-colour");
    expect(codes(noColour)).not.toContain("colour-missing-label");
    expect(noColour.find((p) => p.code === "missing-colour")?.group).toBe("A");

    const missingLabel = meshPoReadiness(
      panel({ colour: { ...WHITE, labelCn: null } }),
      context(),
    );
    expect(codes(missingLabel)).toContain("colour-missing-label");
    expect(codes(missingLabel)).not.toContain("missing-colour");
    expect(missingLabel.find((p) => p.code === "colour-missing-label")?.group).toBe("B");
  });

  it("requires both track installation directions on a drilled product", () => {
    const problems = meshPoReadiness(
      panel({ topTrackInstall: null, bottomTrackInstall: null }),
      context(),
    );

    expect(codes(problems)).toEqual([
      "missing-top-track-install",
      "missing-bottom-track-install",
    ]);
    expect(problems.every((problem) => problem.group === "A")).toBe(true);
  });

  it("does not require track installation on a non-drilled product", () => {
    expect(
      meshPoReadiness(
        panel({
          categoryId: MAXGUARD.id,
          category: MAXGUARD,
          topTrackInstall: null,
          bottomTrackInstall: null,
          hasSupportFrame: null,
          doorBase: "double",
        }),
        context(),
      ),
    ).toEqual([]);
  });

  it("requires the AirGuard support-frame yes/no input", () => {
    const problems = meshPoReadiness(
      panel({ hasSupportFrame: null }),
      context(),
    );

    expect(codes(problems)).toEqual(["missing-support-frame"]);
    expect(problems[0].group).toBe("A");
  });

  it.each([
    ["topFrameInstall", "missing-top-frame-install"],
    ["bottomFrameInstall", "missing-bottom-frame-install"],
    ["sideFrameInstall", "missing-side-frame-install"],
  ] as const)("requires %s when the support frame is present", (field, code) => {
    const problems = meshPoReadiness(
      panel({
        hasSupportFrame: true,
        topFrameInstall: "front",
        bottomFrameInstall: "front",
        sideFrameInstall: "front",
        [field]: null,
      }),
      context(),
    );

    expect(codes(problems)).toEqual([code]);
    expect(problems[0].group).toBe("A");
  });

  it("does not require frame directions when the support frame is No or unsupported", () => {
    expect(meshPoReadiness(panel({ hasSupportFrame: false }), context())).toEqual([]);
    expect(
      meshPoReadiness(
        panel({
          categoryId: HOMEGUARD.id,
          category: HOMEGUARD,
          hasSupportFrame: null,
        }),
        context(),
      ),
    ).toEqual([]);
  });

  it("requires track_width only on a track-choice product", () => {
    const missing = meshPoReadiness(
      panel({
        categoryId: TWO_IN_ONE.id,
        category: TWO_IN_ONE,
        topTrackInstall: null,
        bottomTrackInstall: null,
        hasSupportFrame: null,
        blindCode: "NF-0107",
        trackWidth: null,
        doorBase: "single",
      }),
      context(),
    );
    expect(codes(missing)).toEqual(["missing-track-width"]);

    expect(
      meshPoReadiness(
        panel({ trackWidth: null, doorBase: null }),
        context(),
      ),
    ).toEqual([]);
  });

  it.each([
    ["missing", null, "missing-blind-choice"],
    ["invalid", "not-a-factory-code", "invalid-blind-choice"],
  ] as const)("reports a %s blind choice as a group A panel input", (_state, blindCode, code) => {
    const problems = meshPoReadiness(
      panel({
        categoryId: TWO_IN_ONE.id,
        category: TWO_IN_ONE,
        topTrackInstall: null,
        bottomTrackInstall: null,
        hasSupportFrame: null,
        blindCode,
        trackWidth: "narrow",
        doorBase: "double",
      }),
      context(),
    );

    expect(codes(problems)).toEqual([code]);
    expect(problems[0].group).toBe("A");
  });

  it("ignores a stale blind choice on a product that does not require one", () => {
    expect(meshPoReadiness(panel({ blindCode: "STALE" }), context())).toEqual([]);
  });

  it("requires door_base only on a door-choice product", () => {
    const missing = meshPoReadiness(
      panel({
        categoryId: MAXGUARD.id,
        category: MAXGUARD,
        topTrackInstall: null,
        bottomTrackInstall: null,
        hasSupportFrame: null,
        doorBase: null,
      }),
      context(),
    );
    expect(codes(missing)).toEqual(["missing-door-base"]);

    expect(meshPoReadiness(panel({ doorBase: null }), context())).toEqual([]);
  });

  it("rejects a drilled width at or below twice the edge distance", () => {
    for (const widthCm of [59.99, 60]) {
      const problems = meshPoReadiness(panel({ mfgWidthCm: widthCm }), context());
      expect(codes(problems)).toContain("drill-width-too-short");
      expect(problems.find((p) => p.code === "drill-width-too-short")?.message).toContain(
        "measurement needs checking",
      );
    }
    expect(meshPoReadiness(panel({ mfgWidthCm: 60.1 }), context())).toEqual([]);
  });

  it("checks the side-frame height only when the support frame is drilled", () => {
    const withFrame = meshPoReadiness(
      panel({
        mfgHeightCm: 60,
        hasSupportFrame: true,
        topFrameInstall: "front",
        bottomFrameInstall: "front",
        sideFrameInstall: "front",
      }),
      context(),
    );
    expect(codes(withFrame)).toContain("drill-height-too-short");

    expect(meshPoReadiness(panel({ mfgHeightCm: 60 }), context())).toEqual([]);
  });

  it("uses manufacturing dimensions, never measured dimensions, for the length check", () => {
    const measuredLooksUsable = panel({
      mfgWidthCm: 60,
      widthCm: 240,
    });
    expect(codes(meshPoReadiness(measuredLooksUsable, context()))).toContain(
      "drill-width-too-short",
    );

    const measuredLooksShort = panel({
      mfgWidthCm: 240,
      widthCm: 10,
    });
    expect(meshPoReadiness(measuredLooksShort, context())).toEqual([]);
  });
});

describe("meshPoReadiness — §8 B configuration", () => {
  it("reports a category missing either PO product label or model code", () => {
    for (const category of [
      { ...AIRGUARD, poProductLabel: null },
      { ...AIRGUARD, poModelCode: null },
    ]) {
      const problems = meshPoReadiness(panel({ category }), context());
      expect(codes(problems)).toContain("category-missing-po-config");
      expect(problems.find((p) => p.code === "category-missing-po-config")).toMatchObject({
        group: "B",
        panelId: "p1",
      });
    }
  });

  it.each([
    ["mesh type", { ...AIRGUARD, poMeshTypeCn: null }],
    ["blinds", { ...AIRGUARD, poBlindsCn: null }],
    ["track type", { ...AIRGUARD, poTrackCn: null }],
    ["door base", { ...AIRGUARD, poDoorCn: null }],
  ] as const)("reports a null printable %s as group B category configuration", (part, category) => {
    const problems = meshPoReadiness(panel({ category }), context());

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      group: "B",
      code: "category-missing-po-config",
      panelId: "p1",
      panelLabel: "Bedroom 1 panel 1",
    });
    expect(problems[0].message).toContain(part);
  });

  it.each(["TBD", null] as const)("ignores category blinds value %s when a panel choice is required", (poBlindsCn) => {
    expect(
      meshPoReadiness(
        panel({
          categoryId: TWO_IN_ONE.id,
          category: { ...TWO_IN_ONE, poBlindsCn },
          topTrackInstall: null,
          bottomTrackInstall: null,
          hasSupportFrame: null,
          blindCode: "LV03-0105",
          trackWidth: "narrow",
          doorBase: "double",
        }),
        context(),
      ),
    ).toEqual([]);
  });

  it("reports a room type with no Chinese procurement name", () => {
    const problems = meshPoReadiness(
      panel(),
      context({
        roomLabels: new Map([["Bedroom", { nameCn: null, code: "BR" }]]),
      }),
    );

    expect(codes(problems)).toContain("room-missing-label");
    expect(problems.find((p) => p.code === "room-missing-label")?.group).toBe("B");
  });

  it("reports a missing room-label row as the same configuration gap", () => {
    const problems = meshPoReadiness(
      panel(),
      context({ roomLabels: new Map() }),
    );

    expect(codes(problems)).toContain("room-missing-label");
  });

  it("surfaces order-wide room numbering problems as group B panel problems", () => {
    const rooms: PoRoom[] = [
      { id: "r1", type: "Bedroom", position: 0, label: "Bedroom 2" },
      { id: "r2", type: "Bedroom", position: 1, label: "Bedroom 2" },
    ];
    const problems = meshPoReadiness(panel(), context({ rooms }));

    expect(codes(problems)).toContain("room-numbering-problem");
    const numbering = problems.find((p) => p.code === "room-numbering-problem");
    expect(numbering).toMatchObject({ group: "B", panelId: "p1" });
    expect(numbering?.message).toContain("Bedroom 2");
  });
});
