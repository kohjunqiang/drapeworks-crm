import { describe, expect, it } from "vitest";

import {
  blindControlLabel,
  buildPos,
  cmToM,
  fabricLengthM,
  formatPoDate,
  fullnessLabel,
  procurementLabel,
  roomLabel,
  sFoldRunnerRemark,
  sqmM,
  type PoDelivery,
  type PoInput,
  type PoLine,
  type PoRoomLabel,
  type PoSettings,
  type PoVendor,
} from "./build";

// Every number in this file comes off one of the three sample purchase orders in
// resource/documents/ (Omar, Tampines 957B). They are the only specification the
// factory-facing arithmetic has, so a failure here should read as "the document
// changed", not "a helper changed".

const SETTINGS: PoSettings = {
  companyName: "Drapeworks SG",
  companyUen: "UEN202609289G",
  addressLine1: "60 Paya Lebar Road # 06-28",
  addressLine2: "Singapore 409051",
  phone: "+65 8513 3236",
  wechat: "130 6177 3305",
  website: "http://www.drapeworks.sg",
  curtainStyleCn: "韩式",
  heatSettingCn: "高温定型",
  floorClearanceCm: null,
};

// The 收货地址 — a record of its own now, not four fields on the letterhead.
const DELIVERY: PoDelivery = {
  airShippingMark: "BCH-SG-AD76-空 (写在包装）",
  warehouseAddressCn: "广东省深圳市宝安区福洲大道同富路科聚通工业园D栋1楼102",
  recipientCn: "八戒-4207",
  phone: "13750954207",
};

const RISING: PoVendor = {
  id: "v-rising",
  name: "Rising",
  nameCn: null,
  addressCn: "北联 2 楼 2358 室",
  phone: "13750954207",
  internalRef: "V005",
};

const ZHUYINGTAI: PoVendor = {
  id: "v-zyt",
  name: "ZhuYingTai",
  nameCn: null,
  addressCn: "北联 2 楼 2348 室",
  phone: "13750954207",
  internalRef: "V006",
};

const SHUNJIN: PoVendor = {
  id: "v-shunjin",
  name: "ShunJin Textile Pte Ltd",
  nameCn: "顺金纺织窗材有限公司",
  addressCn: null,
  phone: "13750954207",
  internalRef: "V007",
};

// The four rows the seed migration loads — EXCEPT that Service Yard's name_cn
// is NULL in the database. The Blinds sample prints `SR Service Yard` with no
// Hanzi anywhere in the cell, so its Chinese is genuinely unknown to us.
//
// The placeholder below stands in for the name the business will supply, so
// that the rest of the Blinds sample — the 平方 column, the blank 订单资料 —
// can still be exercised here. IT IS A TEST FIXTURE, NOT A TRANSLATION: what
// the real NULL does is asserted in "buildPos — labels we do not have".
const LABELS = new Map<string, PoRoomLabel>([
  ["Living Room", { nameCn: "客厅", code: "LR" }],
  ["Master Bedroom", { nameCn: "主卧", code: "MB" }],
  ["Bedroom", { nameCn: "次卧", code: "BR" }],
  ["Service Yard", { nameCn: "(name pending)", code: "SR" }],
]);

function line(over: Partial<PoLine> & Pick<PoLine, "lineId">): PoLine {
  return {
    vendorId: RISING.id,
    roomId: `room-${over.lineId}`,
    roomLabel: "Living Room",
    roomType: "Living Room",
    roomPosition: 0,
    position: 0,
    kind: "curtain",
    category: "night",
    typeLabel: "窗帘 Night",
    fabricLabel: "清风麻 -2",
    blackout: false,
    sFold: false,
    sideInstallation: false,
    draw: "Double",
    openingLabel: "对开 Double draw",
    mfgWidthCm: 274,
    mfgHeightCm: 255,
    ...over,
  };
}

function input(over: Partial<PoInput> = {}): PoInput {
  return {
    settings: SETTINGS,
    poNumber: "10040",
    custRef: "Omar Tampines 957B 08-146",
    generatedAt: new Date("2026-08-08T02:00:00Z"),
    freightMode: "air",
    delivery: DELIVERY,
    fullnessBps: 20000,
    vendors: [RISING, ZHUYINGTAI, SHUNJIN],
    roomLabels: LABELS,
    rooms: [...new Map((over.lines ?? []).map((line) => [line.roomId, {
      id: line.roomId, type: line.roomType, position: line.roomPosition,
      label: line.roomLabel,
    }])).values()],
    lines: [],
    ...over,
  };
}

describe("cmToM", () => {
  it("prints centimetres as metres to two decimal places", () => {
    expect(cmToM(274)).toBe("2.74");
    expect(cmToM(255)).toBe("2.55");
    expect(cmToM(120)).toBe("1.20");
  });

  it("pads to two decimals rather than trimming a trailing zero", () => {
    // "2.5" beside a column of "2.74"s reads as a different precision, and on a
    // cutting instruction that invites a question.
    expect(cmToM(250)).toBe("2.50");
    expect(cmToM(300)).toBe("3.00");
  });

  it("keeps sub-metre widths in the same shape", () => {
    expect(cmToM(85)).toBe("0.85");
    expect(cmToM(5)).toBe("0.05");
  });
});

describe("fabricLengthM", () => {
  it("reproduces every row of the Night sample at 2.0 fullness", () => {
    expect(fabricLengthM(274, 20000)).toBe("5.48");
    expect(fabricLengthM(302, 20000)).toBe("6.04");
    expect(fabricLengthM(255, 20000)).toBe("5.10");
    expect(fabricLengthM(249, 20000)).toBe("4.98");
  });

  it("derives from centimetres and rounds once at the end", () => {
    // 2.67 m × 2.5 is 6.675 exactly, but the float nearest 2.67 is a shade
    // under, so multiplying the METRES gives 6.67. Working in centimetres —
    // 267 × 25000 / 10000 = 667.5 hundredths — gives 6.68.
    expect((2.67 * 2.5).toFixed(2)).toBe("6.67");
    expect(fabricLengthM(267, 25000)).toBe("6.68");
  });

  it("handles a fullness that is not a whole number", () => {
    expect(fabricLengthM(200, 15000)).toBe("3.00");
  });
});

