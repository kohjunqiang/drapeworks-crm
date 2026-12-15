import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import {
  ensureReminderWorkTaskState,
  insertReminderWorkAuditEvent,
  recordReminderWorkDepositDate,
  writeReminderWorkStreamAssignment,
  writeReminderWorkTaskAssignment,
} from "./work-mutations";
import type { ReminderWorkExecutor } from "./work-source";
import type { ReminderWorkTask } from "./work-types";

type Operation = {
  kind: string;
  table: string;
  method: string;
  args: unknown[];
};

function makeQuery(
  kind: string,
  table: string,
  result: unknown,
  operations: Operation[],
) {
  const query: object = new Proxy(
    {},
    {
      get(_target, property) {
        const method = String(property);
        if (
          method === "execute" ||
          method === "executeTakeFirst" ||
          method === "executeTakeFirstOrThrow"
        ) {
          return async () => {
            operations.push({ kind, table, method, args: [] });
            if (method === "executeTakeFirstOrThrow" && result === undefined) {
              throw new Error("missing fake result");
            }
            return result;
          };
        }
        return (...args: unknown[]) => {
          operations.push({ kind, table, method, args });
          return query;
        };
      },
    },
  );
  return query;
}

function fakeExecutor(results: unknown[]) {
  const operations: Operation[] = [];
  let index = 0;
  const next = () => results[index++];
  const executor = {
    selectFrom(table: string) {
      return makeQuery("select", table, next(), operations);
    },
    insertInto(table: string) {
      return makeQuery("insert", table, next(), operations);
    },
    updateTable(table: string) {
      return makeQuery("update", table, next(), operations);
    },
  };
  return {
    executor: executor as unknown as ReminderWorkExecutor,
    operations,
  };
}

function taskFixture(): ReminderWorkTask {
  return {
    entityKind: "appointment",
    entityId: "00000000-0000-4000-8000-000000000102",
    episodeKey: "cycle:1:followup:2026-12-01",
    milestone: "appointment_followup",
    stateKey: "appointment|00000000-0000-4000-8000-000000000102|cycle:1:followup:2026-12-01|appointment_followup",
    stage: "post_appointment",
    responsibility: "consultation_sales",
    action: "Follow up after consultation",
    customerName: "QA Lead",
    reference: "L-001",
    href: "/leads/lead-1",
    anchorDate: "2026-11-01",
    initialDueOn: "2026-12-01",
    dueOn: "2026-12-01",
    schedule: { kind: "followup_checkpoint", checkpointDates: ["2026-12-01"] },
    elapsedDays: 45,
    overdueDays: 0,
    isDue: true,
    group: "today",
    escalatesOn: "2026-12-04",
    escalated: false,
    completion: { status: "open" },
    completionReadiness: {
      action: "log_followup",
      ready: true,
      requirements: [],
      handoverResponsibility: null,
    },
    assignment: {
      assigneeProfileId: null,
      source: "shared_unclaimed",
      claimInheritsOrderStream: false,
      eligibleProfileIds: [],
      staffingGap: false,
      ownershipVersion: 0,
      streamOwnershipVersion: 0,
    },
    blockedBy: [],
  };
}

function expectJsonbBinding(value: unknown, expectedJson: string): void {
  const node = (value as {
    toOperationNode: () => {
      kind: string;
      sqlFragments?: readonly string[];
      parameters?: ReadonlyArray<{ kind: string; value?: unknown }>;
    };
  }).toOperationNode();
  expect(node.kind).toBe("RawNode");
  expect(node.sqlFragments).toEqual(["cast(", " as jsonb)"]);
  expect(node.parameters).toHaveLength(1);
  expect(node.parameters?.[0]).toMatchObject({
    kind: "ValueNode",
    value: expectedJson,
  });
}

