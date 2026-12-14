import "server-only";

import { UserFacingError } from "@/lib/user-facing-error";
import { parseZohoSalutation, zohoDisplayName } from "@/lib/salutation";

import { getZohoAccessContext, getZohoConnectionSummary, getZohoVerifiedCapabilities } from "./connection";
import { ZohoEstimateConversionRejectedError } from "./conversion-error";

type ZohoEnvelope = { code?: number; message?: string; [key: string]: unknown };

// Transport outcome for non-idempotent writes. A caller holding a financial
// claim must know whether the write provably never reached Zoho — release the
// claim and let the operator retry — or is UNKNOWN, in which case "uncertain"
// is persisted and recovery is read-only reconciliation, never a resend.
//
// Rejected = a parsed Zoho refusal (HTTP 4xx or a nonzero envelope code below
// 500), or a scope/configuration failure raised before dispatch. Uncertain =
// a lost or unreadable response, timeout/reset, unparsed error body, or any
// 5xx — the write may already be committed.
export class ZohoRequestRejectedError extends UserFacingError {
  constructor(message: string) { super(message); this.name = "ZohoRequestRejectedError"; }
}
export class ZohoRequestUncertainError extends Error {
  constructor(message: string) { super(message); this.name = "ZohoRequestUncertainError"; }
}

export type ZohoContactPerson = {
  contact_person_id?: string;
  salutation?: string;
  first_name?: string;
  last_name?: string;
  email?: string;
  phone?: string;
  mobile?: string;
  is_primary_contact?: boolean;
};

export type ZohoContact = {
  contact_id: string;
  contact_name: string;
  company_name?: string;
  email?: string;
  phone?: string;
  mobile?: string;
  status?: string;
  contact_type?: string;
  primary_contact_id?: string;
  contact_persons?: ZohoContactPerson[];
};

export type ZohoItem = {
  item_id: string;
  name: string;
  description?: string;
  rate: number;
  status?: string;
};

export type ZohoEstimate = {
  estimate_id: string;
  estimate_number: string;
  status: string;
  total: number;
  sub_total?: number;
  last_modified_time?: string;
  invoice_ids?: string[];
  customer_id?: string;
  reference_number?: string;
  date?: string;
  expiry_date?: string;
  template_id?: string;
  currency_code?: string;
  notes?: string;
  terms?: string;
  line_items?: Array<{ item_id?: string; name?: string; description?: string; quantity: number; rate: number; discount?: number | string; discount_amount?: number; tax_id?: string; tax_percentage?: number; item_total?: number }>;
  discount?: number | string;
  discount_type?: string;
  is_inclusive_tax?: boolean;
  tax_total?: number;
  taxes?: Array<{ tax_id?: string; tax_name?: string; tax_percentage?: number; tax_amount?: number }>;
  adjustment?: number;
  shipping_charge?: number;
  custom_fields?: Array<{ customfield_id?: string; api_name?: string; value?: unknown; label?: string }>;
};

export type ZohoInvoice = {
  reference_number?: string;
  write_off_amount?: number;
  tax_amount_withheld?: number;
  ach_payment_initiated?: boolean;
  invoice_id: string;
  invoice_number?: string;
  invoiced_estimate_id?: string;
  line_items?: ZohoEstimate["line_items"];
  discount?: number | string;
  discount_type?: string;
  is_inclusive_tax?: boolean;
  tax_total?: number;
  taxes?: ZohoEstimate["taxes"];
  adjustment?: number;
  shipping_charge?: number;
  payment_made?: number;
  balance?: number;
  credits_applied?: number;
  created_time?: string;
  last_modified_time?: string;
  customer_id?: string;
  currency_code?: string;
  total?: number;
  status?: string;
};

export type ZohoCustomerPayment = {
  payment_id: string;
  payment_number?: string;
  customer_id?: string;
  payment_mode?: string;
  amount?: number;
  date?: string;
  reference_number?: string;
  account_id?: string;
  invoice_number?: string;
  invoices?: Array<{ invoice_id?: string; invoice_number?: string; amount_applied?: number; balance_amount?: number }>;
};

const PAYMENTS_SCOPE_MESSAGE = "Zoho Books needs permission to record customer payments. Nothing was sent to Zoho. To fix: an admin opens Integrations in the top menu, clicks Reconnect Zoho Books, signs in to Zoho and clicks Accept. Then try again.";
const INVOICE_NUMBERING_SCOPE_MESSAGE = "Zoho Books needs permission to number invoices. Nothing was sent to Zoho. To fix: an admin opens Integrations in the top menu, clicks Reconnect Zoho Books, signs in to Zoho and clicks Accept. Then try again.";

// Missing-scope failures are raised before dispatch, so they are typed as
// rejections (proven not sent) while staying user-facing: the reconnect
// instruction survives the Server Action boundary instead of being genericised.
function requireScope(context: Awaited<ReturnType<typeof getZohoAccessContext>>, scope: string, message: string) {
  if (!context.requestedScopes.includes(scope)) {
    throw new ZohoRequestRejectedError(message);
  }
}

export function getZohoDepositPaymentConfig() {
  const accountId = process.env.ZOHO_PAYMENT_ACCOUNT_ID?.trim();
  if (!accountId || !/^\d+$/.test(accountId)) throw new ZohoRequestRejectedError("ZOHO_PAYMENT_ACCOUNT_ID is not configured");
  return { accountId, paymentMode: "PayNow" };
}