describe("sqmM", () => {
  it("reproduces the Blinds sample", () => {
    expect(sqmM(205, 120)).toBe("2.46");
  });

  it("derives the area from centimetres and rounds once at the end", () => {
    // Same trap as fabric length: 2.67 × 2.50 in metres rounds down to 6.67.
    expect((2.67 * 2.5).toFixed(2)).toBe("6.67");
    expect(sqmM(267, 250)).toBe("6.68");
  });
});

describe("roomLabel", () => {
  it("prints the Chinese name then the code when a type appears once", () => {
    // The samples show a bare 客厅 LR, never LR1.
    expect(roomLabel("客厅", "LR", null)).toBe("客厅 LR");
    expect(roomLabel("主卧", "MB", null)).toBe("主卧 MB");
  });

  it("numbers both halves when a type repeats", () => {
    expect(roomLabel("次卧", "BR", 1)).toBe("次卧 1 BR1");
    expect(roomLabel("次卧", "BR", 2)).toBe("次卧 2 BR2");
  });
});

describe("procurementLabel", () => {
  it("prefers a configured Chinese label", () => {
    expect(procurementLabel("对开 Double draw", "Double")).toBe(
      "对开 Double draw",
    );
  });

  it("falls back to English when the Chinese label is unset or blank", () => {
    expect(procurementLabel(null, "Single Left")).toBe("Single Left");
    expect(procurementLabel("  ", "Night")).toBe("Night");
  });
});

describe("blindControlLabel", () => {
  it("uses blind-specific pulley wording instead of curtain draw wording", () => {
    expect(blindControlLabel("Single Left", "拉珠在左 Pulley left")).toBe(
      "拉珠在左 Pulley left",
    );
    expect(blindControlLabel("Single Right", "Pulley right")).toBe(
      "Pulley right",
    );
  });

  it("falls back to explicit pulley wording", () => {
    expect(blindControlLabel("Single Left", null)).toBe("Pulley left");
    expect(blindControlLabel("Single Right", null)).toBe("Pulley right");
  });
});

describe("fullnessLabel", () => {
  it("prints basis points as the samples' 倍", () => {
    expect(fullnessLabel(20000)).toBe("2 倍");
    expect(fullnessLabel(25000)).toBe("2.5 倍");
  });
});

describe("formatPoDate", () => {
  it("formats the way the samples do", () => {
    expect(formatPoDate(new Date("2026-08-08T02:00:00Z"))).toBe("08 August 2026");
  });
});

describe("buildPos — the Night sample end to end", () => {
  const nightLines: PoLine[] = [
    line({
      lineId: "w1",
      roomId: "r1",
      roomType: "Living Room",
      roomPosition: 0,
      mfgWidthCm: 274,
      mfgHeightCm: 255,
    }),
    line({
      lineId: "w2",
      roomId: "r2",
      roomType: "Master Bedroom",
      roomPosition: 1,
      mfgWidthCm: 302,
      mfgHeightCm: 255,
    }),
    line({
      lineId: "w3",
      roomId: "r3",
      roomType: "Bedroom",
      roomPosition: 2,
      mfgWidthCm: 255,
      mfgHeightCm: 256,
    }),
    line({
      lineId: "w4",
      roomId: "r4",
      roomType: "Bedroom",
      roomPosition: 3,
      mfgWidthCm: 249,
      mfgHeightCm: 254,
    }),
  ];

  it("reproduces the table exactly", () => {
    const { pos, problems } = buildPos(input({ lines: nightLines }));

    expect(problems).toEqual([]);
    expect(pos).toHaveLength(1);
    expect(pos[0].tables).toHaveLength(1);
    expect(pos[0].tables[0].columnSet).toBe("curtain");
    expect(pos[0].tables[0].rows).toEqual([
      {
        room: "客厅 LR",
        type: "窗帘 Night",
        fabric: "清风麻 -2",
        blackout: false,
        derived: "5.48",
        widthM: "2.74",
        heightM: "2.55",
        opening: "对开 Double draw",
      },
      {
        room: "主卧 MB",
        type: "窗帘 Night",
        fabric: "清风麻 -2",
        blackout: false,
        derived: "6.04",
        widthM: "3.02",
        heightM: "2.55",
        opening: "对开 Double draw",
      },
      {
        room: "次卧 1 BR1",
        type: "窗帘 Night",
        fabric: "清风麻 -2",
        blackout: false,
        derived: "5.10",
        widthM: "2.55",
        heightM: "2.56",
        opening: "对开 Double draw",
      },
      {
        room: "次卧 2 BR2",
        type: "窗帘 Night",
        fabric: "清风麻 -2",
        blackout: false,
        derived: "4.98",
        widthM: "2.49",
        heightM: "2.54",
        opening: "对开 Double draw",
      },
    ]);
  });

  it("carries the header the samples print", () => {
    const { pos } = buildPos(input({ lines: nightLines }));

    expect(pos[0].poNumber).toBe("10040");
    expect(pos[0].dateLabel).toBe("08 August 2026");
    expect(pos[0].custRef).toBe("Omar Tampines 957B 08-146");
    expect(pos[0].vendor.name).toBe("Rising");
    expect(pos[0].vendor.internalRef).toBe("V005");
  });

  it("prints a split double draw as two single-draw rows", () => {
    const unequal = line({
      lineId: "unequal",
      roomId: "r1",
      roomType: "Living Room",
      roomPosition: 0,
      mfgWidthCm: 335,
      mfgHeightCm: 222,
      splitLeftCm: 110,
      splitRightCm: 225,
    });

    const { pos, problems } = buildPos(input({ lines: [unequal] }));

    expect(problems).toEqual([]);
    expect(pos[0].tables[0].rows).toMatchObject([
      {
        room: "客厅 LR",
        derived: "2.20",
        widthM: "1.10",
        heightM: "2.22",
        opening: "单开 Single draw",
      },
      {
        room: "客厅 LR",
        derived: "4.50",
        widthM: "2.25",
        heightM: "2.22",
        opening: "单开 Single draw",
      },
    ]);
  });

  it("fills the curtain-only order details", () => {
    const { pos } = buildPos(input({ lines: nightLines }));

    expect(pos[0].orderDetails).toEqual({
      styleCn: "韩式",
      heatSettingCn: "高温定型",
      fullnessLabel: "2 倍",
      floorClearanceCm: null,
    });
  });
});

