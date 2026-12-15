import "dotenv/config";
import ExcelJS from "exceljs";
import { Pool, types } from "pg";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Kysely, PostgresDialect, type Transaction } from "kysely";
import { FUNNEL_STAGES, LEAD_OUTCOMES, CONTACT_CHANNELS, LEAD_SOURCES, PRIMARY_PRODUCTS, CLOSURE_REASONS } from "../src/lib/leads/funnel-types";
import type { DB } from "../src/lib/db/schema";
import { findOrCreateCustomer } from "../src/lib/customers/identity";
import { mobileKey, normalizeTelegramChatId } from "../src/lib/customers/identity-key";

// Defaults to a read-only dry run. No rows are deleted and no backups are made.
const filename = process.argv[2];
const apply = process.argv.includes("--apply");
types.setTypeParser(1082, value => value); // DATE is a calendar date, not an instant.
if (!filename) throw new Error("Pass the source workbook path");
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 1, ssl: { rejectUnauthorized: false } });
const text = (cell: ExcelJS.Cell) => cell.text.trim();
const date = (cell: ExcelJS.Cell, timestamp = false): string | null => {
  const value = cell.value;
  if (value === null || value === "") return null;
  if (!(value instanceof Date)) throw new Error(`Row ${cell.row} ${cell.address}: expected an Excel date`);
  // Excel stores Singapore wall-clock values; ExcelJS reads them as UTC.
  return timestamp ? new Date(value.getTime() - 8 * 3600000).toISOString() : value.toISOString().slice(0, 10);
};
// Database rows include dynamically selected columns; identifiers below are
// exclusively program-owned, never supplied by workbook contents.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RecordData = Record<string, any>;
async function main() {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filename);
  const sheet = workbook.getWorksheet("Leads");
  if (!sheet || text(sheet.getCell("A4")) !== "Lead ID" || text(sheet.getCell("AG4")) !== "Unanswered Follow-Up Attempts") throw new Error("Unexpected workbook structure");
  const digest = createHash("sha256").update(await readFile(filename)).digest("hex").slice(0, 16);
  const client = await pool.connect();
  // Phase 18A: leads resolve their customer through the shared identity
  // helper. Bind a Kysely view to THIS client so the helper runs inside the
  // script's own transaction (release is a no-op; the script owns the client).
  const identityDb = new Kysely<DB>({ dialect: new PostgresDialect({ pool: {
    connect: async () => ({ query: client.query.bind(client), release: () => {} }),
    end: async () => {},
  } as never }) });
  const identityTrx = identityDb as unknown as Transaction<DB>;
  try {
    await client.query("begin");
    if (apply) await client.query("set local lock_timeout = '5s'");
    if (apply) await client.query("lock table leads in share row exclusive mode");
    // Phase 18D: name, mobile and Telegram chat belong to the lead's customer
    // (the leads columns are stale mirrors being retired). Read them from the
    // customer, under the names the matching below uses.
    const existing: RecordData[] = (await client.query(`select l.*, c.name as customer_name,
        c.mobile as customer_mobile, c.telegram_chat_id as customer_telegram_chat_id
      from leads l join customers c on c.id = l.customer_id`)).rows
      .map(({ customer_name, customer_mobile, customer_telegram_chat_id, ...lead }) =>
        ({ ...lead, name: customer_name, mobile: customer_mobile, telegram_chat_id: customer_telegram_chat_id }));
    // Phase 18B: once a non-draft current-cycle job exists, the job owns the
    // lead stage — the same input set the derive/guard uses, declined jobs
    // included. The workbook may still sync independent lead fields, but its
    // funnel_stage value for those rows is ignored and reported.
    const jobOwnedStageRows: number[] = [];
    const jobOwnedStages = new Set<string>((await client.query(
      "select distinct o.lead_id from orders o join leads l on l.id=o.lead_id where o.lead_cycle=l.cycle and not o.is_draft",
    )).rows.map(r => r.lead_id));
    const baselineIds = new Set((await client.query("select lead_id from lead_import_baselines")).rows.map(r=>r.lead_id));
    const profiles: RecordData[] = (await client.query("select id, full_name, is_presales_owner from profiles where is_active")).rows;
    const presales = profiles.find(p => p.is_presales_owner)?.id;
    // The workbook's name/mobile/Telegram (identity) resolve a new lead's
    // customer and are checked against an existing lead's customer; they are
    // never written to the lead (patch).
    type WorkbookIdentity = { name: string | null; mobile: string | null; telegram_chat_id: string | null };
    const plans: { row: number; current?: RecordData; patch: RecordData; identity: WorkbookIdentity; appointment: string | null; followups: number | null; resolveCustomer?: boolean }[] = [];
    const issues: string[] = [], skipped: number[] = [];
    const seen = new Set<string>();
    const enumValue = (r: ExcelJS.Row, col: number, allowed: readonly string[]) => {
      const value = text(r.getCell(col));
      if (value && !allowed.includes(value)) throw new Error(`Row ${r.number} column ${col}: unsupported value ${value}`);
      return value || null;
    };
    sheet.eachRow((r, n) => {
      if (n < 5 || !text(r.getCell(1))) return;
      const ref = text(r.getCell(1)), name = text(r.getCell(2)), stage = text(r.getCell(6));
      if (!FUNNEL_STAGES.includes(stage as never)) { skipped.push(n); return; }
      let matches = ["TG", "WA", "WA-SEM", "Carousell"].includes(ref) ? [] : existing.filter(l => l.lead_ref === ref);
      if (!matches.length) matches = existing.filter(l => l.source_ref === ref && l.name.trim() === name);
      if (!matches.length && !["TG", "WA", "WA-SEM", "Carousell"].includes(ref)) matches = existing.filter(l => l.source_ref === ref);
      if (!matches.length && text(r.getCell(34))) matches = existing.filter(l => l.telegram_chat_id === text(r.getCell(34)) && (!text(r.getCell(21)) || l.contact_channel === text(r.getCell(21))));
      // Changed placeholder references/names require corroborating initiation
      // timestamp and channel, never a name-only fuzzy match.
      if (!matches.length) matches = existing.filter(l =>
        date(r.getCell(4), true) === l.first_initiated_at?.toISOString() &&
        text(r.getCell(21)) === l.contact_channel &&
        (l.name.trim() === name || name.startsWith(l.name.trim() + " (")));
      if (matches.length > 1) { issues.push(`Row ${n}: ambiguous identity`); return; }
      const current = matches[0];
      if (current?.is_archived) { issues.push(`Row ${n}: matches archived lead`); return; }
      const key = current?.id ?? ref + "|" + name;
      if (seen.has(key)) { issues.push(`Row ${n}: duplicate source lead`); return; }
      seen.add(key);
      if (!current && !name) { issues.push(`Row ${n}: new lead without name`); return; }
      const patch: RecordData = { funnel_stage: stage };
      const identity: WorkbookIdentity = { name: name || null, mobile: text(r.getCell(25)) || null, telegram_chat_id: text(r.getCell(34)) || null };
      const direct = { development: 24, interaction_summary: 13, historical_summary: 35, action_detail: 10 };
      for (const [field, col] of Object.entries(direct)) if (text(r.getCell(col))) patch[field] = text(r.getCell(col));
      if (current?.historical_summary && patch.historical_summary && !current.historical_summary.includes(patch.historical_summary)) patch.historical_summary = current.historical_summary + "\n" + patch.historical_summary;
      else if (current?.historical_summary && patch.historical_summary) patch.historical_summary = current.historical_summary;
      for (const [field, col, allowed] of [
        ["last_outcome", 8, LEAD_OUTCOMES], ["contact_channel", 21, CONTACT_CHANNELS], ["source", 22, LEAD_SOURCES], ["primary_product", 23, PRIMARY_PRODUCTS], ["closure_reason", 32, CLOSURE_REASONS],
      ] as const) { const value = enumValue(r, col, allowed); if (value) patch[field] = value; }
      const direction = enumValue(r, 3, ["Inbound", "Outbound"]);
      if (direction) patch.inbound_outbound = direction;
      const lastBy = enumValue(r, 20, ["Customer", "Us"]);
      if (lastBy) patch.last_message_by = lastBy === "Customer" ? "Inbound" : "Outbound";
      const keys = enumValue(r, 16, ["Yes", "No"]);
      if (keys) patch.keys_collected = keys === "Yes";
      for (const [field, col, timestamp] of [
        ["first_initiated_at",4,true], ["last_contact_at",5,true], ["next_action_date",11,false], ["move_in_date",17,false], ["last_customer_response_at",19,true],
      ] as const) { const value = date(r.getCell(col), timestamp); if (value) patch[field] = value; }
      const quoteValue = r.getCell(14).value;
      const quote = quoteValue && typeof quoteValue === "object" && "result" in quoteValue ? quoteValue.result : quoteValue;
      // Phase 18 §E: the workbook's quote column is the lead's estimate; real
      // quotes live on jobs, and the quotation breakdown / sent date columns
      // (31, 29) are no longer synced onto the lead.
      if (quote !== null && quote !== "") {
        if (typeof quote !== "number" || quote < 0) throw new Error(`Row ${n}: invalid quote`);
        patch.estimated_value_cents = Math.round(quote * 100);
      }
      const consultant = text(r.getCell(26));
      if (consultant) {
        const owners = profiles.filter(p => p.full_name?.toLowerCase() === consultant.toLowerCase() || p.full_name?.toLowerCase().startsWith(consultant.toLowerCase() + "."));
        if (owners.length !== 1) { issues.push(`Row ${n}: unresolved consultant ${consultant}`); return; }
        patch.assigned_consultant_id = owners[0].id;
        patch.owner_id = owners[0].id;
      } else if (!current) patch.owner_id = presales ?? null;
      if (!current) {
        const uniqueRef = !existing.some(l => l.lead_ref === ref) && !["TG", "WA", "WA-SEM", "Carousell"].includes(ref);
        patch.lead_ref = uniqueRef ? ref : ref + "-sync-" + createHash("sha256").update(ref + "|" + name).digest("hex").slice(0, 10);
        patch.source_ref = ref;
        patch.contact_channel ??= ref.startsWith("TG") ? "Telegram" : ref.startsWith("WA") ? "WhatsApp" : "Other";
      }
      if (["Lost", "Not Qualified"].includes(stage) && !patch.closure_reason && !current?.closure_reason && (!current || current.funnel_stage !== stage)) patch.closure_reason = "Other";
      if (current && jobOwnedStages.has(current.id) && patch.funnel_stage !== current.funnel_stage) {
        delete patch.funnel_stage;
        jobOwnedStageRows.push(n);
      }
      const attempts = r.getCell(33).value;
      if (attempts !== null && (typeof attempts !== "number" || !Number.isInteger(attempts) || attempts < 0)) throw new Error(`Row ${n}: invalid follow-up count`);
      if (typeof attempts === "number") patch.unanswered_followups = attempts;
      const appointment = date(r.getCell(27), true);
      if (appointment) {
        // Preserve imported scheduling data without creating a calendar booking.
        const note = "Workbook appointment date/time (Singapore): " + new Date(new Date(appointment).getTime() + 8 * 3600000).toISOString().slice(0,16).replace("T"," ");
        const summary = patch.historical_summary ?? current?.historical_summary ?? "";
        if (!summary.includes(note)) patch.historical_summary = [summary, note].filter(Boolean).join("\n");
      }
      plans.push({ row:n, current, patch, identity, appointment: date(r.getCell(27), true), followups: typeof attempts === "number" ? attempts : null });
    });
    // Identity rules (Phase 18A): a new lead, or an existing lead with no
    // customer, resolves its customer by mobile key / Telegram chat id. A new
    // row whose customer already has a lead, or two new rows naming the same
    // person, is a per-row issue — the sync never creates a duplicate lead.
    // A mobile change on a lead with a customer must not collide with another
    // customer (the CRM's Link flow resolves that, not the sync).
    const live = (await client.query(`select c.id, c.name, c.mobile_key, c.telegram_chat_id,
        (select l.lead_ref from leads l where l.customer_id = c.id and not l.is_archived order by l.created_at desc limit 1) as lead_ref
      from customers c where c.merged_into_id is null and not c.identity_suppressed`)).rows as RecordData[];
    const holder = (keyValue: string | null, telegram: string | null) =>
      live.find(c => (keyValue && c.mobile_key === keyValue) || (telegram && c.telegram_chat_id === telegram));
    const newKeys = new Map<string, number>();
    for (const plan of plans) {
      const mobile = plan.identity.mobile ?? plan.current?.mobile ?? null;
      const telegram = normalizeTelegramChatId(plan.identity.telegram_chat_id ?? plan.current?.telegram_chat_id ?? null);
      const keyValue = mobileKey(mobile);
      if (plan.current?.customer_id) {
        if (plan.identity.mobile && plan.identity.mobile !== plan.current.mobile && keyValue) {
          const other = live.find(c => c.mobile_key === keyValue && c.id !== plan.current!.customer_id);
          if (other) issues.push(`Row ${plan.row}: new mobile matches customer ${other.name}${other.lead_ref ? `, lead ${other.lead_ref}` : ""} — link them in the CRM first`);
        }
        continue;
      }
      plan.resolveCustomer = true;
      if (plan.current) continue; // existing lead without a customer (none since 18A: the join above requires one)
      const match = holder(keyValue, telegram);
      if (match?.lead_ref) issues.push(`Row ${plan.row}: ${match.name} already has lead ${match.lead_ref} — update that lead instead of adding another`);
      for (const identity of [keyValue && `m:${keyValue}`, telegram && `t:${telegram}`]) {
        if (!identity) continue;
        const earlier = newKeys.get(identity);
        if (earlier !== undefined) issues.push(`Row ${plan.row}: same mobile/Telegram as new row ${earlier} — would create a duplicate lead`);
        else newKeys.set(identity, plan.row);
      }
    }
    const changes: Record<string, number> = {};
    const same = (a: unknown, b: unknown) => a instanceof Date ? (typeof b === "string" && b.length === 10 ? a.toISOString().slice(0, 10) === b : a.toISOString() === b) : a === b;
    for (const plan of plans) for (const [key,value] of Object.entries(plan.patch)) if (!same(plan.current?.[key], value)) changes[key] = (changes[key] ?? 0) + 1;
    // A matched lead's workbook name/mobile/Telegram that differs from its
    // customer is not synced (customer edits go through the CRM); listed so the
    // difference is not silent.
    const identityNotSynced = plans.filter(p => p.current && (
      (p.identity.name && p.identity.name !== String(p.current.name ?? "").trim())
      || (p.identity.mobile && mobileKey(p.identity.mobile) !== mobileKey(p.current.mobile))
      || (p.identity.telegram_chat_id && normalizeTelegramChatId(p.identity.telegram_chat_id) !== (p.current.telegram_chat_id ?? null)))).map(p => p.row);
    console.log(JSON.stringify({ mode: apply ? "APPLY" : "DRY RUN", digest, workbookLeads: plans.length, matched: plans.filter(p=>p.current).length, new: plans.filter(p=>!p.current).length, customersToResolve: plans.filter(p=>p.resolveCustomer).length, skippedNonLeadRows:skipped, issues, fieldsChanged:changes, identityNotSynced, appointmentRows: plans.filter(p=>p.appointment).map(p=>p.row), followupConflicts: plans.filter(p=>p.current && p.followups !== null && p.current.unanswered_followups !== p.followups).map(p=>p.row), jobOwnedStageRows, unmatchedExisting: existing.filter(l=>!l.is_archived && !plans.some(p=>p.current?.id===l.id)).length }, null, 2));
    if (issues.length) throw new Error("Sync blocked by validation issues; no changes made");
    if (!apply) { await client.query("rollback"); return; }
    let inserted = 0, updated = 0, unchanged = 0;
    const verified: { id: string; patch: RecordData }[] = [];
    for (const plan of plans) {
      const { current, patch } = plan;
      const changed = Object.entries(patch).some(([key,value]) => !same(current?.[key],value));
      if (!changed && !plan.resolveCustomer && current && baselineIds.has(current.id)) { unchanged++; continue; }
      if (plan.resolveCustomer) {
        const resolved = await findOrCreateCustomer(identityTrx, {
          name: plan.identity.name ?? current?.name,
          mobile: plan.identity.mobile ?? current?.mobile ?? null,
          // A non-numeric workbook value is not an identity (and the strict
          // app parser would refuse it): pass the normalised chat id or null.
          telegramChatId: normalizeTelegramChatId(plan.identity.telegram_chat_id ?? current?.telegram_chat_id ?? null),
          createdBy: patch.owner_id ?? current?.owner_id ?? presales ?? null,
        });
        patch.customer_id = resolved.customerId;
      }
      let id = current?.id as string | undefined;
      if (!id) {
        const columns = Object.keys(patch);
        const result = await client.query(`insert into leads (${columns.map(c=>'"'+c+'"').join(",")}) values (${columns.map((_,i)=>"$"+(i+1)).join(",")}) returning id`, Object.values(patch));
        id = result.rows[0].id;
        inserted++;
      } else updated++;
      const snapshot = { ...current, ...patch };
      await client.query(`insert into lead_import_baselines
        (lead_id,as_of,unanswered_followups,last_contact_at,last_customer_response_at,last_message_by)
        values ($1,now(),$2,$3,$4,$5)
        on conflict (lead_id) do update set as_of=excluded.as_of,
        unanswered_followups=excluded.unanswered_followups,last_contact_at=excluded.last_contact_at,
        last_customer_response_at=excluded.last_customer_response_at,last_message_by=excluded.last_message_by`,
        [id,snapshot.unanswered_followups ?? 0,snapshot.last_contact_at ?? null,snapshot.last_customer_response_at ?? null,snapshot.last_message_by ?? null]);
      await client.query("insert into lead_interactions (lead_id,occurred_at,interaction_type,note,channel) values ($1,now(),'Note',$2,$3)", [id, `Workbook sync ${digest}, Leads row ${plan.row}. Imported latest worksheet values; historical interactions retained.`, patch.contact_channel ?? current?.contact_channel ?? "Other"]);
      // Interaction insertion refreshes rollups. Restore the imported snapshot
      // (and unchanged CRM values) after that trigger, without fabricating messages.
      const update = {
        ...(current ? Object.fromEntries(["unanswered_followups","last_message_by","last_contact_at","last_customer_response_at"].map(key=>[key,current[key]])) : {}),
        ...patch, updated_at: new Date(),
      };
      const columns = Object.keys(update);
      await client.query(`update leads set ${columns.map((c,i)=>'"'+c+'"=$'+(i+1)).join(",")} where id=$${columns.length+1}`, [...Object.values(update), id]);
      if (patch.funnel_stage && (!current || current.funnel_stage !== patch.funnel_stage)) await client.query("insert into lead_stage_events (lead_id,from_stage,to_stage,changed_at,source) values ($1,$2,$3,now(),'system')",[id,current?.funnel_stage ?? null,patch.funnel_stage]);
      verified.push({id:id!,patch});
    }
    for (const {id,patch} of verified) {
      await client.query("select refresh_lead_interaction_state($1)",[id]);
      const row = (await client.query("select * from leads where id=$1",[id])).rows[0];
      for (const [key,value] of Object.entries(patch)) if (!same(row[key],value)) throw new Error(`Verification failed for field ${key}; rolling back`);
    }
    await client.query("commit");
    console.log(JSON.stringify({committed:true,inserted,updated,unchanged,verified:verified.length}));
  } catch (error) { await client.query("rollback"); throw error; }
  finally { client.release(); await identityDb.destroy(); await pool.end(); }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
