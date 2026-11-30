import { describe, expect, it } from "vitest";

import type { FulfilmentStatus } from "@/lib/db/schema";

import {
  computeOccurrence,
  latestStatusEpisodeAnchor,
  leadReminder,
  orderReminder,
  reminderKeyOf,
  sortReminders,
  type ReminderRuleConfig,
  type StatusEventRow,
} from "./engine";

const TODAY = "2026-11-30";

function cfg(partial: Partial<ReminderRuleConfig>): ReminderRuleConfig {
  return {
    key: "po_ready",
    label: "Send to vendor",
    enabled: true,
    delayDays: 0,
    repeatDays: null,
    ...partial,
  };
}

function event(
  id: string,
  status: FulfilmentStatus,
  at: string,
): StatusEventRow {
  return { id, status, created_at: new Date(at) };
}

describe("computeOccurrence", () => {
  it("is upcoming before the initial due date", () => {
    const o = computeOccurrence({
      initialDue: "2026-12-01",
      repeatDays: null,
      today: TODAY,
    });
    expect(o).toEqual({
      occurrenceDue: "2026-12-01",
      isDue: false,
      group: "upcoming",
    });
  });

  it("is today on the initial due date", () => {
    const o = computeOccurrence({
      initialDue: TODAY,
      repeatDays: null,
      today: TODAY,
    });
    expect(o).toEqual({
      occurrenceDue: TODAY,
      isDue: true,
      group: "today",
    });
  });

  it("is overdue after the initial due date", () => {
    const o = computeOccurrence({
      initialDue: "2026-11-28",
      repeatDays: null,
      today: TODAY,
    });
    expect(o.group).toBe("overdue");
    expect(o.occurrenceDue).toBe("2026-11-28");
  });

  it("collapses missed repeats into one current occurrence", () => {
    // 20 days past a weekly repeat: three boundaries crossed, ONE current
    // occurrence — the latest one — not a pile of missed notifications.
    const o = computeOccurrence({
      initialDue: "2026-11-10",
      repeatDays: 7,
      today: TODAY,
    });
    expect(o.occurrenceDue).toBe("2026-11-24");
    expect(o.group).toBe("overdue");
  });

  it("keeps the overdue group when a repeat boundary lands today", () => {
    const o = computeOccurrence({
      initialDue: "2026-11-23",
      repeatDays: 7,
      today: TODAY,
    });
    expect(o.occurrenceDue).toBe(TODAY);
    expect(o.group).toBe("overdue");
  });

  it("does not advance the occurrence for an upcoming repeat", () => {
    const o = computeOccurrence({
      initialDue: "2026-11-29",
      repeatDays: 7,
      today: TODAY,
    });
    expect(o.occurrenceDue).toBe("2026-11-29");
  });
});