describe("buildPos — the Blinds sample", () => {
  const blindLine = line({
    lineId: "w9",
    vendorId: SHUNJIN.id,
    roomId: "r9",
    roomLabel: "Service Yard",
    roomType: "Service Yard",
    roomPosition: 0,
    kind: "blind",
    category: "blind",
    typeLabel: "卷帘",
    fabricLabel: "1079-13",
    openingLabel: "要罩盒 - with cover",
    mfgWidthCm: 205,
    mfgHeightCm: 120,
  });

  it("swaps the fourth column for square metres", () => {
    const { pos, problems } = buildPos(input({ lines: [blindLine] }));

    expect(problems).toEqual([]);
    expect(pos[0].tables[0].columnSet).toBe("blind");
    expect(pos[0].tables[0].rows[0]).toEqual({
      // See LABELS: the Chinese for a service yard is unknown, so the fixture
      // supplies a stand-in. The sample's own cell reads `SR Service Yard`.
      room: "(name pending) SR",
      type: "卷帘",
      fabric: "1079-13",
      blackout: false,
      derived: "2.46",
      widthM: "2.05",
      heightM: "1.20",
      opening: "要罩盒 - with cover",
    });
  });

  it("leaves the curtain-only order details unfilled", () => {
    const { pos } = buildPos(input({ lines: [blindLine] }));

    expect(pos[0].orderDetails).toBeNull();
  });
});

describe("buildPos — vendor grouping", () => {
  it("puts two lines sharing a vendor on ONE document", () => {
    const { pos } = buildPos(
      input({
        lines: [
          line({ lineId: "a", roomId: "r1", roomPosition: 0 }),
          line({
            lineId: "b",
            roomId: "r2",
            roomType: "Master Bedroom",
            roomPosition: 1,
          }),
        ],
      }),
    );

    expect(pos).toHaveLength(1);
    expect(pos[0].tables[0].rows).toHaveLength(2);
  });

  it("creates separate Day and Night PDFs for the same vendor", () => {
    const { pos, problems } = buildPos(input({
      lines: [
        line({ lineId: "day", category: "day", typeLabel: "纱窗 Day" }),
        line({ lineId: "night", category: "night" }),
      ],
    }));

    expect(problems).toEqual([]);
    expect(pos).toHaveLength(2);
    expect(pos.map((po) => po.category)).toEqual(["day", "night"]);
    expect(pos.every((po) => po.vendor.id === RISING.id)).toBe(true);
  });

  it("splits by vendor and product category", () => {
    // The Omar order's day and night curtains are the same window; they went to
    // different vendors, which is the only reason they are two documents.
    const { pos } = buildPos(
      input({
        lines: [
          line({ lineId: "day", vendorId: ZHUYINGTAI.id, category: "day", typeLabel: "纱窗 Day" }),
          line({ lineId: "night", vendorId: RISING.id }),
          line({
            lineId: "blind",
            vendorId: SHUNJIN.id,
            kind: "blind",
            category: "blind",
            roomType: "Service Yard",
            roomId: "r9",
            roomPosition: 1,
          }),
        ],
      }),
    );

    expect(pos).toHaveLength(3);
    expect(pos.map((p) => p.vendor.name)).toEqual([
      "ZhuYingTai",
      "Rising",
      "ShunJin Textile Pte Ltd",
    ]);
  });

  it("reports a line whose series has no vendor instead of dropping it", () => {
    const { pos, problems } = buildPos(
      input({
        lines: [
          line({ lineId: "ok" }),
          line({
            lineId: "orphan",
            vendorId: null,
            roomLabel: "Study",
            roomType: "Master Bedroom",
            roomId: "r2",
            roomPosition: 1,
            position: 1,
          }),
        ],
      }),
    );

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("Study");
    expect(problems[0]).toContain("Window 2");
    // The good line still previews; nothing is quietly manufactured.
    expect(pos).toHaveLength(1);
    expect(pos[0].tables[0].rows).toHaveLength(1);
  });

  it("reports a vendor id that has no vendor row", () => {
    const { pos, problems } = buildPos(
      input({ lines: [line({ lineId: "a", vendorId: "v-missing" })] }),
    );

    expect(problems).toHaveLength(1);
    expect(pos).toEqual([]);
  });
});

