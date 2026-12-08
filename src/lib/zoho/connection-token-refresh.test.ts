import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  selectFrom: vi.fn(),
  updateTable: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db/kysely", () => ({
  db: {
    transaction: mocks.transaction,
    selectFrom: mocks.selectFrom,
    updateTable: mocks.updateTable,
  },
}));

import { decryptZohoToken, encryptZohoToken } from "./crypto";
import { getZohoAccessContext } from "./connection";

const ENV = "connection-unit";
const AAD = `drapeworks:zoho-books:v1:${ENV}`;

type TestConnectionRow = Record<string, unknown> & {
  id: string;
  environment: string;
  status: string;
  token_version: number;
};
type Condition = { column: string; operator: string; value: unknown };
type SelectBuilder = {
  selectAll: () => SelectBuilder;
  where: (column: string, operator: string, value: unknown) => SelectBuilder;
  executeTakeFirst: () => Promise<TestConnectionRow | undefined>;
};
type UpdateBuilder = {
  set: (values: Record<string, unknown>) => UpdateBuilder;
  where: (column: string, operator: string, value: unknown) => UpdateBuilder;
  returningAll: () => UpdateBuilder;
  executeTakeFirst: () => Promise<TestConnectionRow | undefined>;
  execute: () => Promise<unknown[]>;
};

let currentRow: TestConnectionRow | undefined;

function matches(row: TestConnectionRow, conditions: Condition[]): boolean {
  return conditions.every(({ column, operator, value }) => {
    if (operator === "=") return row[column] === value;
    if (operator === "in") return Array.isArray(value) && value.includes(row[column]);
    throw new Error(`Unsupported test operator: ${operator}`);
  });
}

function makeSelectBuilder(): SelectBuilder {
  const conditions: Condition[] = [];
  const builder: SelectBuilder = {
    selectAll: () => builder,
    where: (column, operator, value) => {
      conditions.push({ column, operator, value });
      return builder;
    },
    executeTakeFirst: async () => currentRow && matches(currentRow, conditions) ? { ...currentRow } : undefined,
  };
  return builder;
}

function makeUpdateBuilder(): UpdateBuilder {
  const conditions: Condition[] = [];
  let patch: Record<string, unknown> = {};
  const apply = () => {
    if (!currentRow || !matches(currentRow, conditions)) return undefined;
    currentRow = { ...currentRow, ...patch };
    return { ...currentRow };
  };
  const builder: UpdateBuilder = {
    set: (values) => {
      patch = values;
      return builder;
    },
    where: (column, operator, value) => {
      conditions.push({ column, operator, value });
      return builder;
    },
    returningAll: () => builder,
    executeTakeFirst: async () => apply(),
    execute: async () => {
      apply();
      return [];
    },
  };
  return builder;
}

function accessTokenFields(accessToken: string, expiresAt: Date) {
  const encrypted = encryptZohoToken(accessToken, AAD);
  return {
    access_token_ciphertext: encrypted.ciphertext,
    access_token_nonce: encrypted.nonce,
    access_token_tag: encrypted.tag,
    access_token_expires_at: expiresAt,
  };
}

function fixtureRow(overrides: Partial<TestConnectionRow> = {}): TestConnectionRow {
  const refresh = encryptZohoToken("unit-refresh", AAD);
  return {
    id: "connection-1",
    environment: ENV,
    status: "connected",
    accounts_server: "https://accounts.zoho.com",
    api_domain: "https://www.zohoapis.com",
    organization_id: "org-test",
    estimate_crm_key_api_name: "cf_crm_quote_key",
    estimate_crm_key_id: "field-id",
    estimate_template_id: "template-id",
    requested_scopes: [],
    refresh_token_ciphertext: refresh.ciphertext,
    refresh_token_nonce: refresh.nonce,
    refresh_token_tag: refresh.tag,
    ...accessTokenFields("unit-access", new Date(Date.now() - 1_000)),
    token_version: 1,
    last_error: null,
    ...overrides,
  };
}

function externallyStoreAccessToken(accessToken: string, tokenVersion: number) {
  if (!currentRow) throw new Error("test row is not seeded");
  currentRow = {
    ...currentRow,
    ...accessTokenFields(accessToken, new Date(Date.now() + 3_600_000)),
    token_version: tokenVersion,
    status: "connected",
    last_error: null,
  };
}