export async function assertZohoCustomerPaymentsReady(): Promise<void> {
  const context = await getZohoAccessContext(false, true);
  requireScope(context, "ZohoBooks.customerpayments.READ", PAYMENTS_SCOPE_MESSAGE);
  requireScope(context, "ZohoBooks.customerpayments.CREATE", PAYMENTS_SCOPE_MESSAGE);
  getZohoDepositPaymentConfig();
}

// Invoice numbering was added to the consent after some organizations were
// already connected; those tokens reject every PUT on /invoices. Checking the
// recorded scopes first keeps the failure a clear reconnect instruction.
export async function assertZohoInvoiceNumberingReady(): Promise<void> {
  const context = await getZohoAccessContext();
  requireScope(context, "ZohoBooks.invoices.UPDATE", INVOICE_NUMBERING_SCOPE_MESSAGE);
}

export async function getZohoBooksBinding() {
  const context = await getZohoAccessContext();
  if (!context.crmKeyApiName || !context.crmKeyFieldId || !context.estimateTemplateId) {
    throw new Error("Zoho Books organization settings are not verified. Ask an admin to reconnect it under Integrations.");
  }
  return {
    crmKeyApiName: context.crmKeyApiName,
    crmKeyFieldId: context.crmKeyFieldId,
    estimateTemplateId: context.estimateTemplateId,
  };
}

export async function isZohoBooksConfigured(): Promise<boolean> {
  const summary = await getZohoConnectionSummary();
  return Boolean(summary.connection?.status === "connected" && summary.connection.estimate_crm_key_api_name && summary.connection.estimate_crm_key_id && summary.connection.estimate_template_id);
}

const RETRYABLE_CODES = new Set([1070]);

let requestTail: Promise<unknown> = Promise.resolve();

// Honour Zoho's Retry-After on 429 within a bounded budget; otherwise a small
// exponential backoff. Retries stay cheap — three attempts at most.
function retryDelayMs(response: Response, attempt: number): number {
  if (response.status === 429) {
    const seconds = Number(response.headers.get("retry-after"));
    if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 5_000);
  }
  return Math.min(300 * 2 ** attempt, 2_000);
}

async function requestRaw<T extends ZohoEnvelope>(path: string, init: RequestInit = {}, attempt = 0, forceRefresh: boolean | { staleTokenVersion: number } = false, noRetry = false): Promise<T> {
  const method = (init.method ?? "GET").toUpperCase();
  // A non-GET failure below is classified before the caller sees it; make sure
  // failures before dispatch (auth context, organisation settings) read as
  // proven-not-sent rejections rather than ambiguous outcomes.
  let context: Awaited<ReturnType<typeof getZohoAccessContext>>;
  try {
    context = await getZohoAccessContext(forceRefresh, path.startsWith("/invoices") || path.startsWith("/customerpayments") || path.startsWith("/contacts"));
  } catch (error) {
    if (method === "GET" || error instanceof UserFacingError) throw error;
    throw new ZohoRequestRejectedError(error instanceof Error ? error.message : "Zoho Books is not connected");
  }
  const url = new URL(`${context.apiBaseUrl}${path}`);
  url.searchParams.set("organization_id", context.organizationId);
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: {
        Authorization: `Zoho-oauthtoken ${context.accessToken}`,
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...init.headers,
      },
      cache: "no-store",
      signal: init.signal ?? AbortSignal.timeout(15_000),
    });
  } catch (error) {
    // POST may have succeeded even when its response was lost. Retrying contact
    // or invoice creation would duplicate financial/customer records, so a
    // network failure on a write is UNKNOWN; the caller reconciles explicitly.
    if (method !== "GET") {
      throw new ZohoRequestUncertainError(`Zoho Books did not answer (${error instanceof Error ? error.message : "network failure"})`);
    }
    if (!noRetry && attempt < 3) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs(new Response(null, { status: 500 }), attempt)));
      return requestRaw<T>(path, init, attempt + 1, false);
    }
    throw error;
  }
  if (!noRetry && method !== "POST" && response.status === 401 && attempt === 0) {
    return requestRaw<T>(path, init, 1, { staleTokenVersion: context.tokenVersion });
  }
  // Parse before deciding anything: an unreadable body cannot prove a refusal,
  // and a transient HTTP status must retry before the error is surfaced.
  const text = await response.text().catch(() => "");
  let json: (T & ZohoEnvelope) | null = null;
  try { json = text ? JSON.parse(text) as T : null; } catch { json = null; }
  const code = json && typeof json.code === "number" ? json.code : undefined;
  const retryableMethod = method === "GET" || method === "PUT";
  const retryable = retryableMethod && (response.status === 429 || response.status >= 500 || RETRYABLE_CODES.has(code ?? 0));
  if (!noRetry && retryable && attempt < 3) {
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs(response, attempt)));
    return requestRaw<T>(path, init, attempt + 1, false);
  }
  const message = json?.message || `Zoho Books request failed (${response.status})`;
  if (method !== "GET" && response.status === 401 && json && attempt === 0) {
    // A parsed 401 is a definitive auth refusal — the write was rejected —
    // but it also proves the stored access token is dead. Refresh credentials
    // once so the user's explicit retry lands on a live token; the write
    // itself is never re-sent automatically.
    try {
      await getZohoAccessContext({ staleTokenVersion: context.tokenVersion }, path.startsWith("/invoices") || path.startsWith("/customerpayments") || path.startsWith("/contacts"));
    } catch { /* the original refusal below is still the answer */ }
  }
  if (!response.ok) {
    if (method !== "GET") {
      // Only a parsed sub-500 refusal proves the write was rejected; a 5xx or
      // unreadable error body leaves the outcome unknown.
      if (json && response.status < 500) throw new ZohoRequestRejectedError(`Zoho Books refused the write: ${message}`);
      throw new ZohoRequestUncertainError(message);
    }
    throw new Error(message);
  }
  if (code !== undefined && code !== 0) {
    if (method !== "GET") throw new ZohoRequestRejectedError(`Zoho Books refused the write: ${message}`);
    throw new Error(message);
  }
  if (!json) {
    // A successful-looking but unreadable body proves nothing either way.
    if (method !== "GET") throw new ZohoRequestUncertainError(`Zoho Books returned an unreadable response (${response.status})`);
    throw new Error(`Zoho Books returned an unreadable response (${response.status})`);
  }
  return json;
}