describe("buildPos — room numbering", () => {
  it("numbers repeated room types by room position", () => {
    const { pos } = buildPos(
      input({
        lines: [
          // Deliberately out of order: position, not array order, decides.
          line({
            lineId: "b",
            roomId: "r-second",
            roomType: "Bedroom",
            roomPosition: 5,
          }),
          line({
            lineId: "a",
            roomId: "r-first",
            roomType: "Bedroom",
            roomPosition: 2,
          }),
        ],
      }),
    );

    expect(pos[0].tables[0].rows.map((r) => r.room)).toEqual([
      "次卧 1 BR1",
      "次卧 2 BR2",
    ]);
  });

  it("does not number a room type that appears once", () => {
    const { pos } = buildPos(input({ lines: [line({ lineId: "a" })] }));

    expect(pos[0].tables[0].rows[0].room).toBe("客厅 LR");
  });

  it("gives two windows in the same room the same label", () => {
    const { pos } = buildPos(
      input({
        lines: [
          line({ lineId: "a", roomId: "r1", roomType: "Bedroom", position: 0 }),
          line({ lineId: "b", roomId: "r1", roomType: "Bedroom", position: 1 }),
        ],
      }),
    );

    expect(pos[0].tables[0].rows.map((r) => r.room)).toEqual([
      "次卧 BR",
      "次卧 BR",
    ]);
  });

  it("uses the English room type when no procurement label exists", () => {
    const { pos, problems } = buildPos(
      input({ lines: [line({ lineId: "a", roomType: "Study Room" })] }),
    );

    expect(problems).toEqual([]);
    expect(pos[0].tables[0].rows[0].room).toBe("Study Room");
  });

  it("appends a custom window label to the printed room identity", () => {
    const { pos } = buildPos(
      input({
        lines: [
          line({ lineId: "a", roomId: "r1", roomType: "Bedroom", windowName: "Balcony side" }),
          line({ lineId: "b", roomId: "r1", roomType: "Bedroom", position: 1 }),
        ],
      }),
    );

    expect(pos[0].tables[0].rows.map((r) => r.room)).toEqual([
      "次卧 BR · Balcony side",
      "次卧 BR",
    ]);
  });

  it("treats blank or absent window labels exactly like the legacy unnamed window", () => {
    const { pos } = buildPos(
      input({
        lines: [
          line({ lineId: "a", roomId: "r1", windowName: null }),
          line({ lineId: "b", roomId: "r2", windowName: "   " }),
        ],
      }),
    );

    // Two rooms of a repeated type number exactly as the unlabeled legacy
    // case always did — no window name is appended.
    expect(pos[0].tables[0].rows.map((r) => r.room)).toEqual([
      "客厅 1 LR1",
      "客厅 2 LR2",
    ]);
  });

  it("numbers repeated English room fallbacks", () => {
    const { pos, problems } = buildPos(
      input({
        lines: [
          line({ lineId: "a", roomType: "Kitchen", roomId: "r1" }),
          line({ lineId: "b", roomType: "Kitchen", roomId: "r2" }),
        ],
      }),
    );

    expect(problems).toEqual([]);
    expect(pos[0].tables[0].rows.map((row) => row.room)).toEqual([
      "Kitchen 1",
      "Kitchen 2",
    ]);
  });
});

describe("buildPos — labels we do not have", () => {
  // Room translations can fall back to known English. A caller that supplies
  // no resolved type/opening/fabric wording at all is still rejected so the
  // renderer can never receive a blank cutting-instruction cell.

  it("falls back to English for a room type with no Chinese name", () => {
    // Keep the known SR code while substituting the canonical English name.
    const { pos, problems } = buildPos(
      input({
        roomLabels: new Map<string, PoRoomLabel>([
          ["Service Yard", { nameCn: null, code: "SR" }],
        ]),
        lines: [
          line({ lineId: "a", roomType: "Service Yard", kind: "blind", category: "blind" }),
        ],
      }),
    );

    expect(problems).toEqual([]);
    expect(pos[0].tables[0].rows[0].room).toBe("Service Yard SR");
  });

  it("reports a line with no 窗帘款式 label instead of printing an empty cell", () => {
    const { pos, problems } = buildPos(
      input({ lines: [line({ lineId: "a", typeLabel: null })] }),
    );

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("窗帘款式");
    expect(pos).toEqual([]);
  });

  it("reports a line with no 开法 label instead of printing an empty cell", () => {
    const { pos, problems } = buildPos(
      input({ lines: [line({ lineId: "a", openingLabel: null })] }),
    );

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("开法");
    expect(pos).toEqual([]);
  });

  it("names the window each missing label belongs to", () => {
    // Both gaps are reported, not just the first: whoever is fixing this should
    // see everything wrong with the window in one pass, and the room label and
    // window number are how they find it on the screen.
    const { problems } = buildPos(
      input({
        lines: [
          line({ lineId: "ok", roomId: "r1" }),
          line({
            lineId: "bad",
            roomId: "r2",
            roomLabel: "Kids room",
            roomType: "Master Bedroom",
            roomPosition: 1,
            position: 2,
            typeLabel: null,
            openingLabel: null,
          }),
        ],
      }),
    );

    expect(problems).toHaveLength(2);
    for (const problem of problems) {
      expect(problem).toContain("Kids room");
      expect(problem).toContain("Window 3");
    }
  });

  it("keeps the good lines previewable beside the problem", () => {
    const { pos, problems } = buildPos(
      input({
        lines: [
          line({ lineId: "ok", roomId: "r1" }),
          line({
            lineId: "bad",
            roomId: "r2",
            roomType: "Master Bedroom",
            roomPosition: 1,
            typeLabel: null,
          }),
        ],
      }),
    );

    expect(problems).toHaveLength(1);
    expect(pos).toHaveLength(1);
    expect(pos[0].tables[0].rows).toHaveLength(1);
  });

  // 型号 is the cell naming the fabric to cut. A vendor missing a type or an
  // opening will query it; a vendor missing a fabric code has nothing to query.
  it("reports a line with no 型号 label instead of printing an empty cell", () => {
    const { pos, problems } = buildPos(
      input({ lines: [line({ lineId: "a", fabricLabel: null })] }),
    );

    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("型号");
    expect(pos).toEqual([]);
  });

  it("returns no problems when every label is present", () => {
    const { pos, problems } = buildPos(input({ lines: [line({ lineId: "a" })] }));

    expect(problems).toEqual([]);
    expect(pos[0].tables[0].rows[0].type).toBe("窗帘 Night");
    expect(pos[0].tables[0].rows[0].opening).toBe("对开 Double draw");
  });

  it("scales a measured split to the frozen width before making two rows", () => {
    const { pos, problems } = buildPos(
      input({
        lines: [
          line({
            lineId: "unequal",
            // Measured 120 + 180 = 300. The frozen width is 274, so the
            // allocation becomes 110 + 164 without changing the total.
            splitLeftCm: 120,
            splitRightCm: 180,
            mfgWidthCm: 274,
          }),
        ],
      }),
    );

    expect(problems).toEqual([]);
    expect(pos[0].tables[0].rows).toMatchObject([
      { derived: "2.20", widthM: "1.10", opening: "单开 Single draw" },
      { derived: "3.28", widthM: "1.64", opening: "单开 Single draw" },
    ]);
  });
});

