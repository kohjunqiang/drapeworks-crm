// Initialize the default installation crew's PINs on an explicitly selected
// database. Supply two lines via redirected stdin and set DATABASE_URL directly.
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { Client } from "pg";

const DEFAULT_CREW = "00000000-0000-4000-8000-000000000001";
const OPTIONS = { N: 16_384, r: 8, p: 1 };
const FORMAT = ["scrypt", String(OPTIONS.N), String(OPTIONS.r), String(OPTIONS.p)].join("$");
const KEY_BYTES = 64;
const SALT_BYTES = 16;

function target(): { url: URL; production: boolean } {
  const flags = process.argv.slice(2);
  const production = flags.length === 1 && flags[0] === "--production";
  if (flags.length !== 0 && !production) throw new Error("Invalid arguments");

  const url = new URL(process.env.DATABASE_URL ?? "");
  if (url.protocol !== "postgresql:" || url.hash) throw new Error("Invalid database URL");
  for (const [key, value] of url.searchParams) {
    if (key !== "sslmode" || value !== (production ? "require" : "disable")) {
      throw new Error("Invalid database URL parameters");
    }
  }
  url.search = "";

  if (production) {
    if (
      !/^[a-z0-9-]+\.pooler\.supabase\.com$/.test(url.hostname) ||
      !["5432", "6543"].includes(url.port || "5432") ||
      url.pathname !== "/postgres" || !url.username || !url.password
    ) {
      throw new Error("Expected a Supabase pooler endpoint");
    }
  } else if (
    url.hostname !== "127.0.0.1" || url.port !== "55439" ||
    url.pathname !== "/dw_fullschedule_local"
  ) {
    throw new Error("Expected the disposable local fixture database");
  }
  return { url, production };
}

async function readPins(): Promise<[string, string]> {
  if (process.stdin.isTTY) throw new Error("Redirect standard input");
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    if (typeof chunk !== "string" || input.length + chunk.length > 12) {
      throw new Error("Expected two PINs");
    }
    input += chunk;
  }

  const match = /^(\d{4})\r?\n(\d{4})(?:\r?\n)?$/.exec(input);
  if (!match || match[0].length !== input.length || match[1] === match[2]) {
    throw new Error("Expected two distinct PINs");
  }
  return [match[1], match[2]];
}

// Next resolves the app's server-only auth module through its bundler. Use
// the same salt, standard scrypt parameters and encoding in this standalone CLI.
function derive(pin: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(pin, salt, KEY_BYTES, OPTIONS, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

async function hash(pin: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await derive(pin, salt);
  return [FORMAT, salt.toString("base64url"), key.toString("base64url")].join("$");
}

async function matchesPin(pin: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts.slice(0, 4).join("$") !== FORMAT) return false;
  const salt = Buffer.from(parts[4], "base64url");
  const expected = Buffer.from(parts[5], "base64url");
  if (salt.length !== SALT_BYTES || expected.length !== KEY_BYTES) return false;
  return timingSafeEqual(await derive(pin, salt), expected);
}

async function main() {
  const { url, production } = target();
  const pins = await readPins();
  const hashes = await Promise.all(pins.map(hash));
  const client = new Client({
    connectionString: url.toString(),
    connectionTimeoutMillis: 10_000,
    ssl: production ? { rejectUnauthorized: true } : false,
  });

  try {
    await client.connect();
    if (!production) {
      const check = await client.query<{ name: string; port: number }>(
        "select current_database() as name, inet_server_port() as port",
      );
      if (check.rows[0]?.name !== "dw_fullschedule_local" || check.rows[0].port !== 55439) {
        throw new Error("Connected to the wrong database");
      }
    }

    await client.query("begin");
    try {
      // Match lockSchedule so staff cannot rotate PINs during initialization.
      await client.query("select pg_advisory_xact_lock(81720261216)");
      const result = await client.query<{ pin_hashes: string[] }>(
        `update public.installation_crews
            set pin_hashes = $2::text[]
          where id = $1::uuid and active is true and cardinality(pin_hashes) = 0
          returning pin_hashes`,
        [DEFAULT_CREW, hashes],
      );
      const stored = result.rows[0]?.pin_hashes;
      if (stored?.length !== 2) throw new Error("Default crew is missing or configured");
      const verified = await Promise.all(pins.map((pin, index) => matchesPin(pin, stored[index])));
      if (!verified.every(Boolean)) throw new Error("PIN verification failed");
      await client.query("commit");
    } catch {
      await client.query("rollback");
      throw new Error("PIN configuration failed");
    }
  } finally {
    await client.end();
  }
}

main().catch(() => {
  process.exitCode = 1;
});
