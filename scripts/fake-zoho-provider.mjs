// Standalone, loopback-only Zoho and Storage simulator. Never imported by Next.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";

const fixture = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("./fixtures/invoice-journey-fixture.json", import.meta.url)),
    "utf8",
  ),
);
const CRM_KEY_API_NAME = process.env.ZOHO_ESTIMATE_CRM_KEY_API_NAME || "cf_crm_quote_key";
const CRM_KEY_ID = process.env.ZOHO_ESTIMATE_CRM_KEY_ID || "fixture-field-id";
const TEMPLATE_ID = process.env.ZOHO_ESTIMATE_TEMPLATE_ID || "fixture-template-id";

// ---------------------------------------------------------------------------
// In-memory Books state
// ---------------------------------------------------------------------------
const seedContacts = () =>
  fixture.contacts.map((c) => ({
    ...c,
    contact_persons: [
      {
        contact_person_id: `cp-${c.contact_id}`,
        contact_id: c.contact_id,
        first_name: c.contact_name,
        salutation: "",
        email: c.email ?? "",
        phone: c.phone ?? "",
        is_primary_contact: true,
      },
    ],
  }));

let contacts;
let estimates;
let invoices;
let payments;
let counters;
const requestLog = [];
const injections = [];
const storage = new Map();

function resetState() {
  contacts = seedContacts();
  estimates = new Map();
  invoices = new Map();
  payments = new Map();
  counters = { contact: 100, person: 100, estimate: 100, invoice: 100, payment: 100, token: 1 };
  requestLog.length = 0;
  injections.length = 0;
  storage.clear();
}
resetState();

const nextId = (kind, prefix) => `${prefix}-${++counters[kind]}`;
const bump = (record) => (record.last_modified_time = `t${Date.now()}`);