describe("buildPos — freight and missing vendor details", () => {
  it("carries the air delivery block when the order flies", () => {
    const { pos } = buildPos(input({ lines: [line({ lineId: "a" })] }));

    expect(pos[0].delivery).toEqual({
      airShippingMark: "BCH-SG-AD76-空 (写在包装）",
      warehouseAddressCn:
        "广东省深圳市宝安区福洲大道同富路科聚通工业园D栋1楼102",
      recipientCn: "八戒-4207",
      phone: "13750954207",
    });
  });

  it("omits the delivery block when no address is set", () => {
    // Not a refusal: every line of the block is optional on the samples, so a
    // document without one is a document with no delivery block, not a wrong
    // one. The cells that ARE cutting instructions are elsewhere.
    const { pos } = buildPos(
      input({ lines: [line({ lineId: "a" })], delivery: null }),
    );

    expect(pos[0].delivery).toBeNull();
  });

  it("omits the delivery block on a sea order", () => {
    // 空运唛头 is an AIR shipping mark. What replaces it at sea is unknown, and
    // a wrong shipping mark is worse than none.
    const { pos } = buildPos(
      input({ lines: [line({ lineId: "a" })], freightMode: "sea" }),
    );

    expect(pos[0].delivery).toBeNull();
  });

  it("still builds a document for a vendor with no contact details", () => {
    const bare: PoVendor = {
      id: "v-bare",
      name: "Unknown Factory",
      nameCn: null,
      addressCn: null,
      phone: null,
      internalRef: null,
    };
    const { pos, problems } = buildPos(
      input({
        vendors: [bare],
        lines: [line({ lineId: "a", vendorId: bare.id })],
      }),
    );

    expect(problems).toEqual([]);
    expect(pos[0].vendor).toEqual(bare);
    expect(pos[0].tables[0].rows).toHaveLength(1);
  });
});

describe("buildPos — a vendor supplying both curtains and blinds", () => {
  it("keeps the two column sets in separate tables", () => {
    // Not in the samples, but curtain_series.vendor_id permits it. The fourth
    // column means different things, so one header cannot serve both.
    const { pos } = buildPos(
      input({
        lines: [
          line({ lineId: "c", roomId: "r1" }),
          line({
            lineId: "b",
            kind: "blind",
            category: "blind",
            roomId: "r2",
            roomType: "Service Yard",
            roomPosition: 1,
            mfgWidthCm: 205,
            mfgHeightCm: 120,
          }),
        ],
      }),
    );

    expect(pos).toHaveLength(2);
    expect(pos.map((po) => po.category)).toEqual(["night", "blind"]);
    expect(pos[1].tables[0].rows[0].derived).toBe("2.46");
    expect(pos[0].orderDetails).not.toBeNull();
    expect(pos[1].orderDetails).toBeNull();
  });
});