describe("latestStatusEpisodeAnchor", () => {
  it("anchors at the first event of the trailing current-status run", () => {
    const events = [
      event("a1", "deposit_received", "2026-11-01T02:00:00Z"),
      event("a2", "po_ready", "2026-11-05T02:00:00Z"),
      // Same-status note: does NOT reset the episode anchor.
      event("a3", "po_ready", "2026-11-20T02:00:00Z"),
    ];
    const anchor = latestStatusEpisodeAnchor(events, "po_ready");
    expect(anchor?.eventId).toBe("a2");
    expect(anchor?.at.toISOString()).toBe("2026-11-05T02:00:00.000Z");
  });

  it("re-anchors on revert and re-entry", () => {
    const events = [
      event("b1", "po_ready", "2026-11-05T02:00:00Z"),
      event("b2", "sent_to_vendor", "2026-11-06T02:00:00Z"),
      // Admin revert back to po_ready, then re-advance — the anchor is the
      // NEW episode's start, not the original po_ready event.
      event("b3", "po_ready", "2026-11-10T02:00:00Z"),
      event("b4", "sent_to_vendor", "2026-11-12T02:00:00Z"),
    ];
    const anchor = latestStatusEpisodeAnchor(events, "sent_to_vendor");
    expect(anchor?.eventId).toBe("b4");
  });

  it("returns null when the stream ends in another status", () => {
    const events = [
      event("c1", "po_ready", "2026-11-05T02:00:00Z"),
      event("c2", "sent_to_vendor", "2026-11-06T02:00:00Z"),
    ];
    expect(latestStatusEpisodeAnchor(events, "po_ready")).toBeNull();
  });

  it("returns null for an order with no events", () => {
    expect(latestStatusEpisodeAnchor([], "po_ready")).toBeNull();
  });

  it("is deterministic on identical timestamps", () => {
    const events = [
      event("z9", "sent_to_vendor", "2026-11-06T02:00:00Z"),
      event("a1", "sent_to_vendor", "2026-11-06T02:00:00Z"),
    ];
    const anchor = latestStatusEpisodeAnchor(events, "sent_to_vendor");
    expect(anchor?.eventId).toBe("a1");
  });

  it("anchors a tied multi-stage batch at the current-stage event regardless of uuid order", () => {
    const at = "2026-11-20T10:00:00Z";
    // Both events were written in ONE transaction — identical created_at.
    // The uuid of the sent_logistic row happens to sort after shipping_sg.
    const sgLowerId = latestStatusEpisodeAnchor(
      [
        event("ffffffff-ffff-4000-8000-000000000001", "sent_logistic", at),
        event("00000000-0000-4000-8000-000000000002", "shipping_sg", at),
      ],
      "shipping_sg",
    );
    expect(sgLowerId?.eventId).toBe("00000000-0000-4000-8000-000000000002");
    expect(sgLowerId?.at.toISOString()).toBe("2026-11-20T10:00:00.000Z");
    // Same batch with the uuids flipped — current stage still anchors.
    const sgHigherId = latestStatusEpisodeAnchor(
      [
        event("00000000-0000-4000-8000-000000000001", "sent_logistic", at),
        event("ffffffff-ffff-4000-8000-000000000002", "shipping_sg", at),
      ],
      "shipping_sg",
    );
    expect(sgHigherId?.eventId).toBe("ffffffff-ffff-4000-8000-000000000002");
  });

  it("anchors a tied batch of three stages ending at delivered_checked", () => {
    const at = "2026-11-20T10:00:00Z";
    const anchor = latestStatusEpisodeAnchor(
      [
        event("e1", "po_ready", "2026-11-10T02:00:00Z"),
        event("f3", "sent_logistic", at),
        event("f1", "delivered_checked", at),
        event("f2", "shipping_sg", at),
      ],
      "delivered_checked",
    );
    expect(anchor?.eventId).toBe("f1");
    expect(anchor?.at.toISOString()).toBe("2026-11-20T10:00:00.000Z");
  });

  it("keeps the tied-batch anchor when a later same-status note arrives", () => {
    const at = "2026-11-20T10:00:00Z";
    const anchor = latestStatusEpisodeAnchor(
      [
        event("f9", "sent_logistic", at),
        event("f1", "shipping_sg", at),
        event("n1", "shipping_sg", "2026-11-22T02:00:00Z"),
      ],
      "shipping_sg",
    );
    expect(anchor?.eventId).toBe("f1");
    expect(anchor?.at.toISOString()).toBe("2026-11-20T10:00:00.000Z");
  });

  it("still re-anchors when a later distinct stage and re-entry follow", () => {
    const anchor = latestStatusEpisodeAnchor(
      [
        event("g1", "shipping_sg", "2026-11-10T02:00:00Z"),
        event("g2", "delivered_checked", "2026-11-15T02:00:00Z"),
        event("g3", "shipping_sg", "2026-11-20T02:00:00Z"),
      ],
      "shipping_sg",
    );
    expect(anchor?.eventId).toBe("g3");
  });

  it("returns null when the latest timestamp group has no current-status event", () => {
    const at = "2026-11-20T10:00:00Z";
    const anchor = latestStatusEpisodeAnchor(
      [
        event("h1", "shipping_sg", "2026-11-10T02:00:00Z"),
        event("h9", "sent_logistic", at),
        event("h2", "po_ready", at),
      ],
      "shipping_sg",
    );
    expect(anchor).toBeNull();
  });
});