function request<T extends ZohoEnvelope>(path: string, init: RequestInit = {}): Promise<T> {
  const operation = requestTail.then(() => requestRaw<T>(path, init));
  requestTail = operation.catch(() => undefined);
  return operation;
}

export async function listZohoItems(): Promise<ZohoItem[]> {
  const json = await request<ZohoEnvelope & { items?: ZohoItem[] }>("/items?filter_by=Status.Active&per_page=200");
  return json.items ?? [];
}

export async function listZohoContacts(searchText: string): Promise<ZohoContact[]> {
  const query = new URLSearchParams({ contact_type: "customer", filter_by: "Status.Active", per_page: "200" });
  if (searchText.trim()) query.set("search_text", searchText.trim());
  const json = await request<ZohoEnvelope & { contacts?: ZohoContact[] }>(`/contacts?${query}`);
  return json.contacts ?? [];
}

export async function findZohoEstimateByNumber(estimateNumber: string): Promise<ZohoEstimate[]> {
  const query = new URLSearchParams({ estimate_number: estimateNumber.trim(), per_page: "200" });
  const json = await request<ZohoEnvelope & { estimates?: ZohoEstimate[] }>(`/estimates?${query}`);
  return (json.estimates ?? []).filter((estimate) => estimate.estimate_number === estimateNumber.trim());
}

export async function findZohoInvoicesByNumber(invoiceNumber: string): Promise<ZohoInvoice[]> {
  const query = new URLSearchParams({ invoice_number: invoiceNumber.trim(), per_page: "200" });
  const json = await request<ZohoEnvelope & { invoices?: ZohoInvoice[] }>(`/invoices?${query}`);
  return (json.invoices ?? []).filter((invoice) => invoice.invoice_number === invoiceNumber.trim());
}

export async function getZohoContact(id: string): Promise<ZohoContact> {
  const json = await request<ZohoEnvelope & { contact?: ZohoContact }>(`/contacts/${encodeURIComponent(id)}`);
  if (!json.contact) throw new Error("Zoho customer not found");
  return json.contact;
}

export async function createZohoContact(input: { name: string; salutation?: string | null; email: string | null; mobile: string | null; address: string | null }): Promise<ZohoContact> {
  const email = input.email?.trim();
  const mobile = input.mobile?.trim();
  const address = input.address?.trim();
  // Standard titles go out in their canonical spelling ("Mr."); custom titles
  // are free text in Zoho and are sent verbatim. A title over Zoho's
  // 25-character limit is a validation failure — it must surface before the
  // POST, not behind the misleading "creation was uncertain" wrapper.
  const salutation = parseZohoSalutation(input.salutation);
  // Zoho derives a contact's email/phone fields from its primary contact
  // person — top-level email/mobile keys are silently dropped — and defaults
  // the subtype to business, so both must be sent explicitly. Estimates take
  // Bill To / Ship To from the contact's billing/shipping address, so the
  // order's site address is sent verbatim on both. The Display Name carries
  // the title exactly once, ahead of the CRM base name.
  const person = {
    first_name: input.name,
    ...(salutation ? { salutation } : {}),
    ...(email ? { email } : {}),
    ...(mobile ? { mobile } : {}),
    is_primary_contact: true,
  };
  const json = await request<ZohoEnvelope & { contact?: ZohoContact }>("/contacts", {
    method: "POST",
    body: JSON.stringify({
      contact_name: zohoDisplayName(salutation, input.name),
      contact_type: "customer",
      customer_sub_type: "individual",
      contact_persons: [person],
      ...(address ? { billing_address: { address }, shipping_address: { address } } : {}),
    }),
  });
  if (!json.contact) throw new ZohoRequestUncertainError("Zoho Books did not return the new customer");
  return json.contact;
}

const CONTACTS_UPDATE_SCOPE_MESSAGE = "Zoho Books needs permission to update customers. The CRM record is saved but the title and display name were not sent to Zoho. To fix: an admin opens Integrations in the top menu, clicks Reconnect Zoho Books, signs in to Zoho and clicks Accept, then retries the sync.";