describe("buildPos — notes", () => {
  it("matches the 6.04m double-draw S-fold runner example", () => {
    expect(sFoldRunnerRemark(line({
      lineId: "example",
      mfgWidthCm: 604,
      draw: "Double",
    }))).toBe("需要蛇形，总数104走珠，单边52走珠");
  });

  it("calculates single and unequal double-draw runner instructions", () => {
    expect(sFoldRunnerRemark(line({
      lineId: "single",
      mfgWidthCm: 604,
      draw: "Single Left",
    }))).toBe("需要蛇形，总数102走珠");
    expect(sFoldRunnerRemark(line({
      lineId: "unequal",
      mfgWidthCm: 335,
      draw: "Double",
      splitLeftCm: 110,
      splitRightCm: 225,
    }))).toBe("需要蛇形，总数58走珠，左边20走珠，右边38走珠");
  });

  it("prints the recorded bead count instead of deriving one", () => {
    expect(sFoldRunnerRemark(line({
      lineId: "recorded-single",
      draw: "Single Left",
      sFoldBeads: { kind: "single", count: 28 },
    }))).toBe("需要蛇形，总数28走珠");
    expect(sFoldRunnerRemark(line({
      lineId: "recorded-symmetric",
      draw: "Double",
      sFoldBeads: { kind: "pair", left: 26, right: 26 },
    }))).toBe("需要蛇形，总数52走珠，单边26走珠");
    // An uneven recorded pair spells out each side; the total is their sum.
    expect(sFoldRunnerRemark(line({
      lineId: "recorded-unequal",
      draw: "Double",
      sFoldBeads: { kind: "pair", left: 22, right: 38 },
    }))).toBe("需要蛇形，总数60走珠，左边22走珠，右边38走珠");
  });

  it("prints each leaf's own recorded count on a split double draw", () => {
    const { pos } = buildPos(
      input({
        lines: [line({
          lineId: "s-fold-split",
          sFold: true,
          mfgWidthCm: 346,
          splitLeftCm: 124,
          splitRightCm: 222,
          sFoldBeads: { kind: "pair", left: 20, right: 36 },
        })],
      }),
    );

    expect(pos[0].tables[0].rows.map((row) => row.sFoldRemark)).toEqual([
      "需要蛇形，总数20走珠",
      "需要蛇形，总数36走珠",
    ]);
  });

  it("attaches the per-vendor note the Night sample carries", () => {
    const { pos } = buildPos(
      input({
        lines: [line({ lineId: "a" })],
        notesByDocument: new Map([[`${RISING.id}:night`, "都要绑带"]]),
      }),
    );

    expect(pos[0].notes).toBe("都要绑带");
  });

  it("always adds the curtain-belt instruction to a Night PO", () => {
    const { pos } = buildPos(input({ lines: [line({ lineId: "a" })] }));

    expect(pos[0].notes).toBe("都要绑带");
  });

  it("adds the supplier runner-count remark when an S-fold covering is on a Day PO", () => {
    const { pos } = buildPos(input({
      lines: [line({
        lineId: "s-fold-day",
        category: "day",
        typeLabel: "纱窗 Day",
        sFold: true,
      })],
    }));

    expect(pos[0].notes).toBeNull();
    expect(pos[0].tables[0].rows[0].sFoldRemark).toBe(
      "需要蛇形，总数48走珠，单边24走珠",
    );
  });

  it("adds the supplier runner-count remark when an S-fold covering is on a Night PO", () => {
    const { pos } = buildPos(input({
      lines: [line({ lineId: "s-fold-night", sFold: true })],
    }));

    expect(pos[0].notes).toBe("都要绑带");
    expect(pos[0].tables[0].rows[0].sFoldRemark).toBe(
      "需要蛇形，总数48走珠，单边24走珠",
    );
  });

  it("prints the S-fold remark only on the affected row", () => {
    const { pos } = buildPos(input({
      lines: [
        line({ lineId: "plain", roomId: "r1" }),
        line({ lineId: "s-fold", roomId: "r2", sFold: true }),
      ],
    }));

    expect(pos[0].tables[0].rows.map((row) => row.sFoldRemark)).toEqual([
      undefined,
      "需要蛇形，总数48走珠，单边24走珠",
    ]);
  });

  it("keeps an existing document note separate from the row-level S-fold remark", () => {
    const key = `${RISING.id}:day`;
    const { pos } = buildPos(input({
      lines: [line({
        lineId: "s-fold-day",
        category: "day",
        typeLabel: "纱窗 Day",
        sFold: true,
      })],
      notesByDocument: new Map([[key, "Use white hooks"]]),
    }));

    expect(pos[0].notes).toBe("Use white hooks");
    expect(pos[0].tables[0].rows[0].sFoldRemark).toBe(
      "需要蛇形，总数48走珠，单边24走珠",
    );
  });

  it("prints the side-installation instruction only on the affected blind row", () => {
    const { pos, problems } = buildPos(input({
      lines: [
        line({
          lineId: "plain-blind",
          kind: "blind",
          category: "blind",
          typeLabel: "卷帘",
          roomPosition: 0,
        }),
        line({
          lineId: "side-blind",
          kind: "blind",
          category: "blind",
          typeLabel: "卷帘",
          roomPosition: 1,
          sideInstallation: true,
        }),
      ],
    }));

    expect(problems).toEqual([]);
    expect(pos[0].tables[0].rows.map((row) => row.sideInstallRemark)).toEqual([
      undefined,
      "侧装，需要L型角码",
    ]);
    expect(pos[0].notes).toBeNull();
  });

  it("keeps manual blind notes without adding the side-installation instruction", () => {
    const key = `${RISING.id}:blind`;
    const { pos } = buildPos(input({
      lines: [line({
        lineId: "side-blind",
        kind: "blind",
        category: "blind",
        typeLabel: "卷帘",
        sideInstallation: true,
      })],
      notesByDocument: new Map([[key, "Manual note"]]),
    }));

    expect(pos[0].notes).toBe("Manual note");
    expect(pos[0].tables[0].rows[0].sideInstallRemark).toBe(
      "侧装，需要L型角码",
    );
  });

  it.each([
    ["侧装，需要L型角码\nManual note", "Manual note"],
    ["  侧装，需要L型角码  \nManual note", "Manual note"],
    ["侧装，需要L型角码", null],
  ])(
    "removes the former document-level side-installation line: %s",
    (savedNotes, expected) => {
      const key = `${RISING.id}:blind`;
      const { pos } = buildPos(input({
        lines: [line({
          lineId: "side-blind",
          kind: "blind",
          category: "blind",
          typeLabel: "卷帘",
          sideInstallation: true,
        })],
        notesByDocument: new Map([[key, savedNotes]]),
      }));

      expect(pos[0].notes).toBe(expected);
    },
  );

  it("keeps other blind manual note lines in order around the former side-installation line", () => {
    const key = `${RISING.id}:blind`;
    const { pos } = buildPos(input({
      lines: [line({
        lineId: "side-blind",
        kind: "blind",
        category: "blind",
        typeLabel: "卷帘",
        sideInstallation: true,
      })],
      notesByDocument: new Map([[key, "First note\n侧装，需要L型角码\nSecond note"]]),
    }));

    expect(pos[0].notes).toBe("First note\nSecond note");
  });

  it("leaves a blind document's notes alone without side installation", () => {
    const key = `${RISING.id}:blind`;
    const { pos } = buildPos(input({
      lines: [line({
        lineId: "blind",
        kind: "blind",
        category: "blind",
        typeLabel: "卷帘",
      })],
      notesByDocument: new Map([[key, "Manual note"]]),
    }));

    expect(pos[0].notes).toBe("Manual note");
    expect(pos[0].tables[0].rows[0].sideInstallRemark).toBeUndefined();
  });

  it("does not put the side-installation instruction on a night curtain row or document", () => {
    // Curtains get the phrase through the rail order; the PO notes are not
    // where a night document says it.
    const { pos } = buildPos(input({
      lines: [line({ lineId: "side-night", sideInstallation: true })],
    }));

    expect(pos[0].notes).toBe("都要绑带");
    expect(pos[0].tables[0].rows[0].sideInstallRemark).toBeUndefined();
  });

  it.each([
    "蛇形,待供应商确认走珠数量",
    "蛇形，待供应商确认走珠数量",
  ])("removes the former document-level S-fold line: %s", (legacyRemark) => {
    const key = `${RISING.id}:night`;
    const { pos } = buildPos(input({
      lines: [line({ lineId: "s-fold", sFold: true })],
      notesByDocument: new Map([[key, `Manual note\n${legacyRemark}`]]),
    }));

    expect(pos[0].notes).toBe("Manual note\n都要绑带");
    expect(pos[0].tables[0].rows[0].sFoldRemark).toBe(
      "需要蛇形，总数48走珠，单边24走珠",
    );
  });
});

