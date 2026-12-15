import { describe, expect, it } from "vitest";

import type {
  PoDelivery,
  PoRoom,
  PoRoomLabel,
  PoSettings,
  PoVendor,
} from "./build";
import {
  buildMeshPos,
  type MeshPoCategoryConfig,
  type MeshPoColourConfig,
  type MeshPoInput,
  type MeshPoLabels,
  type MeshPoPanel,
} from "./mesh-build";
import { meshPoReadiness } from "./mesh-readiness";

const SETTINGS: PoSettings = {
  companyName: "Drapeworks",
  companyUen: "202600000A",
  addressLine1: "1 Curtain Street",
  addressLine2: "Singapore 000001",
  phone: "+65 6000 0000",
  wechat: "drapeworks",
  website: "https://drapeworks.example",
  curtainStyleCn: null,
  heatSettingCn: null,
  floorClearanceCm: null,
};

const VENDOR_A: PoVendor = {
  id: "vendor-a",
  name: "Vendor A",
  nameCn: "供应商A",
  addressCn: "地址A",
  phone: "12345678",
  internalRef: "A",
};
const VENDOR_B: PoVendor = {
  id: "vendor-b",
  name: "Vendor B",
  nameCn: "供应商B",
  addressCn: "地址B",
  phone: "87654321",
  internalRef: "B",
};

const DELIVERY: PoDelivery = {
  airShippingMark: "DW 空",
  warehouseAddressCn: "仓库地址",
  recipientCn: "收货人",
  phone: "13000000000",
};

const LABELS: MeshPoLabels = {
  lock: "双面锁，居中",
  openingDouble: "对开 Double Draw",
  openingSingleLeft: "右锁 Single Left",
  openingSingleRight: "左锁 Single Right",
  windowInsetHorizontal: "框内 Inset Left/Right",
  windowInsetVertical: "框内 Inset Top/Bottom",
  windowOutset: "框外 Outset",
  trackNarrow: "窄边",
  trackWide: "宽边",
  doorSingle: "配纱窗底轨，单面",
  doorDouble: "配纱窗底轨，双面",
  remarksSupportFrame: "带幅框",
  remarksNoSupportFrame: "不带护栏",
};

const DRILL = { edgeMm: 300, spacingMm: 600 };

const AIRGUARD: MeshPoCategoryConfig = {
  id: "air",
  name: "AirGuard",
  vendorId: VENDOR_A.id,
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
  poTrackCn: null,
  poBlindsCn: "TBD",
  requiresBlindChoice: true,
  trackInput: true,
  doorInput: true,
};

const BLACK: MeshPoColourConfig = {
  id: "black",
  name: "Black",
  labelCn: "肌肤黑 Black",
};
const WHITE: MeshPoColourConfig = {
  id: "white",
  name: "White",
  labelCn: "肌肤白 White",
};
const GREY: MeshPoColourConfig = {
  id: "grey",
  name: "Grey",
  labelCn: "金属灰 Grey",
};
const BROWN: MeshPoColourConfig = {
  id: "brown",
  name: "Brown",
  labelCn: "金属咖啡 Bronze",
};

const ROOMS: readonly PoRoom[] = [
  { id: "living", type: "Living Room", position: 0, label: "Living Room" },
  { id: "bedroom", type: "Bedroom", position: 1, label: "Bedroom 1" },
  { id: "master", type: "Master Bedroom", position: 2, label: "Master Bedroom" },
  { id: "balcony", type: "Balcony", position: 3, label: "Balcony" },
];

const ROOM_LABELS: ReadonlyMap<string, PoRoomLabel> = new Map([
  ["Living Room", { nameCn: "客厅", code: "LR" }],
  ["Bedroom", { nameCn: "次卧", code: "BR" }],
  ["Master Bedroom", { nameCn: "主卧", code: "MB" }],
  ["Balcony", { nameCn: "阳台", code: "BAL" }],
]);