/**
 * Push a title change onto the linked customer — BOTH the primary contact
 * person's salutation and the contact's Display Name, which is what Zoho
 * prints on quotations.
 *
 * `input.name` is the CRM's stable base identity (customers.name), so the
 * desired Display Name is always `title + base name` — retried pushes derive
 * the same target and converge instead of accumulating prefixes.
 *
 * Fetch-before-update: Zoho replaces the person wholesale, so the stored
 * record is re-read and merged — first/last name, email and every other field
 * the CRM does not own ride through untouched. Clearing the title sends ""
 * and drops the prefix from the Display Name. A partial failure throws so the
 * caller keeps the retry marker; the contact write is skipped only when the
 * stored Display Name already matches.
 */
// Documented writable Contact Person keys for PUT /contacts/contactpersons/{id}
// — limited to the fields the title/name update and the existing person's own
// writable data need. Zoho's docs do list is_primary_contact, but this
// organization rejects it (production: "Invalid Element is_primary_contact"),
// so it is omitted alongside contact_person_id, photo and computed timestamps.
const CONTACT_PERSON_WRITABLE = [
  "salutation", "first_name", "last_name", "email", "phone", "mobile",
  "department", "designation", "skype", "communication_preference",
] as const;

export async function updateZohoPrimaryContactSalutation(input: { contactId: string; salutation: string | null; name: string }): Promise<void> {
  // Validate before the token context and the contact read — an over-cap
  // title must fail before ANY network call, with the same message create
  // uses.
  const salutation = parseZohoSalutation(input.salutation);
  const context = await getZohoAccessContext(false, true);
  requireScope(context, "ZohoBooks.contacts.UPDATE", CONTACTS_UPDATE_SCOPE_MESSAGE);
  const contact = await getZohoContact(input.contactId);
  const persons = contact.contact_persons ?? [];
  // Only an explicitly-flagged primary may be written. Falling back to the
  // first listed person would edit an arbitrary contact — an absent or
  // ambiguous primary is a retryable failure, not a guess.
  const flagged = persons.filter((person) => person.is_primary_contact);
  const primary = flagged.length === 1
    ? flagged[0]
    : contact.primary_contact_id
      ? persons.find((person) => person.contact_person_id === contact.primary_contact_id)
      : undefined;
  if (!primary?.contact_person_id) {
    throw new Error(
      flagged.length > 1
        ? "The linked Zoho customer lists more than one primary contact person. Set a single primary in Zoho Books, then retry."
        : "The linked Zoho customer has no identifiable primary contact person. Check the contact in Zoho Books, then retry.",
    );
  }
  // Documented endpoint: PUT /contacts/contactpersons/{contact_person_id}.
  // contact_id and first_name are required. Only the writable contact-person
  // fields are sent — the stored record is never spread verbatim because this
  // organization rejects is_primary_contact and the read-model's computed
  // fields with "Invalid Element"; the remaining writable values ride through
  // so the partial update cannot blank what the CRM does not own.
  const body: Record<string, unknown> = { contact_id: input.contactId };
  for (const key of CONTACT_PERSON_WRITABLE) {
    const value = (primary as Record<string, unknown>)[key];
    if (value !== undefined) body[key] = value;
  }
  body.first_name = primary.first_name ?? contact.contact_name;
  body.salutation = salutation ?? "";
  const json = await request<ZohoEnvelope & { contact_person?: ZohoContactPerson }>(
    `/contacts/contactpersons/${encodeURIComponent(primary.contact_person_id)}`,
    {
      method: "PUT",
      body: JSON.stringify(body),
    },
  );
  if (!json.contact_person) {
    throw new Error("Zoho Books did not return the updated contact person");
  }

  // Second write: the contact-level Display Name is what quotations print.
  // It always derives from the CRM base name plus the canonical title, so a
  // retry after a half-finished sync lands on the same target — never a
  // doubled prefix. PUT /contacts/{id} updates only the supplied fields; the
  // contact's other attributes and every contact person are untouched.
  const displayName = zohoDisplayName(salutation, input.name);
  if (displayName && displayName !== contact.contact_name) {
    const updated = await request<ZohoEnvelope & { contact?: ZohoContact }>(
      `/contacts/${encodeURIComponent(input.contactId)}`,
      {
        method: "PUT",
        body: JSON.stringify({ contact_name: displayName }),
      },
    );
    if (!updated.contact) {
      throw new Error("Zoho Books did not return the updated customer");
    }
  }
}

// Full reads of summaries that cannot prove the negative are a fallback, not
// the scan strategy — bounded so a broken field configuration fails closed
// instead of degrading into an N+1 read of the entire organization.
const UNKNOWN_SUMMARY_FULL_READ_BUDGET = 50;