describe("leadReminder", () => {
  const lead = {
    id: "11111111-1111-1111-1111-111111111111",
    name: "QA Lead",
    lead_ref: "L-001",
    funnel_stage: "Activate Lead – Short Term" as const,
    last_outcome: "Awaiting Customer" as const,
    next_action_date: "2026-11-30",
  };

  it("derives the actual action and anchors on the next action date", () => {
    const r = leadReminder(lead, cfg({ key: "lead_next_action" }), TODAY);
    expect(r).not.toBeNull();
    expect(r!.action).toBe("Follow-Up");
    expect(r!.anchorKey).toBe("2026-11-30");
    expect(r!.initialDue).toBe("2026-11-30");
    expect(r!.group).toBe("today");
    expect(r!.isDue).toBe(true);
    expect(r!.href).toBe(`/leads/${lead.id}`);
  });

  it("adds the configured delay without mutating the anchor", () => {
    const r = leadReminder(
      lead,
      cfg({ key: "lead_next_action", delayDays: 3 }),
      TODAY,
    );
    expect(r!.initialDue).toBe("2026-12-03");
    expect(r!.anchorKey).toBe("2026-11-30");
    expect(r!.group).toBe("upcoming");
  });

  it("returns null for leads with no next action date", () => {
    const r = leadReminder(
      { ...lead, next_action_date: null },
      cfg({ key: "lead_next_action" }),
      TODAY,
    );
    expect(r).toBeNull();
  });

  it("excludes terminal and declined leads", () => {
    for (const [stage, outcome] of [
      ["Won", null],
      ["Lost", null],
      ["Not Qualified", null],
      ["Send Quotation", "Customer Declined"],
    ] as const) {
      const r = leadReminder(
        { ...lead, funnel_stage: stage, last_outcome: outcome },
        cfg({ key: "lead_next_action" }),
        TODAY,
      );
      expect(r).toBeNull();
    }
  });

  it("returns null when the rule is disabled", () => {
    const r = leadReminder(
      lead,
      cfg({ key: "lead_next_action", enabled: false }),
      TODAY,
    );
    expect(r).toBeNull();
  });
});