// A complete one-page PDF, including accurate object offsets/xref. The fixture
// is visibly synthetic, but can be parsed and rendered by a real PDF viewer.
function fixturePdf(lines = ["Isolated Zoho QA document"]) {
  const escaped = lines.map(line => String(line).replace(/[\\()]/g, "\\$&"));
  const stream = `BT /F1 12 Tf 30 190 Td ${escaped.map((line, index) => `${index ? "0 -20 Td " : ""}(${line}) Tj`).join(" ")} ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 220] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}


function envelope(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
const zohoErr = (message, status = 400) =>
  envelope({ code: 1, message }, status);

// Match the untaxed commercial contract returned by Books, in integer cents.
function recalculate(record) {
  let subtotal = 0;
  record.line_items = (record.line_items || []).map((line, index) => {
    const gross = Math.round(Number(line.rate) * 100 * Number(line.quantity));
    const discount = String(line.discount ?? "0%");
    const reduction = discount.endsWith("%") ? Math.round(gross * Number(discount.slice(0, -1)) / 100) : Math.round(Number(discount) * 100);
    const cents = gross - reduction;
    if (!Number.isFinite(cents)) throw new Error("Invalid fake-provider commercial amount");
    subtotal += cents;
    return { ...line, line_item_id: line.line_item_id ?? `line-${index + 1}`, item_order: index + 1,
      tax_id: line.tax_id ?? "", tax_percentage: 0, tax_amount: 0, discount_amount: reduction / 100, item_total: cents / 100 };
  });
  record.sub_total = record.total = subtotal / 100;
  record.tax_total = 0;
  record.balance = Math.round((record.total - (record.payment_made || 0) - (record.credits_applied || 0) - (record.write_off_amount || 0)) * 100) / 100;
  return record;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
function routeBooks(url, method, body) {
  const path = url.pathname;
  const q = url.searchParams;

  if (method === "GET" && path === "/books/v3/organizations") {
    return envelope({
      code: 0,
      organizations: [
        {
          organization_id: fixture.organizationId,
          name: fixture.organizationName,
          currency_code: "SGD",
          country_code: "SG",
          is_default_org: true,
        },
      ],
    });
  }

  if (method === "GET" && path === "/books/v3/settings/fields") {
    const wanted = q.get("field_ids");
    return envelope({
      code: 0,
      fields: [
        {
          field_id: CRM_KEY_ID,
          api_name: CRM_KEY_API_NAME,
          label: "CRM Quote Key",
          data_type: "string",
          is_active: true,
          // Mirrors the production org: the unique flag reads false.
          is_unique: false,
        },
      ].filter((f) => !wanted || wanted.split(",").includes(f.field_id)),
    });
  }

  if (method === "GET" && path === "/books/v3/estimates/templates") {
    return envelope({ code: 0, templates: [{ template_id: TEMPLATE_ID, template_name: "Fixture" }] });
  }

  if (method === "GET" && path === "/books/v3/items") {
    return envelope({
      code: 0,
      items: [
        { item_id: "item-day", name: "Day curtain", description: "Sheer", rate: 450, status: "active" },
        { item_id: "item-night", name: "Night curtain", description: "Blackout", rate: 900, status: "active" },
        { item_id: "item-install", name: "Installation", description: "Per unit", rate: 10, status: "active" },
      ],
    });
  }

  // ---- contacts -----------------------------------------------------------
  if (path === "/books/v3/contacts") {
    if (method === "GET") {
      const needle = (q.get("search_text") || q.get("contact_name") || q.get("contact_name_contains") || "").toLowerCase();
      const list = contacts.filter(
        (c) => !needle || [c.contact_name, c.email, c.phone].some(value => String(value ?? "").toLowerCase().includes(needle)),
      );
      return envelope({ code: 0, contacts: list, page_context: { has_more_page: false } });
    }
    if (method === "POST") {
      const id = nextId("contact", "contact");
      const persons = (body.contact_persons || []).map((person, index) => ({ ...person, contact_id: id, contact_person_id: `cp-${id}-${index}` }));
      const primary = persons.find(person => person.is_primary_contact) ?? persons[0] ?? {};
      const contact = { ...body, contact_id: id, contact_name: body.contact_name || "Unnamed", email: primary.email ?? "",
        phone: primary.mobile ?? primary.phone ?? "", status: "active", contact_type: "customer", contact_persons: persons };
      contacts.push(contact);
      return envelope({ code: 0, message: "Contact created", contact });
    }
  }
  const contactMatch = path.match(/^\/books\/v3\/contacts\/([^/]+)$/);
  if (contactMatch) {
    const contact = contacts.find((c) => c.contact_id === decodeURIComponent(contactMatch[1]));
    if (!contact) return zohoErr("Contact does not exist", 404);
    if (method === "GET") return envelope({ code: 0, contact });
    if (method === "PUT") {
      Object.assign(contact, body);
      return envelope({ code: 0, contact });
    }
  }
  const personMatch = path.match(/^\/books\/v3\/contacts\/contactpersons\/([^/]+)$/);
  if (personMatch && method === "PUT") {
    const person = contacts
      .flatMap((c) => c.contact_persons || [])
      .find((p) => p.contact_person_id === decodeURIComponent(personMatch[1]));
    if (!person) return zohoErr("Contact person does not exist", 404);
    // Production-faithful refusal: this org answers "Invalid Element" for
    // read-model keys the writable whitelist exists to strip.
    for (const bad of ["is_primary_contact", "contact_person_id", "created_time", "last_modified_time"]) {
      if (Object.prototype.hasOwnProperty.call(body, bad)) {
        return zohoErr(`Invalid Element ${bad}`, 400);
      }
    }
    Object.assign(person, body);
    return envelope({ code: 0, contact_person: person });
  }

  // ---- estimates ----------------------------------------------------------
  if (path === "/books/v3/estimates") {
    if (method === "GET") {
      // Summaries carry the configured custom field as a dynamic api_name key —
      // exactly what the CRM-key scan relies on for authoritative negatives.
      let list = [...estimates.values()];
      const number = q.get("estimate_number");
      if (number) list = list.filter((e) => e.estimate_number === number);
      const customerId = q.get("customer_id");
      if (customerId) list = list.filter((e) => e.customer_id === customerId);
      const summaries = list.map((e) => {
        const s = { ...e };
        delete s.custom_fields;
        const cf = (e.custom_fields || []).find((f) => f.customfield_id === CRM_KEY_ID || f.api_name === CRM_KEY_API_NAME || f.label === "CRM Quote Key");
        if (cf) {
          s[CRM_KEY_API_NAME] = cf.value;
          s[`${CRM_KEY_API_NAME}_formatted`] = cf.value;
          s[`${CRM_KEY_API_NAME}_unformatted`] = cf.value;
        } else {
          s[CRM_KEY_API_NAME] = "";
          s[`${CRM_KEY_API_NAME}_formatted`] = "";
          s[`${CRM_KEY_API_NAME}_unformatted`] = "";
        }
        return s;
      });
      return envelope({ code: 0, estimates: summaries, page_context: { has_more_page: false } });
    }
    if (method === "POST") {
      const id = nextId("estimate", "est");
      const estimate = {
        estimate_id: id,
        estimate_number: `QT-${1000 + counters.estimate}`,
        status: "draft",
        currency_code: "SGD",
        ...body,
        last_modified_time: `t${Date.now()}`,
      };
      recalculate(estimate);
      estimates.set(id, estimate);
      return envelope({ code: 0, message: "Estimate created", estimate });
    }
  }
  // The application uses Zoho's batch PDF endpoint, even for one estimate.
  if (path === "/books/v3/estimates/pdf" && method === "GET") {
    const ids = (q.get("estimate_ids") ?? "").split(",").filter(Boolean);
    if (!ids.length || ids.some(id => !estimates.has(id))) return zohoErr("Estimate does not exist", 404);
    return new Response(fixturePdf(ids.map(id=>`Quotation ${estimates.get(id).estimate_number} Total SGD ${estimates.get(id).total}`)), { headers: { "content-type": "application/pdf" } });
  }
  const estimateMatch = path.match(/^\/books\/v3\/estimates\/([^/]+)$/);
  if (estimateMatch) {
    const estimate = estimates.get(decodeURIComponent(estimateMatch[1]));
    if (!estimate) return zohoErr("Estimate does not exist", 404);
    if (q.get("accept") === "pdf") {
      return new Response(fixturePdf([`Quotation ${estimate.estimate_number}`, `Total SGD ${estimate.total}`]), { status: 200, headers: { "content-type": "application/pdf" } });
    }
    if (method === "GET") return envelope({ code: 0, estimate });
    if (method === "PUT") {
      Object.assign(estimate, body);
      recalculate(estimate);
      bump(estimate);
      return envelope({ code: 0, estimate });
    }
  }
  const estStatusMatch = path.match(/^\/books\/v3\/estimates\/([^/]+)\/status\/(sent|draft)$/);
  if (estStatusMatch && method === "POST") {
    const estimate = estimates.get(decodeURIComponent(estStatusMatch[1]));
    if (!estimate) return zohoErr("Estimate does not exist", 404);
    estimate.status = estStatusMatch[2];
    bump(estimate);
    return envelope({ code: 0, message: `Estimate marked as ${estimate.status}` });
  }

  // ---- invoices -----------------------------------------------------------
  if (path === "/books/v3/invoices/fromestimates" && method === "POST") {
    const ids = (q.get("estimate_ids") || "").split(",").filter(Boolean);
    const created = ids.map((estId) => {
      const estimate = estimates.get(estId);
      if (!estimate) throw new Error(`[fake-zoho] fromestimates: unknown estimate ${estId}`);
      const id = nextId("invoice", "inv");
      const invoice = {
        invoice_id: id,
        invoice_number: `INV-${1000 + counters.invoice}`,
        customer_id: estimate.customer_id,
        reference_number: estimate.reference_number,
        currency_code: "SGD",
        status: "sent",
        total: estimate.total ?? 0,
        payment_made: 0,
        balance: estimate.total ?? 0,
        credits_applied: 0,
        write_off_amount: 0,
        ach_payment_initiated: false,
        line_items: estimate.line_items ?? [],
        date: new Date().toISOString().slice(0, 10),
      };
      recalculate(invoice);
      invoices.set(id, invoice);
      estimate.status = "invoiced";
      estimate.invoice_ids = [...(estimate.invoice_ids || []), id];
      return { invoice_id: id, invoice_number: invoice.invoice_number };
    });
    return envelope({ code: 0, invoices: created });
  }
  if (path === "/books/v3/invoices") {
    if (method === "GET") {
      let list = [...invoices.values()];
      const customerId = q.get("customer_id");
      if (customerId) list = list.filter((i) => i.customer_id === customerId);
      const number = q.get("invoice_number");
      if (number) list = list.filter((i) => i.invoice_number === number);
      return envelope({ code: 0, invoices: list, page_context: { has_more_page: false } });
    }
    if (method === "POST") {
      if(body.invoice_number && q.get("ignore_auto_number_generation")!=="true") return zohoErr("Custom invoice number requires ignore_auto_number_generation",400);
      if(body.invoice_number && [...invoices.values()].some(invoice=>invoice.invoice_number===body.invoice_number)) return zohoErr("Invoice number already exists",400);
      const id = nextId("invoice", "inv");
      const total = (body.line_items || []).reduce(
        (sum, l) => sum + (Number(l.rate) || 0) * (Number(l.quantity) || 0) * (1 - (Number(String(l.discount).replace("%", "")) || 0) / 100),
        0,
      );
      const invoice = {
        invoice_id: id,
        invoice_number: `INV-${1000 + counters.invoice}`,
        currency_code: "SGD",
        status: "sent",
        payment_made: 0,
        credits_applied: 0,
        write_off_amount: 0,
        ach_payment_initiated: false,
        ...body,
        total,
        balance: total,
      };
      recalculate(invoice);
      invoices.set(id, invoice);
      return envelope({ code: 0, message: "Invoice created", invoice });
    }
  }
  const invoiceMatch = path.match(/^\/books\/v3\/invoices\/([^/]+)$/);
  if (invoiceMatch) {
    const invoice = invoices.get(decodeURIComponent(invoiceMatch[1]));
    if (!invoice) return zohoErr("Invoice does not exist", 404);
    if (q.get("accept") === "pdf") {
      return new Response(fixturePdf([`Invoice ${invoice.invoice_number}`, `Total SGD ${invoice.total}`, `Paid SGD ${invoice.payment_made}`]), { status: 200, headers: { "content-type": "application/pdf" } });
    }
    if (method === "GET") return envelope({ code: 0, invoice });
    if (method === "PUT") {
      Object.assign(invoice, body);
      recalculate(invoice);
      return envelope({ code: 0, invoice });
    }
  }

  // ---- customer payments --------------------------------------------------
  if (path === "/books/v3/customerpayments") {
    if (method === "GET") {
      let list = [...payments.values()];
      const customerId = q.get("customer_id");
      if (customerId) list = list.filter((p) => p.customer_id === customerId);
      const summaries = list.map((payment) => {
        const summary = { ...payment };
        delete summary.invoices;
        return summary;
      });
      return envelope({ code: 0, customerpayments: summaries, page_context: { has_more_page: false } });
    }
    if (method === "POST") {
      const id = nextId("payment", "pay");
      const payment = {
        payment_id: id,
        payment_number: `PAY-${1000 + counters.payment}`,
        customer_id: body.customer_id,
        payment_mode: body.payment_mode ?? "PayNow",
        account_id: body.account_id ?? "fixture-account",
        amount: body.amount,
        date: body.date,
        reference_number: body.reference_number,
        invoices: body.invoices ?? [],
      };
      for (const alloc of payment.invoices) {
        const invoice = invoices.get(alloc.invoice_id);
        if (invoice) {
          invoice.payment_made = (invoice.payment_made || 0) + (alloc.amount_applied ?? alloc.amount ?? payment.amount);
          invoice.balance = Math.max(0, (invoice.balance ?? 0) - (alloc.amount_applied ?? alloc.amount ?? payment.amount));
          invoice.status = invoice.balance === 0 ? "paid" : "partially_paid";
        }
      }
      payments.set(id, payment);
      return envelope({ code: 0, message: "Payment recorded", payment });
    }
  }
  const paymentMatch = path.match(/^\/books\/v3\/customerpayments\/([^/]+)$/);
  if (paymentMatch && method === "GET") {
    const payment = payments.get(decodeURIComponent(paymentMatch[1]));
    if(payment && q.get("accept")==="pdf") return new Response(fixturePdf([`Payment receipt ${payment.payment_number}`, ...payment.invoices.map(allocation=>`Invoice ${invoices.get(allocation.invoice_id)?.invoice_number??allocation.invoice_id}`), `Amount SGD ${payment.amount}`]),{headers:{"content-type":"application/pdf"}});
    return payment
      ? envelope({ code: 0, payment })
      : zohoErr("Payment does not exist", 404);
  }

  throw new Error(`[fake-zoho] unhandled ${method} ${path}`);
}

// A single HTTP process owns all state. Next worker preloads only proxy fetch.
let seq = 0;
async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks);
}
async function respond(res, response) {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}
async function storageRoute(req, url, data) {
  const path = decodeURIComponent(url.pathname);
  const sign = path.match(/^\/storage\/v1\/object\/sign\/(.+)$/);
  if (sign && req.method === "POST") {
    if (!storage.has(sign[1])) return envelope({ message: "Object not found" }, 404);
    return envelope({ signedURL: `/object/sign/${encodeURI(sign[1])}?token=local-fixture` });
  }
  if (sign && req.method === "GET") {
    const bytes = storage.get(sign[1]);
    return bytes ? new Response(bytes, { headers: { "content-type": "application/pdf" } }) : envelope({ message: "Not found" }, 404);
  }
  const object = path.match(/^\/storage\/v1\/object\/(.+)$/);
  if (object && ["POST", "PUT"].includes(req.method)) {
    if (storage.has(object[1]) && req.headers["x-upsert"] !== "true") return envelope({ statusCode: "409", error: "Duplicate", message: "The resource already exists" }, 409);
    storage.set(object[1], data);
    return envelope({ Key: object[1], Id: object[1] });
  }
  if (object && req.method === "DELETE") {
    const body = JSON.parse(data.toString() || "{}");
    for (const prefix of body.prefixes ?? []) storage.delete(`${object[1]}/${prefix}`);
    return envelope([]);
  }
  return envelope({ error: "Unknown local storage request" }, 404);
}
const server = createServer(async (req, res) => {
  try {
    const localUrl = new URL(req.url, "http://127.0.0.1:4319");
    const data = await readBody(req);
    if (localUrl.pathname.startsWith("/storage/v1/")) return respond(res, await storageRoute(req, localUrl, data));
    if (req.url === "/health") return respond(res, envelope({ ok: true, fixture: "zoho-fullflow" }));
    if (req.url === "/requests") return respond(res, envelope(requestLog));
    if (req.url === "/state") return respond(res, envelope({ contacts, estimates: [...estimates.values()], invoices: [...invoices.values()], payments: [...payments.values()], storage: [...storage.keys()], counters, injections }));
    if (req.url === "/restore" && req.method === "POST") {
      const snapshot = JSON.parse(data.toString());
      const state = snapshot.state;
      if (snapshot.fixture !== "zoho-fullflow" || snapshot.version !== 1 || !state ||
          ![state.contacts, state.estimates, state.invoices, state.payments, snapshot.requests, snapshot.storageContents].every(Array.isArray)) throw new Error("Invalid local fixture snapshot");
      const restoredStorage = snapshot.storageContents.map(entry => {
        if (typeof entry.key !== "string" || typeof entry.base64 !== "string") throw new Error("Invalid storage snapshot");
        return [entry.key, Buffer.from(entry.base64, "base64")];
      });
      contacts = state.contacts;
      estimates = new Map(state.estimates.map(record => [record.estimate_id, record]));
      invoices = new Map(state.invoices.map(record => [record.invoice_id, record]));
      payments = new Map(state.payments.map(record => [record.payment_id, record]));
      const maxId = (records, key) => Math.max(100, ...records.map(record => Number(String(record[key]).match(/-(\d+)$/)?.[1] ?? 0)));
      counters = state.counters ?? {contact:maxId(contacts,"contact_id"),person:100,estimate:maxId(state.estimates,"estimate_id"),invoice:maxId(state.invoices,"invoice_id"),payment:maxId(state.payments,"payment_id"),token:1};
      requestLog.splice(0, requestLog.length, ...snapshot.requests);
      seq = Math.max(0, ...requestLog.map(entry => entry.seq));
      injections.splice(0, injections.length, ...(state.injections ?? []));
      storage.clear(); for (const [key, bytes] of restoredStorage) storage.set(key, bytes);
      return respond(res, envelope({restored:true,contacts:contacts.length,estimates:estimates.size,invoices:invoices.size,payments:payments.size,requests:requestLog.length,storage:storage.size}));
    }
    if (req.url === "/reset-financial" && req.method === "POST") {
      const reference = "CRM-ORDER-00000000-0000-4000-8000-0000000000f5";
      const ownedIds = new Set([...invoices.values()].filter(invoice => invoice.reference_number === reference).map(invoice => invoice.invoice_id));
      for (const [id, payment] of payments) {
        if (payment.invoices?.some(invoice => ownedIds.has(invoice.invoice_id))) {
          if (payment.invoices.some(invoice => !ownedIds.has(invoice.invoice_id))) throw new Error("Refusing mixed-order payment reset");
          payments.delete(id);
        }
      }
      for (const id of ownedIds) invoices.delete(id);
      return respond(res, envelope({ removedInvoices: ownedIds.size }));
    }
    if (req.url === "/reset" && req.method === "POST") { resetState(); return respond(res, envelope({ ok: true })); }
    if (req.url === "/inject" && req.method === "POST") {
      const rule = JSON.parse(data.toString());
      if (!rule.match) throw new Error("Injection needs match.method/path");
      injections.push({ once: true, ...rule });
      return respond(res, envelope({ armed: injections.length }));
    }
    if (req.url !== "/proxy" || req.method !== "POST") return respond(res, envelope({ error: "Unknown endpoint" }, 404));
    const request = JSON.parse(data.toString());
    const url = new URL(request.url);
    if (!/\.(zohoapis|zoho)\.[a-z.]+$/i.test(url.hostname)) throw new Error("Not a Zoho fixture target");
    const method = request.method;
    const path = url.pathname;
    const entry = { seq: ++seq, method, path, query: path.startsWith("/books/") ? Object.fromEntries(url.searchParams) : {}, body: path.startsWith("/books/") && request.body ? JSON.parse(request.body) : null, status: null };
    requestLog.push(entry);
    const index = injections.findIndex(rule => (!rule.match.method || rule.match.method === method) && path.includes(rule.match.path ?? ""));
    const rule = index >= 0 ? injections[index] : null;
    if (rule?.once) injections.splice(index, 1);
    if (rule?.delayMs) await new Promise(resolve => setTimeout(resolve, Math.min(rule.delayMs, 30000)));
    if (rule && !rule.applyThenLose) {
      entry.status = rule.network ? "network" : (rule.status ?? 500);
      if (rule.network) { res.destroy(); return; }
      return respond(res, rule.nonJson ? new Response("<html>gateway</html>", { status: rule.status ?? 502 }) : envelope(rule.body ?? { code: 1, message: "Injected refusal" }, rule.status ?? 400));
    }
    let response;
    if (path.startsWith("/oauth/v2/token")) {
      const form = new URLSearchParams(request.body ?? "");
      response = path.endsWith("/revoke") ? envelope({}) : form.get("grant_type") === "refresh_token"
        ? envelope({ access_token: `fake-access-${counters.token++}`, expires_in: 3600 })
        : envelope({ error: "unsupported_fixture_grant" }, 400);
    } else response = routeBooks(url, method, request.body ? JSON.parse(request.body) : {});
    entry.status = response.status;
    if (rule?.applyThenLose) { entry.status = "committed-response-lost"; res.destroy(); return; }
    return respond(res, response);
  } catch (error) {
    return respond(res, envelope({ error: String(error) }, 500));
  }
});
const port = Number(process.env.FAKE_ZOHO_PORT ?? 4319);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid fixture port");
server.listen(port, "127.0.0.1", () => console.log(`[fake-zoho] shared provider/storage ready on 127.0.0.1:${server.address().port}`));
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => server.close(() => process.exit(0)));