export async function findZohoEstimatesByCrmQuoteKey(crmQuoteKey: string): Promise<ZohoEstimate[]> {
  const binding = await getZohoBooksBinding();
  const matches: ZohoEstimate[] = [];
  let unknownFullReads = 0;
  for (let page = 1; page <= 20; page += 1) {
    // Zoho documents `custom_field` as an Estimate list filter, but this Books
    // organization returns code 101007 ("Invalid value passed for Status")
    // whenever that parameter is supplied. List each bounded page and inspect
    // the CRM Quote Key on the records themselves.
    //
    // Zoho omits an empty custom field from estimate list summaries rather
    // than returning it with a null or empty value — verified against the
    // live organization on 2026-12-08, where summaries either carried
    // cf_crm_quote_key with a non-empty string or omitted the key entirely,
    // and sampled full records behind omitted keys had no CRM Quote Key.
    // A missing api_name key therefore proves the negative without a full
    // GET. A present string/null/empty value remains authoritative for the
    // negative; only an exact match is full-read and verified against
    // custom_fields. A present but malformed non-string, non-null value
    // cannot prove either outcome, so it retains the bounded unknown-summary
    // full-read budget below; exceeding it or hitting an unverifiable record
    // fails closed rather than scanning the whole organization N+1.
    const query = new URLSearchParams({ page: String(page), per_page: "200" });
    const json = await request<ZohoEnvelope & {
      estimates?: Array<ZohoEstimate & Record<string, unknown>>;
      page_context?: { has_more_page?: boolean };
    }>(`/estimates?${query}`);
    // Fail closed: an unverifiable page cannot prove a duplicate is absent.
    if (!Array.isArray(json.estimates) || typeof json.page_context?.has_more_page !== "boolean") {
      throw new Error("Zoho quotation lookup returned an incomplete page. Retry before creating a quotation.");
    }
    for (const summary of json.estimates) {
      const summaryHasKey = Object.prototype.hasOwnProperty.call(summary, binding.crmKeyApiName);
      // Zoho omits empty custom fields from list summaries, so absence of
      // the key proves this estimate has no CRM Quote Key.
      if (!summaryHasKey) continue;
      const summaryValue = summary[binding.crmKeyApiName];
      // A present key with a string/null/empty value proves the negative;
      // a malformed non-string, non-null value cannot.
      const summaryKnown = summaryValue === null || typeof summaryValue === "string";
      if (summaryKnown && summaryValue !== crmQuoteKey) continue;
      if (!summaryKnown) {
        unknownFullReads += 1;
        if (unknownFullReads > UNKNOWN_SUMMARY_FULL_READ_BUDGET) {
          throw new Error(`Zoho quotation lookup could not verify ${unknownFullReads} estimate summaries (CRM Quote Key unreadable in list data). Retry; if it persists, verify the field under Integrations.`);
        }
      }
      const estimate = await getZohoEstimate(summary.estimate_id);
      // A record we needed to check but whose full read carries no
      // custom_fields array cannot be verified — not with a summary guess.
      if (!Array.isArray(estimate.custom_fields)) {
        if (!summaryKnown) {
          throw new Error("Zoho quotation lookup could not verify a quotation's custom fields. Retry; if it persists, reconcile the quotation manually before creating another.");
        }
        if (summaryValue === crmQuoteKey) {
          throw new Error("Zoho quotation lookup could not confirm a matching quotation's CRM Quote Key. Reconcile the quotation manually before continuing.");
        }
        continue;
      }
      const value = estimate.custom_fields.find((field) =>
        field.customfield_id === binding.crmKeyFieldId || field.api_name === binding.crmKeyApiName || field.label === "CRM Quote Key")?.value;
      if (value === crmQuoteKey) matches.push(estimate);
    }
    if (!json.page_context.has_more_page) return matches;
  }
  throw new Error("Zoho quotation lookup exceeded the safe page limit");
}

async function reconcileCreatedEstimate(crmQuoteKey: string): Promise<ZohoEstimate | null> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 300 * 2 ** (attempt - 1)));
    const matches = await findZohoEstimatesByCrmQuoteKey(crmQuoteKey);
    if (matches.length > 1) throw new Error("Multiple Zoho quotations have the same CRM Quote Key; reconciliation is required");
    if (matches.length === 1) return matches[0];
  }
  return null;
}