function panel(overrides: Partial<MeshPoPanel> = {}): MeshPoPanel {
  return {
    id: "p1",
    displayLabel: "Living Room panel 1",
    roomId: "living",
    position: 0,
    draw: "Double",
    categoryId: AIRGUARD.id,
    colourId: BLACK.id,
    category: AIRGUARD,
    colour: BLACK,
    mfgWidthCm: 240,
    mfgHeightCm: 85,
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

function fixturePanels(): MeshPoPanel[] {
  return [
    panel({
      id: "lr-1",
      displayLabel: "Living Room panel 1",
      roomId: "living",
      position: 0,
      categoryId: AIRGUARD.id,
      category: AIRGUARD,
      colourId: BLACK.id,
      colour: BLACK,
      mfgWidthCm: 240,
      mfgHeightCm: 85,
    }),
    panel({
      id: "lr-2",
      displayLabel: "Living Room panel 2",
      roomId: "living",
      position: 1,
      categoryId: AIRGUARD.id,
      category: AIRGUARD,
      colourId: BLACK.id,
      colour: BLACK,
      mfgWidthCm: 185,
      mfgHeightCm: 130,
      hasInsetHorizontal: true,
      splitLeftCm: 64,
      splitRightCm: 120,
      bottomTrackInstall: "downward",
      hasSupportFrame: true,
      topFrameInstall: "upward",
      bottomFrameInstall: "front",
      sideFrameInstall: "outward",
    }),
    panel({
      id: "br-1",
      displayLabel: "Bedroom 1 panel 1",
      roomId: "bedroom",
      position: 0,
      draw: "Single Left",
      categoryId: HOMEGUARD.id,
      category: HOMEGUARD,
      colourId: WHITE.id,
      colour: WHITE,
      mfgWidthCm: 185,
      mfgHeightCm: 130,
      topTrackInstall: "upward",
      bottomTrackInstall: "front",
      hasSupportFrame: null,
    }),
    panel({
      id: "mb-1",
      displayLabel: "Master Bedroom panel 1",
      roomId: "master",
      position: 0,
      draw: "Single Right",
      categoryId: MAXGUARD.id,
      category: MAXGUARD,
      colourId: GREY.id,
      colour: GREY,
      mfgWidthCm: 251,
      mfgHeightCm: 130,
      hasInsetVertical: true,
      topTrackInstall: null,
      bottomTrackInstall: null,
      hasSupportFrame: null,
      doorBase: "double",
    }),
    panel({
      id: "bal-1",
      displayLabel: "Balcony panel 1",
      roomId: "balcony",
      position: 0,
      categoryId: TWO_IN_ONE.id,
      category: TWO_IN_ONE,
      colourId: BROWN.id,
      colour: BROWN,
      mfgWidthCm: 210,
      mfgHeightCm: 240,
      topTrackInstall: null,
      bottomTrackInstall: null,
      hasSupportFrame: null,
      blindCode: "NF-0107",
      trackWidth: "wide",
      doorBase: "single",
    }),
  ];
}

function input(overrides: Partial<MeshPoInput> = {}): MeshPoInput {
  return {
    settings: SETTINGS,
    poNumber: "10041",
    custRef: "Mesh sample",
    generatedAt: new Date("2026-09-01T02:00:00Z"),
    freightMode: "air",
    delivery: DELIVERY,
    vendors: [VENDOR_A, VENDOR_B],
    roomLabels: ROOM_LABELS,
    rooms: ROOMS,
    labels: LABELS,
    drillConfig: DRILL,
    panels: fixturePanels(),
    notesByDocument: new Map(),
    ...overrides,
  };
}

function drillText(...lines: string[]): string {
  return lines.join("\n");
}

function drill(prefix: string, holes: number, spacing: number): string {
  return `${prefix}：孔数=${holes}个，孔中心间距${spacing}mm，两端第一孔距杆端各300mm`;
}

function singleRow(panelInput: MeshPoPanel, inputOverrides: Partial<MeshPoInput> = {}) {
  const { pos, problems } = buildMeshPos(input({
    panels: [panelInput],
    ...inputOverrides,
  }));
  return { row: pos[0]?.tables[0]?.rows[0], pos, problems };
}

describe("buildMeshPos — frozen golden rows", () => {
  it("rebuilds the sample's sixteen cells for every product exactly", () => {
    const { pos, problems } = buildMeshPos(input());

    expect(problems).toEqual([]);
    expect(pos).toHaveLength(1);
    expect(pos[0].tables).toHaveLength(1);
    expect(pos[0].tables[0].columnSet).toBe("mesh");
    const rows = pos[0].tables[0].rows;
    expect(rows).toHaveLength(5);
    for (const row of rows) expect(Object.keys(row)).toHaveLength(16);

    expect(rows).toEqual([
      {
        room: "LR-客厅-1",
        product: "AirGuard",
        model: "YX25",
        colour: "肌肤黑 Black",
        sqm: "2.04",
        widthM: "2.4",
        heightM: "0.85",
        meshType: "PET 宠物",
        blinds: "N/A",
        track: "上下轨",
        door: "N/A",
        lock: "双面锁，居中",
        opening: "对开 Double Draw",
        windowType: "框外 Outset",
        drillHoles: drillText(drill("上和下轨正面", 4, 600)),
        remarks: "不带护栏",
      },
      {
        room: "LR-客厅-2",
        product: "AirGuard",
        model: "YX25",
        colour: "肌肤黑 Black",
        sqm: "2.405",
        widthM: "1.85",
        heightM: "1.3",
        meshType: "PET 宠物",
        blinds: "N/A",
        track: "上下轨",
        door: "N/A",
        lock: "双面锁，居中",
        opening: "左 64cm；右 121cm",
        windowType: "框内 Inset Left/Right",
        drillHoles: drillText(
          drill("上轨正面", 4, 417),
          drill("下轨垂直向下", 4, 417),
          drill("上幅框垂直向上", 4, 417),
          drill("下幅框正面", 4, 417),
          drill("左右幅框向外侧", 3, 350),
        ),
        remarks: "带幅框",
      },
      {
        room: "BR1-次卧1",
        product: "HomeGuard",
        model: "纱门66",
        colour: "肌肤白 White",
        sqm: "2.405",
        widthM: "1.85",
        heightM: "1.3",
        meshType: "PET 宠物",
        blinds: "N/A",
        track: "上下轨",
        door: "配纱门下轨",
        lock: "双面锁，居中",
        opening: "右锁 Single Left",
        windowType: "框外 Outset",
        drillHoles: drillText(
          drill("上轨垂直向上", 4, 417),
          drill("下轨正面", 4, 417),
        ),
        remarks: "",
      },
      {
        room: "MB-主卧",
        product: "MaxGuard",
        model: "HM6812FW",
        colour: "金属灰 Grey",
        sqm: "3.263",
        widthM: "2.51",
        heightM: "1.3",
        meshType: "GDF强力丝",
        blinds: "N/A",
        track: "窄边",
        door: "配纱窗底轨，双面",
        lock: "双面锁，居中",
        opening: "左锁 Single Right",
        windowType: "框内 Inset Top/Bottom",
        drillHoles: "",
        remarks: "",
      },
      {
        room: "BAL-阳台",
        product: "MaxGuard 2-in-1",
        model: "HM7812FZ",
        colour: "金属咖啡 Bronze",
        sqm: "5.04",
        widthM: "2.1",
        heightM: "2.4",
        meshType: "GDF强力丝",
        blinds: "沙色全遮光 NF-0107",
        track: "宽边",
        door: "配纱窗底轨，单面",
        lock: "双面锁，居中",
        opening: "对开 Double Draw",
        windowType: "框外 Outset",
        drillHoles: "",
        remarks: "",
      },
    ]);
  });

  it("carries the curtain-PO document conventions with no curtain order details", () => {
    const { pos } = buildMeshPos(input());

    expect(pos[0]).toMatchObject({
      category: "mesh",
      settings: SETTINGS,
      vendor: VENDOR_A,
      poNumber: "10041",
      custRef: "Mesh sample",
      dateLabel: "01 September 2026",
      delivery: DELIVERY,
      orderDetails: null,
      notes: null,
    });
  });

  it("prints no air delivery block on a sea order", () => {
    const { pos } = buildMeshPos(input({ freightMode: "sea" }));

    expect(pos[0].delivery).toBeNull();
  });
});

describe("buildMeshPos — sizes", () => {
  it.each([
    [240, 85, "2.4", "0.85", "2.04"],
    [183.5, 130, "1.835", "1.3", "2.3855"],
    [185, 130, "1.85", "1.3", "2.405"],
    [251, 130, "2.51", "1.3", "3.263"],
    [183.45, 129.55, "1.8345", "1.2955", "2.37659475"],
  ])(
    "formats frozen %s × %s cm without trailing zeroes",
    (mfgWidthCm, mfgHeightCm, widthM, heightM, sqm) => {
      const { row, problems } = singleRow(panel({
        categoryId: MAXGUARD.id,
        category: MAXGUARD,
        draw: "Single Right",
        mfgWidthCm,
        mfgHeightCm,
        topTrackInstall: null,
        bottomTrackInstall: null,
        hasSupportFrame: null,
        doorBase: "double",
      }));

      expect(problems).toEqual([]);
      expect(row).toMatchObject({ widthM, heightM, sqm });
    },
  );
});

describe("buildMeshPos — opening", () => {
  function openingFor(overrides: Partial<MeshPoPanel>): string | undefined {
    return singleRow(panel({
      categoryId: MAXGUARD.id,
      category: MAXGUARD,
      topTrackInstall: null,
      bottomTrackInstall: null,
      hasSupportFrame: null,
      doorBase: "double",
      ...overrides,
    })).row?.opening;
  }

  it("prints the four supported opening outputs", () => {
    expect(openingFor({ draw: "Double", splitLeftCm: null, splitRightCm: null })).toBe(
      "对开 Double Draw",
    );
    expect(openingFor({
      draw: "Double",
      mfgWidthCm: 186.5,
      splitLeftCm: 64,
      splitRightCm: 124,
    })).toBe("左 63cm；右 123.5cm");
    expect(openingFor({ draw: "Single Left" })).toBe("右锁 Single Left");
    expect(openingFor({ draw: "Single Right" })).toBe("左锁 Single Right");
  });

  it("prints the generic double label when the scaled leaves are equal", () => {
    expect(openingFor({
      draw: "Double",
      mfgWidthCm: 100,
      splitLeftCm: 50.4,
      splitRightCm: 49.6,
    })).toBe("对开 Double Draw");
  });

  it("trims whole centimetres in an uneven scaled split", () => {
    expect(openingFor({
      draw: "Double",
      mfgWidthCm: 185,
      splitLeftCm: 64,
      splitRightCm: 120,
    })).toBe("左 64cm；右 121cm");
  });
});

describe("buildMeshPos — window type", () => {
  it.each([
    [true, false, "框内 Inset Left/Right"],
    [false, true, "框内 Inset Top/Bottom"],
    [false, false, "框外 Outset"],
    [true, true, "框内 Inset Left/Right；框内 Inset Top/Bottom"],
  ])("horizontal %s vertical %s prints %s", (hasInsetHorizontal, hasInsetVertical, expected) => {
    const { row, problems } = singleRow(panel({
      categoryId: MAXGUARD.id,
      category: MAXGUARD,
      draw: "Single Right",
      topTrackInstall: null,
      bottomTrackInstall: null,
      hasSupportFrame: null,
      doorBase: "double",
      hasInsetHorizontal,
      hasInsetVertical,
    }));

    expect(problems).toEqual([]);
    expect(row?.windowType).toBe(expected);
  });
});

describe("buildMeshPos — room labels", () => {
  it("numbers two distinct rooms of one type order-wide", () => {
    const rooms: PoRoom[] = [
      { id: "living-1", type: "Living Room", position: 0, label: "Living Room" },
      { id: "living-2", type: "Living Room", position: 1, label: "Living Room" },
    ];
    const { pos, problems } = buildMeshPos(input({
      rooms,
      panels: [
        panel({ id: "second", roomId: "living-2" }),
        panel({ id: "first", roomId: "living-1" }),
      ],
    }));

    expect(problems).toEqual([]);
    expect(pos[0].tables[0].rows.map((row) => row.room)).toEqual([
      "LR1-客厅1",
      "LR2-客厅2",
    ]);
  });

  it("appends panel positions inside a numbered room", () => {
    const rooms: PoRoom[] = [
      { id: "living-1", type: "Living Room", position: 0, label: "Living Room" },
      { id: "living-2", type: "Living Room", position: 1, label: "Living Room" },
    ];
    const { pos, problems } = buildMeshPos(input({
      rooms,
      panels: [
        panel({ id: "p2", roomId: "living-1", position: 1 }),
        panel({ id: "p1", roomId: "living-1", position: 0 }),
        panel({ id: "p3", roomId: "living-2", position: 0 }),
      ],
    }));

    expect(problems).toEqual([]);
    expect(pos[0].tables[0].rows.map((row) => row.room)).toEqual([
      "LR1-客厅1-1",
      "LR1-客厅1-2",
      "LR2-客厅2",
    ]);
  });

  it("preserves the explicit number on a lone Bedroom 2", () => {
    const rooms: PoRoom[] = [
      { id: "bedroom", type: "Bedroom", position: 0, label: "Bedroom 2" },
    ];
    const { pos, problems } = buildMeshPos(input({
      rooms,
      panels: [panel({ roomId: "bedroom" })],
    }));

    expect(problems).toEqual([]);
    expect(pos[0].tables[0].rows[0].room).toBe("BR2-次卧2");
  });

  it("omits the number on a lone unnumbered bedroom", () => {
    const rooms: PoRoom[] = [
      { id: "bedroom", type: "Bedroom", position: 0, label: "Guest room" },
    ];
    const { pos, problems } = buildMeshPos(input({
      rooms,
      panels: [panel({ roomId: "bedroom" })],
    }));

    expect(problems).toEqual([]);
    expect(pos[0].tables[0].rows[0].room).toBe("BR-次卧");
  });
});

describe("buildMeshPos — product columns and stale choices", () => {
  it("maps the 2-in-1 blind, track and door choices through the panel and admin labels", () => {
    const { row, problems } = singleRow(panel({
      categoryId: TWO_IN_ONE.id,
      category: TWO_IN_ONE,
      topTrackInstall: null,
      bottomTrackInstall: null,
      hasSupportFrame: null,
      blindCode: "LV03-0101",
      trackWidth: "narrow",
      doorBase: "double",
    }));

    expect(problems).toEqual([]);
    expect(row).toMatchObject({
      track: "窄边",
      door: "配纱窗底轨，双面",
      blinds: "白色半遮光 LV03-0101",
    });
  });

  it.each([
    ["NF-0107", "沙色全遮光 NF-0107"],
    ["LV03-0107", "沙色半遮光 LV03-0107"],
    ["LV03-0101", "白色半遮光 LV03-0101"],
    ["NF-0101", "白色全遮光 NF-0101"],
    ["NF-0105", "灰白全遮光 NF-0105"],
    ["LV03-0105", "灰白半遮光 LV03-0105"],
    ["LV03-0404", "黑色半遮光 LV03-0404"],
    ["NF-0404", "黑色全遮光 NF-0404"],
  ] as const)("prints blind choice %s exactly as %s", (blindCode, expectedBlinds) => {
    const { row, problems } = singleRow(panel({
      categoryId: TWO_IN_ONE.id,
      category: TWO_IN_ONE,
      topTrackInstall: null,
      bottomTrackInstall: null,
      hasSupportFrame: null,
      blindCode,
      trackWidth: "narrow",
      doorBase: "double",
    }));

    expect(problems).toEqual([]);
    expect(row).toMatchObject({ blinds: expectedBlinds });
    expect(Object.keys(row ?? {})).toHaveLength(16);
    expect(row?.blinds).not.toContain("Blackout");
    expect(row?.blinds).not.toContain("TBD");
  });

  it("keeps two different 2-in-1 blind choices on their own rows", () => {
    const twoPanel = (id: string, position: number, blindCode: string) => panel({
      id,
      roomId: "balcony",
      position,
      categoryId: TWO_IN_ONE.id,
      category: TWO_IN_ONE,
      topTrackInstall: null,
      bottomTrackInstall: null,
      hasSupportFrame: null,
      blindCode,
      trackWidth: position === 0 ? "wide" : "narrow",
      doorBase: position === 0 ? "single" : "double",
    });
    const { pos, problems } = buildMeshPos(input({
      panels: [
        twoPanel("two-a", 0, "LV03-0107"),
        twoPanel("two-b", 1, "NF-0404"),
      ],
    }));

    expect(problems).toEqual([]);
    const rows = pos[0]?.tables[0]?.rows ?? [];
    expect(rows.map((row) => row.blinds)).toEqual([
      "沙色半遮光 LV03-0107",
      "黑色全遮光 NF-0404",
    ]);
  });

  it("ignores stale panel choices where the category has fixed values", () => {
    const { row, problems } = singleRow(panel({
      blindCode: "STALE",
      trackWidth: "narrow",
      doorBase: "double",
    }));

    expect(problems).toEqual([]);
    expect(row).toMatchObject({ blinds: "N/A", track: "上下轨", door: "N/A" });
  });

  it("ignores stale support-frame values outside AirGuard", () => {
    const { row, problems } = singleRow(panel({
      categoryId: HOMEGUARD.id,
      category: HOMEGUARD,
      hasSupportFrame: true,
      topFrameInstall: "upward",
      bottomFrameInstall: "downward",
      sideFrameInstall: "outward",
    }));

    expect(problems).toEqual([]);
    expect(row?.drillHoles).not.toContain("幅框");
    expect(row?.remarks).toBe("");
  });

  it("ignores stale drill directions on a non-drilled product", () => {
    const { row, problems } = singleRow(panel({
      categoryId: MAXGUARD.id,
      category: MAXGUARD,
      topTrackInstall: "upward",
      bottomTrackInstall: "downward",
      hasSupportFrame: true,
      doorBase: "single",
    }));

    expect(problems).toEqual([]);
    expect(row?.drillHoles).toBe("");
  });
});

describe("buildMeshPos — vendor grouping", () => {
  it("puts panels from two vendors on two documents", () => {
    const homeAtB: MeshPoCategoryConfig = { ...HOMEGUARD, vendorId: VENDOR_B.id };
    const { pos, problems } = buildMeshPos(input({
      panels: [
        panel({ id: "air", roomId: "living" }),
        panel({
          id: "home",
          roomId: "bedroom",
          categoryId: homeAtB.id,
          category: homeAtB,
          hasSupportFrame: null,
        }),
      ],
    }));

    expect(problems).toEqual([]);
    expect(pos).toHaveLength(2);
    expect(pos.map((doc) => doc.vendor.id)).toEqual([VENDOR_A.id, VENDOR_B.id]);
    expect(pos.every((doc) => doc.category === "mesh")).toBe(true);
  });

  it("keeps different products sharing one vendor on one document", () => {
    const { pos, problems } = buildMeshPos(input({
      panels: [
        panel({ id: "air", roomId: "living" }),
        panel({
          id: "max",
          roomId: "master",
          categoryId: MAXGUARD.id,
          category: MAXGUARD,
          topTrackInstall: null,
          bottomTrackInstall: null,
          hasSupportFrame: null,
          doorBase: "double",
        }),
      ],
    }));

    expect(problems).toEqual([]);
    expect(pos).toHaveLength(1);
    expect(pos[0].tables[0].rows).toHaveLength(2);
  });

  it("numbers rooms across the whole order before splitting by vendor", () => {
    const br2: PoRoom = { id: "br2", type: "Bedroom", position: 0, label: "Bedroom 2" };
    const br1: PoRoom = { id: "br1", type: "Bedroom", position: 1, label: "Bedroom 1" };
    const homeAtB: MeshPoCategoryConfig = { ...HOMEGUARD, vendorId: VENDOR_B.id };
    const { pos, problems } = buildMeshPos(input({
      rooms: [br2, br1],
      panels: [
        panel({ id: "br2-panel", roomId: "br2" }),
        panel({
          id: "br1-panel",
          roomId: "br1",
          categoryId: homeAtB.id,
          category: homeAtB,
          hasSupportFrame: null,
        }),
      ],
    }));

    expect(problems).toEqual([]);
    expect(pos).toHaveLength(2);
    expect(pos[0].tables[0].rows[0].room).toBe("BR2-次卧2");
    expect(pos[1].tables[0].rows[0].room).toBe("BR1-次卧1");
  });

  it("reports a category with no vendor instead of dropping the panel", () => {
    const noVendor: MeshPoCategoryConfig = { ...AIRGUARD, vendorId: null };
    const { pos, problems } = buildMeshPos(input({
      panels: [panel({ categoryId: noVendor.id, category: noVendor })],
    }));

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("no vendor");
    expect(pos).toEqual([]);
  });

  it("reports a vendor id that no longer exists", () => {
    const { pos, problems } = buildMeshPos(input({
      vendors: [VENDOR_B],
      panels: [panel()],
    }));

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("no longer exists");
    expect(pos).toEqual([]);
  });
});

describe("buildMeshPos — generation problems", () => {
  it("uses the shared readiness result instead of printing a panel with missing input", () => {
    const { pos, problems } = buildMeshPos(input({
      panels: [panel({
        categoryId: TWO_IN_ONE.id,
        category: TWO_IN_ONE,
        topTrackInstall: null,
        bottomTrackInstall: null,
        hasSupportFrame: null,
        blindCode: "NF-0107",
        trackWidth: null,
        doorBase: "single",
      })],
    }));

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("track");
    expect(pos).toEqual([]);
  });

  it("reports missing frozen manufacturing sizes rather than falling back to measured sizes", () => {
    const { pos, problems } = buildMeshPos(input({
      panels: [panel({ mfgWidthCm: null, widthCm: 240 })],
    }));

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("frozen");
    expect(pos).toEqual([]);
  });

  it.each([
    ["mesh type", { ...AIRGUARD, poMeshTypeCn: null }],
    ["blinds", { ...AIRGUARD, poBlindsCn: null }],
    ["track type", { ...AIRGUARD, poTrackCn: null }],
    ["door base", { ...AIRGUARD, poDoorCn: null }],
  ] as const)(
    "returns the identical readiness problem for null printable %s",
    (_part, category) => {
      const testPanel = panel({ category });
      const readiness = meshPoReadiness(testPanel, {
        rooms: ROOMS,
        roomLabels: ROOM_LABELS,
        drillEdgeMm: DRILL.edgeMm,
      });
      const { pos, problems } = buildMeshPos(input({ panels: [testPanel] }));

      expect(readiness).toHaveLength(1);
      expect(readiness[0]).toMatchObject({
        group: "B",
        code: "category-missing-po-config",
        panelId: testPanel.id,
      });
      expect(problems).toEqual([readiness[0].message]);
      expect(pos).toEqual([]);
    },
  );

  it.each([
    ["missing", null],
    ["invalid", "not-a-factory-code"],
  ] as const)("refuses a %s 2-in-1 blind choice", (_state, blindCode) => {
    const { pos, problems } = buildMeshPos(input({
      panels: [panel({
        categoryId: TWO_IN_ONE.id,
        category: TWO_IN_ONE,
        topTrackInstall: null,
        bottomTrackInstall: null,
        hasSupportFrame: null,
        blindCode,
        trackWidth: "narrow",
        doorBase: "double",
      })],
    }));

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("blind choice");
    expect(pos).toEqual([]);
  });

  it("ignores literal TBD when the category requires a panel blind choice", () => {
    const { row, problems } = singleRow(panel({
      categoryId: TWO_IN_ONE.id,
      category: { ...TWO_IN_ONE, poBlindsCn: "TBD" },
      topTrackInstall: null,
      bottomTrackInstall: null,
      hasSupportFrame: null,
      blindCode: "LV03-0105",
      trackWidth: "narrow",
      doorBase: "double",
    }));

    expect(problems).toEqual([]);
    expect(row).toMatchObject({
      blinds: "灰白半遮光 LV03-0105",
      track: "窄边",
      door: "配纱窗底轨，双面",
    });
  });

  it("reports missing category PO configuration", () => {
    const category = { ...AIRGUARD, poProductLabel: null };
    const { pos, problems } = buildMeshPos(input({
      panels: [panel({ category })],
    }));

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("PO configuration");
    expect(pos).toEqual([]);
  });

  it("reports a missing room Chinese label", () => {
    const { pos, problems } = buildMeshPos(input({
      roomLabels: new Map([["Living Room", { nameCn: null, code: "LR" }]]),
      panels: [panel()],
    }));

    expect(problems.some((problem) => problem.includes("Chinese procurement name"))).toBe(true);
    expect(pos).toEqual([]);
  });

  it("reports a drilled length that cannot fit the end holes", () => {
    const { pos, problems } = buildMeshPos(input({
      panels: [panel({ mfgWidthCm: 60 })],
    }));

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("measurement needs checking");
    expect(pos).toEqual([]);
  });

  it("keeps manufacture_pos notes on their vendor document", () => {
    const { pos, problems } = buildMeshPos(input({
      notesByDocument: new Map([[`${VENDOR_A.id}:mesh`, "加急"]]),
    }));

    expect(problems).toEqual([]);
    expect(pos[0].notes).toBe("加急");
  });
});
