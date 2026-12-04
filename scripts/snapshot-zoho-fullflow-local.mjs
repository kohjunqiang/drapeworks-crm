// Explicit test-only state transfer for a coordinated simulator restart.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
const [mode, rawPath = '/private/tmp/drapeworks-zoho-provider-snapshot.json'] = process.argv.slice(2);
const path = resolve(rawPath);
if (!path.startsWith('/private/tmp/') && !path.startsWith('/tmp/')) throw new Error('Snapshot must remain in a temporary directory');
const base = 'http://127.0.0.1:4319';
async function json(route) {
  const response = await fetch(base + route, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Local provider ${route}: ${response.status}`);
  return response.json();
}
if (mode === 'capture') {
  const health = await json('/health');
  if (health.fixture !== 'zoho-fullflow') throw new Error('Not the isolated Zoho fixture');
  const state = await json('/state'), requests = await json('/requests');
  const storageContents = [];
  for (const key of state.storage) {
    const response = await fetch(`${base}/storage/v1/object/sign/${encodeURI(key)}?token=local-fixture`);
    if (!response.ok) throw new Error(`Could not snapshot fixture object ${key}`);
    storageContents.push({ key, base64: Buffer.from(await response.arrayBuffer()).toString('base64') });
  }
  writeFileSync(path, JSON.stringify({ fixture:'zoho-fullflow',version:1,state,requests,storageContents }), { mode:0o600 });
  console.log(`Captured ${state.contacts.length} contacts, ${state.estimates.length} estimates, ${state.invoices.length} invoices, ${state.payments.length} payments, ${requests.length} requests and ${storageContents.length} objects`);
} else if (mode === 'restore') {
  const snapshot = JSON.parse(readFileSync(path, 'utf8'));
  const response = await fetch(base + '/restore', { method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(snapshot),signal:AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(await response.text());
  console.log(await response.json());
} else throw new Error('Usage: snapshot-zoho-fullflow-local.mjs capture|restore [temporary-path]');