export async function syncZohoEstimate(input: { crmQuoteKey: string; payload: Record<string, unknown>; estimateId?: string | null }): Promise<ZohoEstimate> {
  const context = await getZohoAccessContext();
  if (!context.crmKeyApiName || !context.crmKeyFieldId) throw new Error("The Zoho CRM Quote Key field is not verified");
  const customFieldId = context.crmKeyFieldId;
  const body = JSON.stringify({
    ...input.payload,
    custom_fields: [{ customfield_id: customFieldId, value: input.crmQuoteKey }],
  });

  let estimateId = input.estimateId ?? null;
  if (!estimateId) {
    const existing = await findZohoEstimatesByCrmQuoteKey(input.crmQuoteKey);
    if (existing.length > 1) throw new Error("Multiple Zoho quotations have the same CRM Quote Key; reconciliation is required");
    estimateId = existing[0]?.estimate_id ?? null;
  }

  if (estimateId) {
    const json = await request<ZohoEnvelope & { estimate?: ZohoEstimate }>(`/estimates/${encodeURIComponent(estimateId)}`, {
      method: "PUT",
      body,
    });
    if (!json.estimate) throw new Error("Zoho Books did not return the updated quotation");
    return json.estimate;
  }

  // Read-only capability lookup — getZohoConnectionSummary cleans up expired
  // pending connections and can revoke tokens, which must not run inside a
  // financial write path.
  const unique = (await getZohoVerifiedCapabilities())?.crmKeyUnique === true;
  if (unique) {
    const json = await request<ZohoEnvelope & { estimate?: ZohoEstimate }>("/estimates", {
      method: "PUT",
      headers: {
        "X-Unique-Identifier-Key": context.crmKeyApiName,
        "X-Unique-Identifier-Value": input.crmQuoteKey,
        "X-Upsert": "true",
      },
      body,
    });
    if (!json.estimate) throw new Error("Zoho Books did not return the upserted quotation");
    return json.estimate;
  }

  try {
    const json = await request<ZohoEnvelope & { estimate?: ZohoEstimate }>("/estimates", { method: "POST", body });
    if (!json.estimate) throw new ZohoRequestUncertainError("Zoho Books did not return the new quotation");
    return json.estimate;
  } catch (error) {
    // A parsed refusal is proven-not-sent: reconciling cannot find a record
    // that was never created, and the real reason must reach the operator.
    if (error instanceof ZohoRequestRejectedError) throw error;
    const reconciled = await reconcileCreatedEstimate(input.crmQuoteKey);
    if (reconciled) return reconciled;
    const reason = error instanceof Error ? error.message : "unknown Zoho error";
    throw new Error(`Zoho quotation creation could not be confirmed (${reason}). Retry later; the CRM Quote Key will be checked before another create.`);
  }
}

export async function getZohoEstimate(id: string): Promise<ZohoEstimate> {
  const json = await request<ZohoEnvelope & { estimate?: ZohoEstimate }>(`/estimates/${encodeURIComponent(id)}`);
  if (!json.estimate) throw new Error("Zoho quotation not found");
  return json.estimate;
}

