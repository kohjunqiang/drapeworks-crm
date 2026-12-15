import { describe, expect, it } from "vitest";

import {
  meshDrillClauses,
  meshDrillLength,
  type MeshDrillInput,
} from "./mesh-drill";

const CONFIG = { edgeMm: 300, spacingMm: 600 };

function sentence(prefix: string, holes: number, spacing: number, edge = 300): string {
  return `${prefix}：孔数=${holes}个，孔中心间距${spacing}mm，两端第一孔距杆端各${edge}mm`;
}

function input(overrides: Partial<MeshDrillInput> = {}): MeshDrillInput {
  return {
    widthCm: 240,
    heightCm: 130,
    drill: true,
    topTrackInstall: "front",
    bottomTrackInstall: "front",
    supportFrameEligible: false,
    hasSupportFrame: false,
    topFrameInstall: null,
    bottomFrameInstall: null,
    sideFrameInstall: null,
    ...overrides,
  };
}

describe("meshDrillLength", () => {
  it.each([
    [300, 3000, 5, 600],
    [251, 2510, 5, 478],
    [240, 2400, 4, 600],
    [185, 1850, 4, 417],
    [183.5, 1835, 4, 412],
    [179, 1790, 3, 595],
    [130, 1300, 3, 350],
    [120, 1200, 2, 600],
    [100, 1000, 2, 400],
    [60.1, 601, 2, 1],
  ])(
    "uses the frozen §6 table for %s cm",
    (widthCm, lengthMm, holes, spacingMm) => {
      expect(meshDrillLength(widthCm, CONFIG)).toEqual({
        lengthMm,
        holes,
        spacingMm,
      });
    },
  );

  it("refuses a length at or below twice the edge distance", () => {
    expect(meshDrillLength(60, CONFIG)).toBeNull();
    expect(meshDrillLength(59.99, CONFIG)).toBeNull();
  });

  it("keeps spacing at or below the configured maximum at the hole-count boundaries", () => {
    for (const widthCm of [119.9, 120, 179.9, 180]) {
      const result = meshDrillLength(widthCm, CONFIG);
      expect(result).not.toBeNull();
      expect(result!.spacingMm).toBeLessThanOrEqual(CONFIG.spacingMm);
    }
    expect(meshDrillLength(119.9, CONFIG)).toMatchObject({ holes: 2, spacingMm: 599 });
    expect(meshDrillLength(120, CONFIG)).toMatchObject({ holes: 2, spacingMm: 600 });
    expect(meshDrillLength(179.9, CONFIG)).toMatchObject({ holes: 3, spacingMm: 600 });
    expect(meshDrillLength(180, CONFIG)).toMatchObject({ holes: 3, spacingMm: 600 });
  });

  it("rounds a two-decimal centimetre length to millimetres before calculating", () => {
    expect(meshDrillLength(183.45, CONFIG)).toEqual({
      lengthMm: 1835,
      holes: 4,
      spacingMm: 412,
    });
  });

  it("uses the configured edge distance and maximum spacing", () => {
    const config = { edgeMm: 200, spacingMm: 500 };
    expect(meshDrillLength(100, config)).toEqual({
      lengthMm: 1000,
      holes: 3,
      spacingMm: 300,
    });
    expect(meshDrillLength(80, config)).toEqual({
      lengthMm: 800,
      holes: 2,
      spacingMm: 400,
    });
    expect(meshDrillLength(40, config)).toBeNull();
  });
});

describe("meshDrillClauses", () => {
  it("combines front front tracks into one clause", () => {
    expect(meshDrillClauses(input(), CONFIG)).toEqual([
      sentence("上和下轨正面", 4, 600),
    ]);
  });

  it("prints upward front as separate top and bottom clauses", () => {
    expect(
      meshDrillClauses(input({ topTrackInstall: "upward" }), CONFIG),
    ).toEqual([
      sentence("上轨垂直向上", 4, 600),
      sentence("下轨正面", 4, 600),
    ]);
  });

  it("prints front downward as separate top and bottom clauses", () => {
    expect(
      meshDrillClauses(input({ bottomTrackInstall: "downward" }), CONFIG),
    ).toEqual([
      sentence("上轨正面", 4, 600),
      sentence("下轨垂直向下", 4, 600),
    ]);
  });

  it("prints upward downward as separate vertical clauses", () => {
    expect(
      meshDrillClauses(
        input({ topTrackInstall: "upward", bottomTrackInstall: "downward" }),
        CONFIG,
      ),
    ).toEqual([
      sentence("上轨垂直向上", 4, 600),
      sentence("下轨垂直向下", 4, 600),
    ]);
  });

  it("reproduces the §6 AirGuard support-frame example exactly", () => {
    expect(
      meshDrillClauses(
        input({
          supportFrameEligible: true,
          hasSupportFrame: true,
          topFrameInstall: "front",
          bottomFrameInstall: "front",
          sideFrameInstall: "front",
        }),
        CONFIG,
      ),
    ).toEqual([
      sentence("上和下轨正面", 4, 600),
      sentence("上幅框正面", 4, 600),
      sentence("下幅框正面", 4, 600),
      sentence("左右幅框正面", 3, 350),
    ]);
  });

  it("uses every configured frame prefix", () => {
    expect(
      meshDrillClauses(
        input({
          supportFrameEligible: true,
          hasSupportFrame: true,
          topTrackInstall: "upward",
          bottomTrackInstall: "downward",
          topFrameInstall: "upward",
          bottomFrameInstall: "downward",
          sideFrameInstall: "outward",
        }),
        CONFIG,
      ),
    ).toEqual([
      sentence("上轨垂直向上", 4, 600),
      sentence("下轨垂直向下", 4, 600),
      sentence("上幅框垂直向上", 4, 600),
      sentence("下幅框垂直向下", 4, 600),
      sentence("左右幅框向外侧", 3, 350),
    ]);
  });

  it("uses height, not width, for the side frames", () => {
    const clauses = meshDrillClauses(
      input({
        widthCm: 100,
        heightCm: 240,
        supportFrameEligible: true,
        hasSupportFrame: true,
        topFrameInstall: "front",
        bottomFrameInstall: "front",
        sideFrameInstall: "front",
      }),
      CONFIG,
    );

    expect(clauses?.[3]).toBe(sentence("左右幅框正面", 4, 600));
  });

  it("never prints support-frame clauses for a product without frame drilling", () => {
    expect(
      meshDrillClauses(
        input({
          supportFrameEligible: false,
          hasSupportFrame: true,
          topFrameInstall: "upward",
          bottomFrameInstall: "downward",
          sideFrameInstall: "outward",
        }),
        CONFIG,
      ),
    ).toEqual([sentence("上和下轨正面", 4, 600)]);
  });

  it("uses the configured edge distance in the printed sentence", () => {
    expect(
      meshDrillClauses(input({ widthCm: 100 }), { edgeMm: 200, spacingMm: 500 }),
    ).toEqual([sentence("上和下轨正面", 3, 300, 200)]);
  });

  it("prints nothing for a non-drilled product", () => {
    expect(meshDrillClauses(input({ drill: false }), CONFIG)).toEqual([]);
  });

  it("returns null when any drilled length is too short", () => {
    expect(meshDrillClauses(input({ widthCm: 60 }), CONFIG)).toBeNull();
    expect(
      meshDrillClauses(
        input({
          heightCm: 60,
          supportFrameEligible: true,
          hasSupportFrame: true,
          topFrameInstall: "front",
          bottomFrameInstall: "front",
          sideFrameInstall: "front",
        }),
        CONFIG,
      ),
    ).toBeNull();
  });
});