function storedAccessToken(): string {
  if (!currentRow) throw new Error("test row is not seeded");
  return decryptZohoToken({
    ciphertext: String(currentRow.access_token_ciphertext),
    nonce: String(currentRow.access_token_nonce),
    tag: String(currentRow.access_token_tag),
  }, AAD);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.ZOHO_CONNECTION_ENV = ENV;
  process.env.ZOHO_TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  process.env.ZOHO_OAUTH_CLIENT_ID = "client";
  process.env.ZOHO_OAUTH_CLIENT_SECRET = "secret";
  currentRow = fixtureRow();
  mocks.transaction.mockImplementation(() => {
    throw new Error("getZohoAccessContext must not open a transaction");
  });
  mocks.selectFrom.mockImplementation((table: string) => {
    if (table !== "zoho_connections") throw new Error(`unexpected table ${table}`);
    return makeSelectBuilder();
  });
  mocks.updateTable.mockImplementation((table: string) => {
    if (table !== "zoho_connections") throw new Error(`unexpected table ${table}`);
    return makeUpdateBuilder();
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("getZohoAccessContext token refresh", () => {
  it("refreshes without opening a transaction", async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ access_token: "rotated-access", expires_in: 3600 }));
    vi.stubGlobal("fetch", fetchMock);

    const context = await getZohoAccessContext();

    expect(context.accessToken).toBe("rotated-access");
    expect(context.tokenVersion).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(currentRow?.token_version).toBe(2);
  });

  it("retries when setup fails before the Zoho refresh request", async () => {
    delete process.env.ZOHO_OAUTH_CLIENT_ID;
    const fetchMock = vi.fn(async () => jsonResponse({ access_token: "rotated-access", expires_in: 3600 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(getZohoAccessContext()).rejects.toThrow("ZOHO_OAUTH_CLIENT_ID is not configured");
    expect(fetchMock).not.toHaveBeenCalled();

    process.env.ZOHO_OAUTH_CLIENT_ID = "client";

    const context = await getZohoAccessContext();

    expect(context.accessToken).toBe("rotated-access");
    expect(context.tokenVersion).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("shares one Zoho refresh fetch between concurrent callers", async () => {
    const fetchMock = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return jsonResponse({ access_token: "rotated-access", expires_in: 3600 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const contexts = await Promise.all(Array.from({ length: 10 }, () => getZohoAccessContext()));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(contexts).toHaveLength(10);
    for (const context of contexts) {
      expect(context.accessToken).toBe("rotated-access");
      expect(context.tokenVersion).toBe(2);
    }
  });

  it("returns the stored newer token when another writer wins the compare-and-set", async () => {
    const fetchMock = vi.fn(async () => {
      externallyStoreAccessToken("external-access", 2);
      return jsonResponse({ access_token: "rotated-access", expires_in: 3600 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const context = await getZohoAccessContext();

    expect(context.accessToken).toBe("external-access");
    expect(context.tokenVersion).toBe(2);
    expect(storedAccessToken()).toBe("external-access");
    expect(currentRow?.token_version).toBe(2);
  });

  it("does not refresh for a stale token version when the stored version is newer", async () => {
    currentRow = {
      ...fixtureRow({ token_version: 2 }),
      ...accessTokenFields("stored-access", new Date(Date.now() + 3_600_000)),
    };
    const fetchMock = vi.fn(async () => jsonResponse({ access_token: "rotated-access", expires_in: 3600 }));
    vi.stubGlobal("fetch", fetchMock);

    const context = await getZohoAccessContext({ staleTokenVersion: 1 });

    expect(context.accessToken).toBe("stored-access");
    expect(context.tokenVersion).toBe(2);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not clobber a reconnect that bumped token_version before invalid_grant arrived", async () => {
    const fetchMock = vi.fn(async () => {
      externallyStoreAccessToken("reconnected-access", 2);
      return jsonResponse({ error: "invalid_grant" }, 400);
    });
    vi.stubGlobal("fetch", fetchMock);

    await expect(getZohoAccessContext()).rejects.toThrow("Zoho authorization must be renewed (invalid_grant)");

    expect(currentRow?.status).toBe("connected");
    expect(currentRow?.token_version).toBe(2);
    expect(storedAccessToken()).toBe("reconnected-access");
  });
});