export async function getZohoEstimatePdf(id: string): Promise<Uint8Array> {
  const context = await getZohoAccessContext();
  const url = new URL(`${context.apiBaseUrl}/estimates/pdf`);
  url.searchParams.set("organization_id", context.organizationId);
  url.searchParams.set("estimate_ids", id);
  const response = await fetch(url, { headers: { Authorization: `Zoho-oauthtoken ${context.accessToken}` }, cache: "no-store", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Could not download the Zoho quotation PDF (${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const type = response.headers.get("content-type")?.toLowerCase() ?? "";
  const magic = new TextDecoder().decode(bytes.slice(0, 5));
  if (!type.includes("application/pdf") || bytes.length < 100 || magic !== "%PDF-") throw new Error("Zoho returned an invalid quotation PDF");
  return bytes;
}

export async function markZohoEstimateSent(id: string): Promise<void> {
  await request(`/estimates/${encodeURIComponent(id)}/status/sent`, { method: "POST" });
}

// Zoho's documented success for this endpoint is the bare envelope
// {code:0,message:"The invoices have been created."} — no invoice object — so
// a missing inline id is an acknowledgement, not a failure: return null and
// let the caller reconcile through the estimate's authoritative invoice_ids.
// A per-estimate refusal is reported only inside `data` as a numeric nonzero
// code under the same code:0 envelope; it is checked before any inline
// invoice so an error mixed with an invoice object can never bypass
// reconciliation.
export async function convertZohoEstimateToInvoice(id: string): Promise<{ invoice_id: string; invoice_number?: string } | null> {
  const json = await request<ZohoEnvelope & { invoices?: Array<{ invoice_id: string; invoice_number?: string }>; invoice?: { invoice_id: string; invoice_number?: string }; data?: unknown }>(`/invoices/fromestimates?estimate_ids=${encodeURIComponent(id)}`, { method: "POST" });
  const rejection = conversionRejectionCode(json.data);
  if (rejection !== null) throw new ZohoEstimateConversionRejectedError(rejection);
  const invoice = json.invoice ?? json.invoices?.[0];
  return invoice?.invoice_id ? invoice : null;
}

// Only a plain-object `data` carrying a numeric nonzero code is treated as a
// rejection; anything looser (string codes, arrays, missing data) stays on
// the conservative uncertain path.
function conversionRejectionCode(data: unknown): number | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const code = (data as { code?: unknown }).code;
  return typeof code === "number" && Number.isFinite(code) && code !== 0 ? code : null;
}

export async function getZohoInvoice(id: string): Promise<ZohoInvoice> {
  const json = await request<ZohoEnvelope & { invoice?: ZohoInvoice }>(`/invoices/${encodeURIComponent(id)}`);
  if (!json.invoice) throw new Error("Zoho invoice not found");
  return json.invoice;
}

// Financial-write helpers check the connection and scopes before dispatching.
// Any failure at that stage proves nothing was sent — it must surface as a
// rejection (the caller releases its claim and may retry), never as an
// ambiguous outcome. Known connection problems keep their operator guidance;
// unexpected failures get a generic message so internals never reach the UI.
async function financialWriteContext(): Promise<Awaited<ReturnType<typeof getZohoAccessContext>>> {
  try {
    return await getZohoAccessContext(false, true);
  } catch (error) {
    if (error instanceof ZohoRequestRejectedError) throw error;
    const message = error instanceof Error && /^(Zoho|ZOHO_)/.test(error.message)
      ? error.message
      : "Zoho Books could not be reached before the write; nothing was sent. Try again.";
    throw new ZohoRequestRejectedError(message);
  }
}

// A commercial PUT must never retry blindly: payment activity can change
// between attempts. The caller re-reads and reconciles any uncertain response.
export async function updateZohoInvoiceCommercial(id: string, lines: Array<{ item_id?: string; name: string; description: string; quantity: number; rate: number; discount: string }>, customerId: string): Promise<void> {
  const context = await financialWriteContext();
  requireScope(context, "ZohoBooks.invoices.UPDATE", "Reconnect Zoho Books with invoice update permission.");
  const operation = requestTail.then(() => requestRaw<ZohoEnvelope>(`/invoices/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify({ customer_id: customerId, line_items: lines, discount_type: "item_level", is_inclusive_tax: false }) }, 0, false, true));
  requestTail = operation.catch(() => undefined);
  await operation;
}

// Zoho numbers a converted invoice on its own sequence; the CRM renames it to
// the quotation's suffix (QT-677816 → INV-677816) so the documents tally.
// ignore_auto_number_generation=true is what makes invoice_number settable at
// all. PUT is retry-safe in `request`, so a lost response retries cleanly.
export async function renameZohoInvoice(id: string, invoiceNumber: string): Promise<ZohoInvoice> {
  await assertZohoInvoiceNumberingReady();
  const query = new URLSearchParams({ ignore_auto_number_generation: "true" });
  const json = await request<ZohoEnvelope & { invoice?: ZohoInvoice }>(`/invoices/${encodeURIComponent(id)}?${query}`, {
    method: "PUT",
    body: JSON.stringify({ invoice_number: invoiceNumber }),
  });
  if (!json.invoice) throw new Error("Zoho Books did not return the renumbered invoice");
  return json.invoice;
}

export async function listZohoCustomerPayments(customerId: string): Promise<ZohoCustomerPayment[]> {
  const context = await getZohoAccessContext(false, true);
  requireScope(context, "ZohoBooks.customerpayments.READ", PAYMENTS_SCOPE_MESSAGE);
  const payments: ZohoCustomerPayment[] = [];
  let page = 1;
  let hasMore = true;
  while (hasMore && page <= 20) {
    const query = new URLSearchParams({ customer_id: customerId, page: String(page), per_page: "200" });
    const json = await request<ZohoEnvelope & { customerpayments?: ZohoCustomerPayment[]; page_context?: { has_more_page?: boolean } }>(`/customerpayments?${query}`);
    const hasMorePage = json.page_context?.has_more_page;
    if (!Array.isArray(json.customerpayments) || typeof hasMorePage !== "boolean" || json.customerpayments.some(payment => typeof payment?.payment_id !== "string" || !payment.payment_id)) {
      throw new Error("Zoho customer payment lookup returned an incomplete page. Retry before recording or changing a payment.");
    }
    payments.push(...json.customerpayments);
    hasMore = hasMorePage;
    page += 1;
  }
  if (hasMore) throw new Error("Zoho customer payment lookup exceeded the safe page limit");
  return payments;
}

export async function getZohoCustomerPayment(id: string): Promise<ZohoCustomerPayment> {
  const context = await getZohoAccessContext(false, true);
  requireScope(context, "ZohoBooks.customerpayments.READ", PAYMENTS_SCOPE_MESSAGE);
  const json = await request<ZohoEnvelope & { payment?: ZohoCustomerPayment }>(`/customerpayments/${encodeURIComponent(id)}`);
  if (!json.payment) throw new Error("Zoho customer payment not found");
  return json.payment;
}

export async function listZohoInvoicePayments(
  customerId: string,
  invoiceId: string,
): Promise<ZohoCustomerPayment[]> {
  const summaries = await listZohoCustomerPayments(customerId);
  const candidates = [...new Map(summaries.map(payment => [payment.payment_id, payment])).values()];
  const payments: ZohoCustomerPayment[] = [];
  for (const summary of candidates) {
    const payment = await getZohoCustomerPayment(summary.payment_id);
    if (payment.payment_id !== summary.payment_id || payment.customer_id !== customerId || !Array.isArray(payment.invoices)) {
      throw new UserFacingError("A Zoho payment could not be verified. Reconcile existing payments before continuing.");
    }
    if (payment.invoices.some((invoice) => invoice.invoice_id === invoiceId)) payments.push(payment);
  }
  return payments;
}

export async function findZohoPaymentsByReference(
  customerId: string,
  invoiceId: string,
  reference: string,
): Promise<ZohoCustomerPayment[]> {
  const payments = await listZohoInvoicePayments(customerId, invoiceId);
  return payments.filter((payment) => payment.reference_number === reference);
}

export async function createZohoCustomerPayment(input: {
  customerId: string;
  invoiceId: string;
  amountCents: number;
  date: string;
  referenceNumber: string;
  accountId: string;
  paymentMode: string;
  description?: string;
}): Promise<ZohoCustomerPayment> {
  const context = await financialWriteContext();
  requireScope(context, "ZohoBooks.customerpayments.CREATE", PAYMENTS_SCOPE_MESSAGE);
  const amount = input.amountCents / 100;
  const json = await request<ZohoEnvelope & { payment?: ZohoCustomerPayment }>("/customerpayments", {
    method: "POST",
    body: JSON.stringify({
      customer_id: input.customerId,
      payment_mode: input.paymentMode,
      amount,
      date: input.date,
      reference_number: input.referenceNumber,
      description: input.description ?? `Deposit received for ${input.referenceNumber}`,
      account_id: input.accountId,
      invoices: [{ invoice_id: input.invoiceId, amount_applied: amount }],
    }),
  });
  if (!json.payment?.payment_id) throw new ZohoRequestUncertainError("Zoho Books did not return the customer payment it created");
  return json.payment;
}

export async function getZohoInvoicePdf(id: string): Promise<Uint8Array> {
  // Allow a partially-verified connection — a pdf fetch is a read, and a
  // connection whose estimate fields are still unverified can still fetch the
  // invoice it already owns.
  const context = await getZohoAccessContext(false, true);
  const url = new URL(`${context.apiBaseUrl}/invoices/${encodeURIComponent(id)}`);
  url.searchParams.set("organization_id", context.organizationId);
  url.searchParams.set("accept", "pdf");
  const response = await fetch(url, {
    headers: {
      Authorization: `Zoho-oauthtoken ${context.accessToken}`,
      Accept: "application/pdf",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Could not download the Zoho invoice PDF (${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const type = response.headers.get("content-type")?.toLowerCase() ?? "";
  const magic = new TextDecoder().decode(bytes.slice(0, 5));
  if (!type.includes("application/pdf") || bytes.length < 100 || magic !== "%PDF-") throw new Error("Zoho returned an invalid invoice PDF");
  return bytes;
}

export async function getZohoCustomerPaymentPdf(id: string): Promise<Uint8Array> {
  // Allow a partially-verified connection — a pdf fetch is a read, and a
  // connection whose estimate fields are still unverified can still fetch the
  // invoice it already owns.
  const context = await getZohoAccessContext(false, true);
  requireScope(context,"ZohoBooks.customerpayments.READ","Reconnect Zoho Books with customer payment read permission.");
  const url = new URL(`${context.apiBaseUrl}/customerpayments/${encodeURIComponent(id)}`);
  url.searchParams.set("organization_id", context.organizationId);
  url.searchParams.set("accept", "pdf");
  const response = await fetch(url, {
    headers: {
      Authorization: `Zoho-oauthtoken ${context.accessToken}`,
      Accept: "application/pdf",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Could not download the Zoho payment receipt PDF (${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const type = response.headers.get("content-type")?.toLowerCase() ?? "";
  const magic = new TextDecoder().decode(bytes.slice(0, 5));
  if (!type.includes("application/pdf") || bytes.length < 100 || magic !== "%PDF-") throw new Error("Zoho returned an invalid payment receipt PDF");
  return bytes;
}

// Invoice configuration deliberately does not depend on estimate templates/fields.
export async function getZohoInvoiceBinding() {
  const context = await getZohoAccessContext(false, true);
  requireScope(context, "ZohoBooks.invoices.READ", "Reconnect Zoho Books with invoice read permission.");
  return { organizationId: context.organizationId };
}
export async function listZohoCustomerInvoices(customerId: string): Promise<ZohoInvoice[]> {
  await getZohoInvoiceBinding();
  const invoices: ZohoInvoice[] = [];
  for (let page = 1; page <= 20; page++) {
    const query = new URLSearchParams({customer_id:customerId,page:String(page),per_page:"200"});
    const response = await request<ZohoEnvelope & { invoices?: ZohoInvoice[]; page_context?: { has_more_page?: boolean } }>(`/invoices?${query}`);
    if (!Array.isArray(response.invoices) || typeof response.page_context?.has_more_page !== "boolean") throw new Error("Invoice search was incomplete. Retry before creating an invoice.");
    for (const summary of response.invoices) {
      const invoice = await getZohoInvoice(summary.invoice_id);
      if (invoice.invoice_id !== summary.invoice_id || invoice.customer_id !== customerId) throw new Error("Invoice search identity mismatch");
      invoices.push(invoice);
    }
    if (!response.page_context.has_more_page) return invoices;
  }
  throw new Error("Invoice search exceeded the safe page limit");
}
export async function createZohoOrderInvoice(input: { customerId: string; orderId: string; lines: Parameters<typeof updateZohoInvoiceCommercial>[1]; date: string; invoiceNumber?: string }): Promise<ZohoInvoice> {
  const context = await financialWriteContext();
  requireScope(context,"ZohoBooks.invoices.CREATE","Reconnect Zoho Books with invoice create permission.");
  const operation=requestTail.then(()=>requestRaw<ZohoEnvelope & {invoice?:ZohoInvoice}>(input.invoiceNumber?"/invoices?ignore_auto_number_generation=true":"/invoices",{method:"POST",body:JSON.stringify({...(input.invoiceNumber?{invoice_number:input.invoiceNumber}:{}),customer_id:input.customerId,reference_number:`CRM-ORDER-${input.orderId}`,date:input.date,line_items:input.lines,discount_type:"item_level",is_inclusive_tax:false})},0,false,true));
  requestTail=operation.catch(()=>undefined);
  const response=await operation;
  if(!response.invoice?.invoice_id) throw new ZohoRequestUncertainError("Invoice creation acknowledgement did not contain an ID. Reconcile before retrying.");
  return response.invoice;
}