describe("buildPos — blackout factory instruction", () => {
  it("keeps blackout attached only to the affected covering row", () => {
    const { pos, problems } = buildPos(
      input({
        lines: [
          line({ lineId: "plain", roomId: "r1" }),
          line({
            lineId: "blackout",
            roomId: "r2",
            roomType: "Master Bedroom",
            roomPosition: 1,
            blackout: true,
          }),
        ],
      }),
    );

    expect(problems).toEqual([]);
    expect(pos[0].tables[0].rows.map((row) => row.blackout)).toEqual([
      false,
      true,
    ]);
  });
});

describe("buildPos — order-wide room identity", () => {
  // Custom labels never parse into room numbers, so this roster still numbers
  // bedrooms purely by room position.
  const rooms: PoInput["rooms"] = [
    { id: "br4", type: "Bedroom", position: 40, label: "Custom 99" },
    { id: "lr", type: "Living Room", position: 0, label: "Living Room" },
    { id: "br2", type: "Bedroom", position: 20, label: "Custom 99" },
    { id: "br1", type: "Bedroom", position: 10, label: "Custom 99" },
    { id: "br3", type: "Bedroom", position: 30, label: "Custom 99" },
  ];
  function bedroom(n: number, category: "day" | "night", extra: Partial<PoLine> = {}) {
    return line({ lineId: `br${n}:${category}`, roomId: `br${n}`,
      roomType: "Bedroom", roomLabel: "Custom 99", roomPosition: n * 10,
      category, ...extra });
  }

  it("keeps day BR3/BR4 when BR1/BR2 are night-only, preserving manufacturing values", () => {
    const { pos, problems } = buildPos(input({ rooms, lines: [
      ...[1, 2, 3, 4].map((n) => bedroom(n, "night")),
      bedroom(3, "day"), bedroom(4, "day"),
      line({ lineId: "lr", roomId: "lr", category: "day" }),
    ] }));
    expect(problems).toEqual([]);
    const day = pos.find((p) => p.category === "day")!.tables[0].rows;
    expect(day.map((r) => r.room)).toEqual(["客厅 LR", "次卧 3 BR3", "次卧 4 BR4"]);
    expect(pos.find((p) => p.category === "night")!.tables[0].rows.map((r) => r.room))
      .toEqual(["次卧 1 BR1", "次卧 2 BR2", "次卧 3 BR3", "次卧 4 BR4"]);
    for (const row of day) {
      expect(row).toMatchObject({ widthM: "2.74", heightM: "2.55", derived: "5.48" });
    }
  });

  it("counts empty rooms and keeps a bedroom's number when it is alone on a vendor PO", () => {
    const { pos, problems } = buildPos(input({ rooms, lines: [
      bedroom(3, "day"), bedroom(4, "day", { vendorId: ZHUYINGTAI.id }),
    ] }));
    expect(problems).toEqual([]);
    expect(pos.map((p) => p.tables[0].rows.map((r) => r.room)))
      .toEqual([["次卧 3 BR3"], ["次卧 4 BR4"]]);
  });

  it("uses one room number for multiple windows and asymmetric leaves", () => {
    const { pos } = buildPos(input({ rooms, lines: [
      bedroom(3, "day", { mfgWidthCm: 300, splitLeftCm: 100, splitRightCm: 200 }),
      bedroom(3, "day", { lineId: "second-window", position: 1 }),
    ] }));
    const rows = pos[0].tables[0].rows;
    expect(rows.map((r) => r.room)).toEqual(Array(3).fill("次卧 3 BR3"));
    expect(rows.map((r) => [r.widthM, r.heightM, r.derived])).toEqual([
      ["1.00", "2.55", "2.00"], ["2.00", "2.55", "4.00"], ["2.74", "2.55", "5.48"],
    ]);
  });
});

