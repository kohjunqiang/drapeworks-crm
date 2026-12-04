// Transport contract smoke: its own ephemeral loopback provider, no database.
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
const child = spawn(process.execPath, [fileURLToPath(new URL('./fake-zoho-provider.mjs', import.meta.url))], {
  env: { PATH: process.env.PATH, FAKE_ZOHO_PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'],
});
let stderr = '';
child.stderr.on('data', chunk => { stderr += chunk; });
try {
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Fixture startup timeout')), 5000);
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Fixture exited ${code}: ${stderr}`)); });
    child.stdout.on('data', chunk => {
      const match = String(chunk).match(/ready on 127\.0\.0\.1:(\d+)/);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    });
  });
  async function proxy(path, method = 'GET', body) {
    return fetch(`http://127.0.0.1:${port}/proxy`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: `https://www.zohoapis.com/books/v3${path}`, method, body: body ? JSON.stringify(body) : null }),
      signal: AbortSignal.timeout(5000),
    });
  }
  const created = await proxy('/estimates', 'POST', {
    customer_id: 'fixture-customer', custom_fields: [{ customfield_id: 'fixture-field-id', value: 'crm-smoke-key' }],
    line_items: [{ name: 'QA item', quantity: 1, rate: 100 }],
  });
  assert.equal(created.status, 200);
  const { estimate } = await created.json();
  const list = await (await proxy('/estimates?customer_id=fixture-customer')).json();
  assert.equal(list.estimates.length, 1);
  assert.equal(list.estimates[0].cf_crm_quote_key, 'crm-smoke-key');
  const response = await proxy(`/estimates/pdf?estimate_ids=${estimate.estimate_id}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/pdf');
  const pdf = Buffer.from(await response.arrayBuffer()).toString();
  assert.ok(pdf.startsWith('%PDF-1.4'));
  const xrefOffset = Number(pdf.match(/startxref\n(\d+)/)?.[1]);
  assert.ok(pdf.slice(xrefOffset).startsWith('xref\n0 6\n'));
  const offsets = [...pdf.matchAll(/^(\d{10}) 00000 n /gm)].map(match => Number(match[1]));
  assert.equal(offsets.length, 5);
  offsets.forEach((offset, index) => assert.ok(pdf.slice(offset).startsWith(`${index + 1} 0 obj`)));
  assert.ok(pdf.endsWith('%%EOF\n'));
  console.log('PASS: estimate customfield_id round trip and batch PDF transport/xref');
} finally {
  if (child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
  }
}