describe("orderReminder", () => {
  const order = {
    id: "22222222-2222-2222-2222-222222222222",
    display_id: "DW-001",
    order_reference: "POREF123",
    customer_name: "QA Customer",
    current_status: "po_ready" as const,
  };
  const events = [
    event("e1", "deposit_received", "2026-11-01T02:00:00Z"),
    event("e2", "po_ready", "2026-11-27T02:00:00Z"),
  ];

  it("derives a due reminder from the current stage episode", () => {
    const r = orderReminder(
      order,
      events,
      cfg({ key: "po_ready" }),
      { hasActiveFulfilment: false, reference: "POREF123" },
      TODAY,
    );
    expect(r).not.toBeNull();
    expect(r!.action).toBe("Send to vendor");
    expect(r!.anchorKey).toBe("e2");
    expect(r!.anchorDate).toBe("2026-11-27");
    expect(r!.initialDue).toBe("2026-11-27");
    expect(r!.group).toBe("overdue");
    expect(r!.href).toBe(`/orders/${order.id}`);
  });

  it("converts the anchor instant to the Singapore calendar date", () => {
    // 18:00 UTC is already the next day in Singapore.
    const lateEvents = [
      event("e9", "po_ready", "2026-11-27T18:00:00Z"),
    ];
    const r = orderReminder(
      order,
      lateEvents,
      cfg({ key: "po_ready" }),
      { hasActiveFulfilment: false, reference: "POREF123" },
      TODAY,
    );
    expect(r!.anchorDate).toBe("2026-11-28");
    expect(r!.initialDue).toBe("2026-11-28");
  });

  it("returns null when the current status does not match the rule stage", () => {
    const r = orderReminder(
      { ...order, current_status: "sent_to_vendor" },
      [
        event("e1", "po_ready", "2026-11-27T02:00:00Z"),
        event("e2", "sent_to_vendor", "2026-11-28T02:00:00Z"),
      ],
      cfg({ key: "po_ready" }),
      { hasActiveFulfilment: false, reference: "POREF123" },
      TODAY,
    );
    expect(r).toBeNull();
  });

  it("suppresses delivered_checked while an active fulfilment exists", () => {
    const delivered = { ...order, current_status: "delivered_checked" as const };
    const ev = [event("e1", "delivered_checked", "2026-11-27T02:00:00Z")];
    const rule = cfg({ key: "delivered_checked" });
    expect(
      orderReminder(
        delivered,
        ev,
        rule,
        { hasActiveFulfilment: true, reference: "POREF123" },
        TODAY,
      ),
    ).toBeNull();
    expect(
      orderReminder(
        delivered,
        ev,
        rule,
        { hasActiveFulfilment: false, reference: "POREF123" },
        TODAY,
      ),
    ).not.toBeNull();
  });

  it("returns null when the rule is disabled", () => {
    const r = orderReminder(
      order,
      events,
      cfg({ key: "po_ready", enabled: false }),
      { hasActiveFulfilment: false, reference: "POREF123" },
      TODAY,
    );
    expect(r).toBeNull();
  });

  it("returns null without a reliable anchor", () => {
    const r = orderReminder(
      order,
      [event("e1", "sent_to_vendor", "2026-11-27T02:00:00Z")],
      cfg({ key: "po_ready" }),
      { hasActiveFulfilment: false, reference: "POREF123" },
      TODAY,
    );
    expect(r).toBeNull();
  });
});

describe("reminderKeyOf and receipts", () => {
  it("changes when the occurrence boundary advances", () => {
    const base = {
      ruleKey: "po_ready" as const,
      entityId: "e",
      anchorKey: "a",
    };
    const k1 = reminderKeyOf({ ...base, occurrenceDue: "2026-11-01" });
    const k2 = reminderKeyOf({ ...base, occurrenceDue: "2026-11-08" });
    expect(k1).not.toBe(k2);
  });

  it("changes when the anchor episode changes", () => {
    const base = {
      ruleKey: "po_ready" as const,
      entityId: "e",
      occurrenceDue: "2026-11-01",
    };
    expect(reminderKeyOf({ ...base, anchorKey: "e2" })).not.toBe(
      reminderKeyOf({ ...base, anchorKey: "e4" }),
    );
  });
});

describe("sortReminders", () => {
  const base = {
    ruleKey: "po_ready" as const,
    ruleLabel: "x",
    fn: "postsales" as const,
    entityKind: "order" as const,
    entityId: "x",
    action: "x",
    customerName: "x",
    href: "/orders/x",
    anchorKey: "a",
    anchorDate: "2026-11-01",
    occurrenceDue: "2026-11-01",
    isDue: true,
  };
  it("orders overdue before today before upcoming, then initial due", () => {
    const rows = sortReminders([
      {
        ...base,
        key: "k3",
        reference: "B",
        initialDue: "2026-12-01",
        group: "upcoming",
      },
      {
        ...base,
        key: "k1",
        reference: "A",
        initialDue: "2026-11-20",
        group: "overdue",
      },
      {
        ...base,
        key: "k2",
        reference: "C",
        initialDue: "2026-11-30",
        group: "today",
      },
    ]);
    expect(rows.map((r) => r.key)).toEqual(["k1", "k2", "k3"]);
  });
});