describe("buildPos — preserved bedroom labels", () => {
  // The roster's saved labels, not the rooms' positions, decide the printed
  // BR number. A consultant who entered Bedroom 2 before Bedroom 1 still gets
  // BR2 on Bedroom 2's rows — with Bedroom 2's own dimensions.
  function bedroomRoom(id: string, label: string, position: number): PoInput["rooms"][number] {
    return { id, type: "Bedroom", position, label };
  }
  function bedroomLine(
    room: { id: string; label: string; position: number },
    extra: Partial<PoLine> = {},
  ): PoLine {
    return line({
      lineId: `${room.id}:night`,
      roomId: room.id,
      roomLabel: room.label,
      roomType: "Bedroom",
      roomPosition: room.position,
      ...extra,
    });
  }

  it("prints the saved bedroom number, not the entry order", () => {
    const br2 = bedroomRoom("r2", "Bedroom 2", 0);
    const br1 = bedroomRoom("r1", "Bedroom 1", 1);
    const { pos, problems } = buildPos(input({
      rooms: [br2, br1],
      lines: [
        bedroomLine(br2, { mfgWidthCm: 222 }),
        bedroomLine(br1, { mfgWidthCm: 111 }),
      ],
    }));

    expect(problems).toEqual([]);
    expect(pos[0].tables[0].rows.map((r) => [r.room, r.widthM])).toEqual([
      ["次卧 2 BR2", "2.22"],
      ["次卧 1 BR1", "1.11"],
    ]);
  });

  it("keeps labels and dimensions together when positions are swapped", () => {
    const br1 = bedroomRoom("r1", "Bedroom 1", 0);
    const br2 = bedroomRoom("r2", "Bedroom 2", 1);
    const { pos, problems } = buildPos(input({
      rooms: [br1, br2],
      lines: [
        bedroomLine(br1, { mfgWidthCm: 111 }),
        bedroomLine(br2, { mfgWidthCm: 222 }),
      ],
    }));

    expect(problems).toEqual([]);
    expect(pos[0].tables[0].rows.map((r) => [r.room, r.widthM])).toEqual([
      ["次卧 1 BR1", "1.11"],
      ["次卧 2 BR2", "2.22"],
    ]);
  });

  it("honours the saved number on a lone bedroom", () => {
    const br2 = bedroomRoom("r2", "Bedroom 2", 0);
    const { pos, problems } = buildPos(input({
      rooms: [br2],
      lines: [bedroomLine(br2)],
    }));

    expect(problems).toEqual([]);
    expect(pos[0].tables[0].rows[0].room).toBe("次卧 2 BR2");
  });

  it("reads the standard label variants — case, suffix, BR alias", () => {
    const rooms = [
      bedroomRoom("a", "bedroom 3", 0),
      bedroomRoom("b", "Bedroom 2 (Nearest from Living)", 1),
      bedroomRoom("c", "BR 4", 2),
      bedroomRoom("d", "br5", 3),
    ];
    const { pos, problems } = buildPos(input({
      rooms,
      lines: rooms.map((r) => bedroomLine(r)),
    }));

    expect(problems).toEqual([]);
    expect(pos[0].tables[0].rows.map((r) => r.room)).toEqual([
      "次卧 3 BR3",
      "次卧 2 BR2",
      "次卧 4 BR4",
      "次卧 5 BR5",
    ]);
  });

  it("reserves an empty numbered bedroom before numbering the rest", () => {
    const empty = bedroomRoom("empty", "Bedroom 3", 0);
    const kids = bedroomRoom("kids", "Kids room", 1);
    const guest = bedroomRoom("guest", "Guest", 2);
    const { pos, problems } = buildPos(input({
      rooms: [empty, kids, guest],
      lines: [bedroomLine(kids), bedroomLine(guest)],
    }));

    expect(problems).toEqual([]);
    // The unnamed bedrooms take the smallest numbers Bedroom 3 did not claim.
    expect(pos[0].tables[0].rows.map((r) => r.room)).toEqual([
      "次卧 1 BR1",
      "次卧 2 BR2",
    ]);
  });

  it("keeps the same saved code across vendor and category splits", () => {
    const br2 = bedroomRoom("r2", "Bedroom 2", 0);
    const br1 = bedroomRoom("r1", "Bedroom 1", 1);
    const { pos, problems } = buildPos(input({
      rooms: [br2, br1],
      lines: [
        bedroomLine(br2, { lineId: "r2:day", category: "day", typeLabel: "纱窗 Day", vendorId: ZHUYINGTAI.id }),
        bedroomLine(br2, { lineId: "r2:night" }),
        bedroomLine(br1),
      ],
    }));

    expect(problems).toEqual([]);
    const day = pos.find((p) => p.category === "day")!;
    const night = pos.find((p) => p.category === "night")!;
    expect(day.vendor.id).toBe(ZHUYINGTAI.id);
    expect(day.tables[0].rows.map((r) => r.room)).toEqual(["次卧 2 BR2"]);
    expect(night.tables[0].rows.map((r) => r.room)).toEqual([
      "次卧 2 BR2",
      "次卧 1 BR1",
    ]);
  });

  it("puts the saved code on every window and split leaf of the room", () => {
    const br2 = bedroomRoom("r2", "Bedroom 2", 0);
    const { pos, problems } = buildPos(input({
      rooms: [br2],
      lines: [
        bedroomLine(br2, { mfgWidthCm: 300, splitLeftCm: 100, splitRightCm: 200 }),
        bedroomLine(br2, { lineId: "r2:w2", position: 1 }),
      ],
    }));

    expect(problems).toEqual([]);
    const rows = pos[0].tables[0].rows;
    expect(rows.map((r) => r.room)).toEqual(Array(3).fill("次卧 2 BR2"));
    expect(rows.map((r) => r.widthM)).toEqual(["1.00", "2.00", "2.74"]);
  });

  it("fills an unnamed bedroom around explicit numbers without colliding", () => {
    const br2 = bedroomRoom("r2", "Bedroom 2", 0);
    const custom = bedroomRoom("rc", "Custom 99", 1);
    const { pos, problems } = buildPos(input({
      rooms: [br2, custom],
      lines: [bedroomLine(br2), bedroomLine(custom)],
    }));

    expect(problems).toEqual([]);
    // Custom 99's digits are never parsed; it takes the smallest free number.
    expect(pos[0].tables[0].rows.map((r) => r.room)).toEqual([
      "次卧 2 BR2",
      "次卧 1 BR1",
    ]);
  });

  it.each(["Bedroom 12A", "Bedroom 2.5", "BR2x", "BR 3.5"])(
    "treats an ambiguous numbered label as custom: %s",
    (label) => {
      const custom = bedroomRoom("rc", label, 0);
      const br2 = bedroomRoom("r2", "Bedroom 2", 1);
      const { pos, problems } = buildPos(input({
        rooms: [custom, br2],
        lines: [bedroomLine(custom), bedroomLine(br2)],
      }));

      expect(problems).toEqual([]);
      // No fragment of the label's digits is parsed: it falls back to the
      // smallest number Bedroom 2 did not claim.
      expect(pos[0].tables[0].rows.map((r) => r.room)).toEqual([
        "次卧 1 BR1",
        "次卧 2 BR2",
      ]);
    },
  );

  it("refuses two bedrooms claiming the same number, and names both", () => {
    const a = bedroomRoom("a", "Bedroom 2", 0);
    const b = bedroomRoom("b", "Bedroom 2 (attic)", 1);
    const { pos, problems } = buildPos(input({
      rooms: [a, b],
      lines: [bedroomLine(a), bedroomLine(b)],
    }));

    expect(problems).toHaveLength(2);
    expect(problems.some((p) => p.includes('"Bedroom 2"'))).toBe(true);
    expect(problems.some((p) => p.includes('"Bedroom 2 (attic)"'))).toBe(true);
    // No silent renumber: the preview shows the collision it is reporting.
    expect(pos[0].tables[0].rows.map((r) => r.room)).toEqual([
      "次卧 2 BR2",
      "次卧 2 BR2",
    ]);
  });

  it.each(["Bedroom 0", "Bedroom 99999999999999999999"])(
    "refuses an unusable saved number: %s",
    (label) => {
      const bad = bedroomRoom("bad", label, 0);
      const ok = bedroomRoom("ok", "Bedroom 1", 1);
      const { problems } = buildPos(input({
        rooms: [bad, ok],
        lines: [bedroomLine(bad), bedroomLine(ok)],
      }));

      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(`"${label}"`);
    },
  );
});