describe("reminder work persistence mutations", () => {
  it("materialises auto task state without freezing derived ownership", async () => {
    const row = { id: "state-1", ownership_version: 0 };
    const { executor, operations } = fakeExecutor([undefined, {}, row]);
    await expect(ensureReminderWorkTaskState(executor, taskFixture())).resolves.toBe(row);
    const insert = operations.find(
      (operation) => operation.kind === "insert" && operation.method === "values",
    );
    expect(insert?.args[0]).toMatchObject({
      assignment_mode: "auto",
      assignee_profile_id: null,
      ownership_version: 0,
      responsibility: "consultation_sales",
    });
  });

  it.each([
    ["arrays", [{ profileId: "profile-1", responsibility: "logistics" }]],
    ["objects", { enabledMilestones: ["shipping_arrangement"], version: 2 }],
    ["strings", "shipping_arrangement"],
    ["numbers", 7],
    ["booleans", false],
    ["null", null],
  ] as const)("binds audit %s as jsonb-cast strings", async (_label, before) => {
    const { executor, operations } = fakeExecutor([undefined]);
    await insertReminderWorkAuditEvent(executor, {
      eventKind: "responsibility_coverage_changed",
      subjectKey: "audit-json",
      actorProfileId: "actor-1",
      before,
    });
    const insert = operations.find(
      (operation) => operation.kind === "insert" && operation.method === "values",
    );
    const values = insert?.args[0] as { before: unknown; after: unknown };
    expect(Array.isArray(values.before)).toBe(false);
    expectJsonbBinding(values.before, JSON.stringify(before));
    expect(values.after).toBeNull();
  });

  it("writes task assignment as a compare-and-set ownership change", async () => {
    const { executor, operations } = fakeExecutor([{ numUpdatedRows: 1 }]);
    await expect(
      writeReminderWorkTaskAssignment(executor, {
        key: taskFixture(),
        responsibility: "consultation_sales",
        assigneeProfileId: null,
        expectedVersion: 2,
        nextVersion: 3,
        actorProfileId: "actor-1",
        at: new Date("2026-12-16T01:00:00Z"),
      }),
    ).resolves.toBe(true);
    const set = operations.find((operation) => operation.method === "set");
    expect(set?.args[0]).toMatchObject({
      responsibility: "consultation_sales",
      assignment_mode: "shared",
      assignee_profile_id: null,
      ownership_version: 3,
      assigned_by: "actor-1",
    });
    const versionGuard = operations
      .filter((operation) => operation.method === "where")
      .some((operation) => operation.args[0] === "ownership_version" && operation.args[2] === 2);
    expect(versionGuard).toBe(true);
  });

  it("uses the follow-up sequence stream episode rather than one checkpoint episode", async () => {
    const streamRow = {
      assignment_mode: "manual",
      assignee_profile_id: "owner-1",
      ownership_version: 1,
    };
    const { executor, operations } = fakeExecutor([undefined, streamRow]);
    await expect(
      writeReminderWorkStreamAssignment(executor, {
        key: taskFixture(),
        responsibility: "consultation_sales",
        assigneeProfileId: "owner-1",
        actorProfileId: "admin-1",
      }),
    ).resolves.toMatchObject({ after: streamRow });
    const insert = operations.find(
      (operation) => operation.kind === "insert" && operation.method === "values",
    );
    expect(insert?.args[0]).toMatchObject({
      episode_key: "cycle:1",
      assignment_mode: "manual",
      assignee_profile_id: "owner-1",
      ownership_version: 1,
    });
  });

  it("supersedes an existing deposit date before inserting its correction", async () => {
    const target = {
      kind: "deposit" as const,
      targetKey: "deposit|order-1|episode-1",
      orderId: "order-1",
      reference: "DW-001",
      episodeKey: "episode-1",
      orderPaymentId: "payment-1",
      recordId: "row-1",
      updatedAt: "2026-12-01T00:00:00.000Z",
      actualReceivedOn: "2026-11-30",
    };
    const { executor, operations } = fakeExecutor([
      { numUpdatedRows: 1 },
      { id: "row-2" },
    ]);
    await expect(
      recordReminderWorkDepositDate(executor, {
        target,
        actualReceivedOn: "2026-12-01",
        reason: "Bank slip correction",
        actorProfileId: "admin-1",
      }),
    ).resolves.toEqual({ id: "row-2" });
    const supersede = operations.find((operation) => operation.method === "set");
    expect(supersede?.args[0]).toMatchObject({
      superseded_by: "admin-1",
      supersede_reason: "Bank slip correction",
    });
    const insert = operations.find(
      (operation) => operation.kind === "insert" && operation.method === "values",
    );
    expect(insert?.args[0]).toMatchObject({
      order_id: "order-1",
      order_payment_id: "payment-1",
      episode_key: "episode-1",
      actual_received_on: "2026-12-01",
    });
  });

  it("does not insert a deposit correction when the expected active row is stale", async () => {
    const target = {
      kind: "deposit" as const,
      targetKey: "deposit|order-1|episode-1",
      orderId: "order-1",
      reference: "DW-001",
      episodeKey: "episode-1",
      orderPaymentId: null,
      recordId: "row-1",
      updatedAt: "2026-12-01T00:00:00.000Z",
      actualReceivedOn: "2026-11-30",
    };
    const { executor, operations } = fakeExecutor([{ numUpdatedRows: 0 }]);
    await expect(
      recordReminderWorkDepositDate(executor, {
        target,
        actualReceivedOn: "2026-12-01",
        reason: "Bank slip correction",
        actorProfileId: "admin-1",
      }),
    ).resolves.toBeNull();
    expect(operations.some((operation) => operation.kind === "insert")).toBe(false);
  });
});
