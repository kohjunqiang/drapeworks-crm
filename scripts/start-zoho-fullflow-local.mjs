// scripts/start-zoho-fullflow-local.mjs
//
// Local QA launcher for the FULL Zoho journey on the stateful fake provider:
// customer contact create/confirm → quotation save/sync/send/PDF → invoice
// create/PDF → deposit payment → status → manufacturing → reload.
//
// Same sanitized-env pattern as start-invoice-journey-local.mjs, plus:
//   * separate build dir + port (3006) so it can coexist with both other
//     local instances;
//   * ZOHO_CONNECTION_ENV=local-fixture + fixture token key, matching the
//     zoho_connections row written by scripts/seed-zoho-fullflow-local.ts;
//   * all ZOHO_* config the connection/books modules require at runtime
//     (oauth client identity, CRM-key field + template, payment account) —
//     all fixture values, no real credentials exist here;
//   * NODE_OPTIONS --import of scripts/fake-zoho-provider.mjs, a STATEFUL
//     in-memory Zoho Books emulation: every write the app legitimately makes
//     is recorded, reads reflect them, and control http://127.0.0.1:4319
//     exposes /requests /state /inject /reset for failure-injection QA.
//
// Run AFTER: setup-priority-local.ts, seed-local-admin.ts,
//            seed-zoho-fullflow-local.ts
// Then open: http://localhost:3006/orders/00000000-0000-4000-8000-0000000000f5

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'dotenv';

const fixture = JSON.parse(
  readFileSync(fileURLToPath(new URL('./fixtures/invoice-journey-fixture.json', import.meta.url))),
);
const preload = new URL('./fake-zoho-fetch.mjs', import.meta.url).href;

const env = { ...process.env };
for (const file of ['.env', '.env.local', '.env.development', '.env.development.local']) {
  let values = {};
  try { values = parse(readFileSync(file)); } catch {}
  for (const key of Object.keys(values)) env[key] = '';
}
for (const key of Object.keys(env)) {
  if (/^(SUPABASE|NEXT_PUBLIC_SUPABASE|GOOGLE_|ZOHO_|TELEGRAM_|DATABASE_)/.test(key)) env[key] = '';
}
Object.assign(env, {
  DATABASE_URL: 'postgresql://127.0.0.1:55439/drapeworks_priority_local',
  DATABASE_POOL_MAX: '3', LOCAL_DEV_AUTH_BYPASS: '1',
  NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:4319',
  SUPABASE_SERVICE_ROLE_KEY: 'local-fixture-service-role',
  NEXT_PUBLIC_SUPABASE_ANON_KEY: 'local-test-only',
  NEXT_PUBLIC_SITE_URL: 'http://localhost:3006',
  NEXT_TELEMETRY_DISABLED: '1', NEXT_BUILD_DIR: '.next-fullflow',
  ZOHO_CONNECTION_ENV: fixture.environment,
  ZOHO_TOKEN_ENCRYPTION_KEY: fixture.tokenEncryptionKeyBase64,
  ZOHO_OAUTH_CLIENT_ID: 'fixture-client-id',
  ZOHO_OAUTH_CLIENT_SECRET: 'fixture-client-secret',
  ZOHO_ESTIMATE_CRM_KEY_API_NAME: 'cf_crm_quote_key',
  ZOHO_ESTIMATE_CRM_KEY_ID: 'fixture-field-id',
  ZOHO_ESTIMATE_TEMPLATE_ID: 'fixture-template-id',
  ZOHO_PAYMENT_ACCOUNT_ID: '999001',
  NODE_OPTIONS: `--import ${preload}`,
});
const providerEnv = { ...env, NODE_OPTIONS: '' };
const provider = spawn(process.execPath, ['scripts/fake-zoho-provider.mjs'], { env: providerEnv, stdio: 'inherit' });
let child;
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  child?.kill('SIGTERM'); provider.kill('SIGTERM');
  setTimeout(() => { child?.kill('SIGKILL'); provider.kill('SIGKILL'); process.exit(code); }, 1500).unref();
}
provider.on('exit', code => { if (!stopping) stop(code || 1); });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop());
try {
  let ready = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    if (provider.exitCode !== null) throw new Error('Local provider exited before startup');
    try { const response = await fetch('http://127.0.0.1:4319/health'); ready = response.ok && (await response.json()).fixture === 'zoho-fullflow'; } catch {}
    if (ready) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!ready) throw new Error('Local provider failed readiness');
  child = spawn(process.execPath,
    ['node_modules/next/dist/bin/next', ...(process.argv.includes('--build') ? ['build'] : ['dev', '--hostname', '127.0.0.1', '--port', '3006'])],
    { env, stdio: 'inherit' });
  child.on('exit', code => stop(code ?? 0));
} catch (error) { console.error(error); stop(1); }
