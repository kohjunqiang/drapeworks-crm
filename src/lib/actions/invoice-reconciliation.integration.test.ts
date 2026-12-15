import { randomUUID } from "node:crypto";
import { afterAll,afterEach,beforeAll,beforeEach,describe,expect,it,vi } from "vitest";
import { sql, type Kysely } from "kysely";
const mocks=vi.hoisted(()=>({session:vi.fn(),role:vi.fn(),invoice:vi.fn(),list:vi.fn(),create:vi.fn(),put:vi.fn(),payments:vi.fn(),payment:vi.fn(),createPayment:vi.fn(),paymentConfig:vi.fn(),paymentsReady:vi.fn(),estimate:vi.fn(),contact:vi.fn(),contacts:vi.fn()}));
vi.mock("server-only",()=>({}));vi.mock("next/cache",()=>({revalidatePath:vi.fn()}));
vi.mock("@/lib/auth/require-role",()=>({requireSession:mocks.session,requireRole:mocks.role}));
vi.mock("@/lib/zoho/books",async original=>({...await original<typeof import("@/lib/zoho/books")>(),getZohoInvoiceBinding:async()=>({organizationId:"org-test"}),getZohoInvoice:mocks.invoice,listZohoCustomerInvoices:mocks.list,createZohoOrderInvoice:mocks.create,updateZohoInvoiceCommercial:mocks.put,listZohoCustomerPayments:mocks.payments,getZohoCustomerPayment:mocks.payment,createZohoCustomerPayment:mocks.createPayment,getZohoDepositPaymentConfig:mocks.paymentConfig,assertZohoCustomerPaymentsReady:mocks.paymentsReady,getZohoEstimate:mocks.estimate,getZohoContact:mocks.contact,listZohoContacts:mocks.contacts}));
// The lifecycle advisory-lock helper is mocked only in this legacy suite —
// real lock coordination is exercised against Postgres in
// zoho-safeguards.integration.test.ts.
vi.mock("@/lib/zoho/connection",async original=>({...await original<typeof import("@/lib/zoho/connection")>(),assertZohoConnectionWritable:vi.fn(async()=>{})}));
vi.mock("./procurement",()=>({generateOrderPos:vi.fn()}));
import { db } from "@/lib/db/kysely";
import { previewOrderInvoice,createInvoiceAndRecordDepositUi,saveOrderInvoiceItems,createInvoiceFromOrder,selectInvoiceSource,linkExistingOrderInvoice,continueOrderInvoice,confirmCurrentInvoiceItems,reconcileOrderInvoiceUi,searchInvoiceCustomersUi,confirmInvoiceCustomerUi } from "./order-invoice";
import { advanceOrderStatus, advanceOrderStatusUi } from "./status";
import { confirmManufactureMeasurements } from "./manufacture";
import { confirmOrderInvoiceDeposit, loadInvoiceLedger } from "@/lib/invoices/service";
import { LEDGER_DEPOSIT_AMOUNT_WRITE_ERROR } from "@/lib/payments/amount-write-guard";
import type { ZohoInvoice,ZohoCustomerPayment } from "@/lib/zoho/books";
const url=process.env.INVOICE_FLOW_TEST_DATABASE_URL,actor=randomUUID();
let orderId:string,customerId:string,leadId:string,invoice:ZohoInvoice|null,payment:ZohoCustomerPayment|null;
const lines=[{name:"Curtains",description:"Living room\nSheer curtains",quantity:1,rateCents:473000,discountPercent:0},{name:"Installation",description:"23 units",quantity:23,rateCents:1000,discountPercent:0},{name:"Installation waiver",description:"Agreed waiver",quantity:1,rateCents:-23000,discountPercent:0}];
const forbiddenPaymentUse=()=>{throw new Error("Payment APIs and payment config are outside invoice sync");};
describe.skipIf(!url)("invoice-only actual Postgres actions",()=>{
 beforeAll(async()=>{const u=new URL(url!);if(u.hostname!=="127.0.0.1"||u.port!=="55439"||u.pathname!=="/drapeworks_priority_local")throw new Error("Refusing non-disposable database");process.env.DATABASE_URL=url;
  await db.transaction().execute(async trx=>{
   await sql`insert into auth.users(id,email) values(${actor}::uuid,${`invoice-${actor}@example.test`})`.execute(trx);
   // Replace only this brand-new synthetic profile before any FK refers to it.
   // This leaves the shared presales tester and production role guards untouched.
   await sql`delete from public.profiles where id=${actor}::uuid`.execute(trx);
   await sql`insert into public.profiles(id,email,role,full_name) values(${actor}::uuid,${`invoice-${actor}@example.test`},'admin','Invoice flow test admin')`.execute(trx);
  });
 });
 const seed=async()=>{
  vi.resetAllMocks();mocks.paymentsReady.mockResolvedValue(undefined);orderId=randomUUID();customerId=randomUUID();leadId=randomUUID();invoice=null;payment=null;
  mocks.session.mockResolvedValue({user:{id:actor},profile:{role:"admin"}});mocks.role.mockImplementation(async(roles:string[])=>{const s=await mocks.session();if(!roles.includes(s.profile.role))throw new Error("Forbidden");return s;});
  mocks.contact.mockResolvedValue({contact_id:"selected-contact",contact_name:"Selected customer",status:"active",contact_type:"customer"});mocks.contacts.mockResolvedValue([{contact_id:"selected-contact",contact_name:"Selected customer",status:"active",contact_type:"customer"}]);
  mocks.estimate.mockRejectedValue(new Error("Estimate endpoint must never be used"));mocks.payments.mockImplementation(forbiddenPaymentUse);mocks.payment.mockImplementation(forbiddenPaymentUse);mocks.createPayment.mockImplementation(forbiddenPaymentUse);mocks.paymentConfig.mockImplementation(forbiddenPaymentUse);
  mocks.list.mockImplementation(async()=>invoice?[structuredClone(invoice)]:[]);mocks.invoice.mockImplementation(async(id:string)=>{if(!invoice||invoice.invoice_id!==id)throw new Error("Not found");return structuredClone(invoice);});
  mocks.create.mockImplementation(async(input:{orderId:string;customerId:string;lines:NonNullable<ZohoInvoice["line_items"]>})=>{invoice={invoice_id:`inv-${orderId}`,invoice_number:"INV-4730",reference_number:`CRM-ORDER-${input.orderId}`,customer_id:input.customerId,currency_code:"SGD",status:"sent",total:4730,payment_made:0,balance:4730,credits_applied:0,write_off_amount:0,ach_payment_initiated:false,line_items:input.lines};return structuredClone(invoice);});
  mocks.put.mockImplementation(async(_id:string,items:ZohoInvoice["line_items"])=>{invoice!.line_items=items;});
  await sql`insert into public.customers(id,name,mobile,created_by) values(${customerId}::uuid,'Invoice-only customer','90000000',${actor}::uuid)`.execute(db);
  await sql`insert into public.customer_zoho_links(customer_id,zoho_contact_id,confirmed_by) values(${customerId}::uuid,${`contact-${customerId}`},${actor}::uuid)`.execute(db);
  await sql`insert into public.leads(id,customer_id,lead_ref,contact_channel,owner_id,lead_status,funnel_stage,first_initiated_at) values(${leadId}::uuid,${customerId}::uuid,${`INVOICE-${leadId}`},'Other',${actor}::uuid,'Active','Qualify Lead',now())`.execute(db);
  await sql`insert into public.orders(id,customer_id,consultant_id,lead_id,seq_year,seq_num,display_id,property_type,development,site_address,unit_type,price_quoted_cents,deposit_cents,freight_mode,channel,extra_install_sgd_cents,discount_bps,is_draft,product_line) values(${orderId}::uuid,${customerId}::uuid,${actor}::uuid,${leadId}::uuid,2026,${Math.floor(Math.random()*900000000)+100000000},'','HDB','Synthetic','1 Test Way','4-room',473000,236500,'air','standard',0,0,false,'curtain')`.execute(db);
  await sql`insert into public.order_status_events(order_id,status,note,created_by) values(${orderId}::uuid,'order_recorded','Synthetic invoice-only test',${actor}::uuid)`.execute(db);
 };
 const cleanup=async(ids:{order:string,customer:string,lead:string}={order:orderId,customer:customerId,lead:leadId})=>{if(ids.order)await db.transaction().execute(async trx=>{await sql`select set_config('app.allow_locked_order_delete','on',true)`.execute(trx);await sql`delete from public.order_payments where order_id=${ids.order}::uuid`.execute(trx);await sql`delete from public.orders where id=${ids.order}::uuid and customer_id=${ids.customer}::uuid`.execute(trx);await sql`delete from public.appointment_events where lead_id=${ids.lead}::uuid`.execute(trx);await sql`delete from public.appointments where lead_id=${ids.lead}::uuid`.execute(trx);await sql`delete from public.lead_stage_events where lead_id=${ids.lead}::uuid`.execute(trx);await sql`delete from public.lead_interactions where lead_id=${ids.lead}::uuid`.execute(trx);await sql`delete from public.lead_import_baselines where lead_id=${ids.lead}::uuid`.execute(trx);await sql`delete from public.lead_legacy_import where lead_id=${ids.lead}::uuid`.execute(trx);await sql`delete from public.leads where id=${ids.lead}::uuid`.execute(trx);await sql`delete from public.customer_zoho_links where customer_id=${ids.customer}::uuid`.execute(trx);await sql`delete from public.customers where id=${ids.customer}::uuid`.execute(trx);});};
 const sweepActorFixtures=async()=>{
  await db.transaction().execute(async trx=>{
   await sql`select set_config('app.allow_locked_order_delete','on',true)`.execute(trx);
   await sql`delete from public.order_payments where order_id in (select id from public.orders where consultant_id=${actor}::uuid or customer_id in (select id from public.customers where created_by=${actor}::uuid))`.execute(trx);
   await sql`delete from public.orders where consultant_id=${actor}::uuid or customer_id in (select id from public.customers where created_by=${actor}::uuid)`.execute(trx);
  });
  await sql`delete from public.appointment_events where lead_id in (select id from public.leads where owner_id=${actor}::uuid)`.execute(db);
  await sql`delete from public.appointments where lead_id in (select id from public.leads where owner_id=${actor}::uuid)`.execute(db);
  await sql`delete from public.lead_stage_events where lead_id in (select id from public.leads where owner_id=${actor}::uuid)`.execute(db);
  await sql`delete from public.lead_interactions where lead_id in (select id from public.leads where owner_id=${actor}::uuid)`.execute(db);
  await sql`delete from public.lead_import_baselines where lead_id in (select id from public.leads where owner_id=${actor}::uuid)`.execute(db);
  await sql`delete from public.lead_legacy_import where lead_id in (select id from public.leads where owner_id=${actor}::uuid)`.execute(db);
  await sql`delete from public.leads where owner_id=${actor}::uuid`.execute(db);
  await sql`delete from public.customers where created_by=${actor}::uuid`.execute(db);
 };
 beforeEach(async()=>{await sweepActorFixtures();await seed();});afterEach(async()=>{await cleanup();});afterAll(async()=>{try{await sweepActorFixtures();await sql`delete from auth.users where id=${actor}::uuid`.execute(db);}finally{await db.destroy();}});
 function addPayment(){payment={payment_id:`payment-${orderId}`,payment_number:"PAY-2365",customer_id:invoice!.customer_id,payment_mode:"PayNow",account_id:"bank",amount:2365,invoices:[{invoice_id:invoice!.invoice_id,amount_applied:2365}]};invoice!.payment_made=2365;invoice!.balance=2365;invoice!.status="partially_paid";}
 function allowPaymentChecks(){mocks.payments.mockImplementation(async()=>payment?[{payment_id:payment.payment_id}]:[]);mocks.payment.mockImplementation(async(id:string)=>{if(!payment||payment.payment_id!==id)throw new Error("Missing payment");return structuredClone(payment);});mocks.createPayment.mockImplementation(async()=>{addPayment();return structuredClone(payment!);});mocks.paymentConfig.mockReturnValue({accountId:"bank",paymentMode:"PayNow"});}
 const preview=()=>previewOrderInvoice(orderId);
 const save=async()=>{const r=await preview();await saveOrderInvoiceItems({orderId,fingerprint:r.fingerprint,totalCents:473000,lines});};
 const create=async()=>{await save();const r=await preview();await createInvoiceFromOrder({orderId,fingerprint:r.fingerprint});};
 const protectedState=async()=>({order:await db.selectFrom("orders").select(["current_status","deposit_cents","lead_id","price_quoted_cents"]).where("id","=",orderId).executeTakeFirstOrThrow(),ledger:(ledger=>({payment_id:ledger?.payment_id??null,payment_number:ledger?.payment_number??null,payment_state:ledger?.payment_state??null,claim_token:ledger?.claim_token??null,claim_kind:ledger?.claim_kind??null}))(await loadInvoiceLedger(orderId)),events:await db.selectFrom("order_status_events").select("status").where("order_id","=",orderId).orderBy("created_at").orderBy("id").execute(),lead:await db.selectFrom("leads").select(["id","lead_status","funnel_stage","last_outcome"]).where("id","=",leadId).executeTakeFirstOrThrow(),leadEvents:await db.selectFrom("lead_stage_events").select(["from_stage","to_stage"]).where("lead_id","=",leadId).execute()});
 const auditActions=async()=>(await sql<{action:string}>`select action from public.order_invoice_audit where order_id=${orderId}::uuid order by created_at,id`.execute(db)).rows.map(row=>row.action);
 const expectNoPaymentUse=()=>{expect(mocks.payments).not.toHaveBeenCalled();expect(mocks.payment).not.toHaveBeenCalled();expect(mocks.createPayment).not.toHaveBeenCalled();expect(mocks.paymentConfig).not.toHaveBeenCalled();};
 it("creates directly from CRM invoice items without quotations, estimates or payment reads",async()=>{let r=await preview();expect(r.crm).toBeNull();expect(r.canCreate).toBe(false);await create();r=await preview();expect(r.equal).toBe(true);expect(r.syncComplete).toBe(false);expect(r.invoiceNumber).toBe("INV-4730");expect((await loadInvoiceLedger(orderId))?.document?.lines[2].rateCents).toBe(-23000);expect(await db.selectFrom("order_quotations").select("id").where("order_id","=",orderId).execute()).toEqual([]);expect(mocks.estimate).not.toHaveBeenCalled();expect(mocks.put).not.toHaveBeenCalled();expectNoPaymentUse();});
 it("continues a matched invoice while paid state, missing payment details and local payment claims stay out of scope",async()=>{
  await create();const initial=await preview();addPayment();invoice!.status="paid";invoice!.payment_made=4730;invoice!.balance=0;delete invoice!.credits_applied;delete invoice!.write_off_amount;delete invoice!.tax_amount_withheld;delete invoice!.ach_payment_initiated;
  const claim=randomUUID();await sql`update public.order_invoice_ledger set payment_id='local-payment',payment_number='LOCAL-PAY',payment_state='pending',claim_token=${claim}::uuid,claim_kind='payment' where order_id=${orderId}::uuid`.execute(db);
  const before=await protectedState();const auditsBefore=await auditActions();const r=await preview();expect(r.equal).toBe(true);expect(r.syncComplete).toBe(false);expect(r.fingerprint).toBe(initial.fingerprint);expect(r.mutationFingerprint).not.toBe(initial.mutationFingerprint);
  await expect(continueOrderInvoice({orderId,fingerprint:r.fingerprint,paymentId:"local-payment"})).rejects.toThrow();expect(await auditActions()).toEqual(auditsBefore);
  await continueOrderInvoice({orderId,fingerprint:r.fingerprint});expect(await protectedState()).toEqual(before);expect(await auditActions()).toEqual([...auditsBefore,"invoice_sync_verified"]);expect((await loadInvoiceLedger(orderId))?.verified_fingerprint).toBeTruthy();
  const unchanged=await protectedState();let fresh=await preview();expect(fresh.syncComplete).toBe(true);await continueOrderInvoice({orderId,fingerprint:fresh.fingerprint});expect(await protectedState()).toEqual(unchanged);expect(await auditActions()).toEqual([...auditsBefore,"invoice_sync_verified","invoice_sync_verified"]);fresh=await preview();expect(fresh.syncComplete).toBe(true);expectNoPaymentUse();expect(mocks.put).not.toHaveBeenCalled();
 });
 it("adopts a linked invoice with missing CRM items, then continues without touching the remote invoice",async()=>{await mocks.create({orderId:`external-${orderId}`,customerId:`contact-${customerId}`,lines:[{name:"Imported curtains",description:"Adopted from Zoho",quantity:1,rate:4730}]});const remote=structuredClone(invoice!);let r=await preview();await linkExistingOrderInvoice({orderId,fingerprint:r.fingerprint,invoiceId:invoice!.invoice_id,confirm:true});r=await preview();expect(r.crm).toBeNull();await selectInvoiceSource({orderId,fingerprint:r.fingerprint,choice:"zoho",confirm:true});r=await preview();expect(r.equal).toBe(true);expect(r.syncComplete).toBe(false);const before=await protectedState();await continueOrderInvoice({orderId,fingerprint:r.fingerprint});expect(invoice).toEqual(remote);expect(await protectedState()).toEqual(before);expect((await preview()).syncComplete).toBe(true);expect(mocks.put).not.toHaveBeenCalled();expectNoPaymentUse();});
 it("blocks invoice amount adoption while a deposit payment claim is in flight, then permits the same adoption after reconciliation",async()=>{
  await mocks.create({orderId:`external-${orderId}`,customerId:`contact-${customerId}`,lines:[{name:"Imported curtains",description:"Adopted from Zoho",quantity:1,rate:4800}]});
  invoice!.total=4800;invoice!.balance=4800;
  let r=await preview();await linkExistingOrderInvoice({orderId,fingerprint:r.fingerprint,invoiceId:invoice!.invoice_id,confirm:true});
  const claim=randomUUID();await sql`update public.order_invoice_ledger set payment_state='pending',claim_token=${claim}::uuid,claim_kind='payment' where order_id=${orderId}::uuid`.execute(db);
  r=await preview();
  await expect(selectInvoiceSource({orderId,fingerprint:r.fingerprint,choice:"zoho",confirm:true})).rejects.toThrow(LEDGER_DEPOSIT_AMOUNT_WRITE_ERROR);
  expect((await db.selectFrom("orders").select("price_quoted_cents").where("id","=",orderId).executeTakeFirstOrThrow()).price_quoted_cents).toBe(473000);

  await sql`update public.order_invoice_ledger set payment_state='idle',claim_token=null,claim_kind=null where order_id=${orderId}::uuid`.execute(db);
  r=await preview();
  await selectInvoiceSource({orderId,fingerprint:r.fingerprint,choice:"zoho",confirm:true});
  expect((await db.selectFrom("orders").select("price_quoted_cents").where("id","=",orderId).executeTakeFirstOrThrow()).price_quoted_cents).toBe(480000);
  expect((await loadInvoiceLedger(orderId))?.document?.totalCents).toBe(480000);
 });
 it("keeps explicit sync completion only while the latest audit evidence matches current invoice details",async()=>{await create();let r=await preview();await continueOrderInvoice({orderId,fingerprint:r.fingerprint});r=await preview();expect(r.syncComplete).toBe(true);invoice!.line_items![0].description="Changed after completion";r=await preview();expect(r.equal).toBe(false);expect(r.syncComplete).toBe(false);invoice!.line_items![0].description="Living room\nSheer curtains";r=await preview();expect(r.syncComplete).toBe(true);await saveOrderInvoiceItems({orderId,fingerprint:r.fingerprint,totalCents:473000,lines});r=await preview();expect(r.equal).toBe(true);expect(r.syncComplete).toBe(false);await continueOrderInvoice({orderId,fingerprint:r.fingerprint});expect((await preview()).syncComplete).toBe(true);await sql`update public.orders set extra_install_sgd_cents=100 where id=${orderId}::uuid`.execute(db);r=await preview();expect(r.sourceCurrent).toBe(false);expect(r.syncComplete).toBe(false);expectNoPaymentUse();});
 it("keeps real differences actionable and uses the full mutation fingerprint before any remote PUT",async()=>{await create();invoice!.line_items![0].description="Approved alternate fabric";let r=await preview();expect(r.equal).toBe(false);await selectInvoiceSource({orderId,fingerprint:r.fingerprint,choice:"zoho",confirm:true});expect((await preview()).equal).toBe(true);invoice!.line_items![0].description="Changed in Zoho";addPayment();invoice!.status="paid";invoice!.payment_made=4730;invoice!.balance=0;r=await preview();await expect(selectInvoiceSource({orderId,fingerprint:r.fingerprint,choice:"crm",confirm:true})).rejects.toThrow("Refresh");await expect(selectInvoiceSource({orderId,fingerprint:r.mutationFingerprint,choice:"crm",confirm:true})).rejects.toThrow("Only a verified unpaid");expect(mocks.put).not.toHaveBeenCalled();expectNoPaymentUse();});
 it("fails closed on stale fingerprints, invoice mismatches, local order changes and unresolved invoice operations",async()=>{
  await create();await preview();await expect(continueOrderInvoice({orderId,fingerprint:"stale"})).rejects.toThrow("Refresh");invoice!.line_items![0].description="Mismatch";let fresh=await preview();await expect(continueOrderInvoice({orderId,fingerprint:fresh.fingerprint})).rejects.toThrow("comparison");expect(await protectedState()).toEqual(await protectedState());
  invoice!.line_items![0].description="Living room\nSheer curtains";await sql`update public.orders set extra_install_sgd_cents=100 where id=${orderId}::uuid`.execute(db);fresh=await preview();expect(fresh.sourceCurrent).toBe(false);await expect(continueOrderInvoice({orderId,fingerprint:fresh.fingerprint})).rejects.toThrow("comparison");
  await sql`update public.orders set extra_install_sgd_cents=0 where id=${orderId}::uuid`.execute(db);await sql`update public.order_invoice_ledger set invoice_state='uncertain',claim_token=${randomUUID()}::uuid,claim_kind='create' where order_id=${orderId}::uuid`.execute(db);fresh=await preview();await expect(continueOrderInvoice({orderId,fingerprint:fresh.fingerprint})).rejects.toThrow("invoice operation");expectNoPaymentUse();
 });
 it("role guards prevent consultant invoice sync even before remote or payment reads",async()=>{await create();mocks.session.mockResolvedValue({user:{id:actor},profile:{role:"consultant"}});const r=await preview();expect(r.operator).toBe(false);await expect(continueOrderInvoice({orderId,fingerprint:r.fingerprint})).rejects.toThrow("Forbidden");expect((await db.selectFrom("order_status_events").select("status").where("order_id","=",orderId).orderBy("created_at").orderBy("id").execute()).map(e=>e.status)).toEqual(["order_recorded"]);expectNoPaymentUse();});
 it("separate deposit service still verifies an existing deposit without weakening its payment checks",async()=>{await create();addPayment();mocks.payments.mockImplementation(async()=>payment?[{payment_id:payment.payment_id}]:[]);mocks.payment.mockImplementation(async(id:string)=>{if(!payment||payment.payment_id!==id)throw new Error("Missing payment");return structuredClone(payment);});mocks.paymentConfig.mockReturnValue({accountId:"bank",paymentMode:"PayNow"});const r=await preview();await confirmOrderInvoiceDeposit({orderId,fingerprint:r.mutationFingerprint,paymentId:payment!.payment_id});expect((await loadInvoiceLedger(orderId))?.payment_id).toBe(payment!.payment_id);expect((await db.selectFrom("order_status_events").select("status").where("order_id","=",orderId).orderBy("created_at").orderBy("id").execute()).map(e=>e.status)).toEqual(["order_recorded","deposit_received"]);});
 it("separate deposit service refuses a disappeared verified payment instead of creating another",async()=>{await create();addPayment();const verified=payment!.payment_id;payment=null;mocks.payments.mockResolvedValue([]);mocks.payment.mockImplementation(forbiddenPaymentUse);mocks.createPayment.mockImplementation(forbiddenPaymentUse);mocks.paymentConfig.mockReturnValue({accountId:"bank",paymentMode:"PayNow"});const r=await preview();await expect(confirmOrderInvoiceDeposit({orderId,fingerprint:r.mutationFingerprint,paymentId:verified})).rejects.toThrow("previously verified");expect(mocks.createPayment).not.toHaveBeenCalled();});
 it("read-only invoice preview writes nothing while the separate deposit service reuses a verified deposit once",async()=>{await create();addPayment();allowPaymentChecks();const before=await loadInvoiceLedger(orderId);let r=await preview();expect(await loadInvoiceLedger(orderId)).toEqual(before);await confirmOrderInvoiceDeposit({orderId,fingerprint:r.mutationFingerprint,paymentId:payment!.payment_id});r=await preview();await confirmOrderInvoiceDeposit({orderId,fingerprint:r.mutationFingerprint,paymentId:payment!.payment_id});expect((await db.selectFrom("order_status_events").select("status").where("order_id","=",orderId).orderBy("created_at").orderBy("id").execute()).map(e=>e.status)).toEqual(["order_recorded","deposit_received"]);expect(mocks.createPayment).not.toHaveBeenCalled();});
 it("separate deposit service requires receipt consent and proves payment absence before creating once",async()=>{await create();allowPaymentChecks();let r=await preview();await expect(confirmOrderInvoiceDeposit({orderId,fingerprint:r.mutationFingerprint})).rejects.toThrow("receipt");await confirmOrderInvoiceDeposit({orderId,fingerprint:r.mutationFingerprint,confirmReceipt:true});r=await preview();expect(payment!.invoices![0].invoice_id).toBe(invoice!.invoice_id);expect(mocks.createPayment).toHaveBeenCalledTimes(1);});
 it("paid remote activity with an empty payment search cannot fall through to another deposit POST",async()=>{await create();addPayment();payment=null;allowPaymentChecks();const r=await preview();await expect(confirmOrderInvoiceDeposit({orderId,fingerprint:r.mutationFingerprint,confirmReceipt:true})).rejects.toThrow("Invoice items or payment activity changed");expect(mocks.createPayment).not.toHaveBeenCalled();});
 it("detects substantive same-total differences, ignores description whitespace and preserves formatting",async()=>{await create();invoice!.line_items![0].description="Living room   Sheer curtains";expect((await preview()).equal).toBe(true);invoice!.line_items![0].description="Bedroom curtains";const r=await preview();expect(r.equal).toBe(false);await selectInvoiceSource({orderId,fingerprint:r.fingerprint,choice:"zoho",confirm:true});expect((await preview()).equal).toBe(true);expect((await loadInvoiceLedger(orderId))?.document?.lines[0].description).toBe("Bedroom curtains");expect(mocks.put).not.toHaveBeenCalled();expectNoPaymentUse();});
 it("current order product or measurement context changes require explicit item review",async()=>{await create();await sql`update public.orders set extra_install_sgd_cents=100 where id=${orderId}::uuid`.execute(db);const r=await preview();expect(r.sourceCurrent).toBe(false);expect(r.equal).toBe(false);await confirmCurrentInvoiceItems({orderId,fingerprint:r.fingerprint,confirm:true});expect((await preview()).equal).toBe(true);expectNoPaymentUse();});
 it("total amendment cannot PUT a stale stored commercial total",async()=>{await create();await sql`update public.orders set price_quoted_cents=500000 where id=${orderId}::uuid`.execute(db);const r=await preview();await expect(selectInvoiceSource({orderId,fingerprint:r.mutationFingerprint,choice:"crm",confirm:true})).rejects.toThrow("current order");expect(mocks.put).not.toHaveBeenCalled();expectNoPaymentUse();});
 it("lost creation response recovers its UUID invoice through GET only before invoice sync",async()=>{await save();const createRemote=mocks.create.getMockImplementation()!;mocks.create.mockImplementation(async(...args:unknown[])=>{await createRemote(...args);throw new Error("response lost");});let r=await preview();await expect(createInvoiceFromOrder({orderId,fingerprint:r.fingerprint})).rejects.toThrow("unconfirmed");r=await preview();expect(r.canReconcile).toBe(true);expect(await reconcileOrderInvoiceUi({orderId,fingerprint:r.fingerprint})).toEqual({ok:true,data:undefined});r=await preview();await continueOrderInvoice({orderId,fingerprint:r.fingerprint});expect(mocks.create).toHaveBeenCalledTimes(1);expect((await db.selectFrom("order_status_events").select("status").where("order_id","=",orderId).orderBy("created_at").orderBy("id").execute()).map(e=>e.status)).toEqual(["order_recorded"]);expectNoPaymentUse();});
 it("a created invoice whose read-back cannot be normalized is left uncertain for reconciliation",async()=>{
  await save();const createRemote=mocks.create.getMockImplementation()!;
  mocks.create.mockImplementation(async(input:{orderId:string;customerId:string;lines:NonNullable<ZohoInvoice["line_items"]>})=>{const created=await createRemote(input);invoice!.line_items![0].item_total=1;return created;});
  const r=await preview();await expect(createInvoiceFromOrder({orderId,fingerprint:r.fingerprint})).rejects.toThrow("needs reconciliation");
  const ledger=await loadInvoiceLedger(orderId);
  expect(ledger?.invoice_state).toBe("uncertain");expect(ledger?.claim_token).toBeTruthy();expect(ledger?.claim_kind).toBe("create");expect(ledger?.invoice_id).toBeNull();
  expect((await protectedState()).events.map(e=>e.status)).toEqual(["order_recorded"]);
  expect(mocks.create).toHaveBeenCalledTimes(1);expectNoPaymentUse();
 });
 it("a successful create response with empty remote tax IDs completes linked instead of uncertain",async()=>{
  await save();const createRemote=mocks.create.getMockImplementation()!;
  mocks.create.mockImplementation(async(input:{orderId:string;customerId:string;lines:NonNullable<ZohoInvoice["line_items"]>})=>{const created:ZohoInvoice=await createRemote(input);created.line_items=created.line_items!.map(line=>({...line,tax_id:""}));invoice=created;return structuredClone(created);});
  const r=await preview();await createInvoiceFromOrder({orderId,fingerprint:r.fingerprint});
  const ledger=await loadInvoiceLedger(orderId);
  expect(ledger?.invoice_id).toBe(invoice!.invoice_id);expect(ledger?.invoice_state).toBe("linked");expect(ledger?.claim_token).toBeNull();expect(ledger?.claim_kind).toBeNull();expect(ledger?.payment_state).toBe("idle");
  const fresh=await preview();expect(fresh.equal).toBe(true);expect(fresh.uncertain).toBe(false);expect(fresh.canReconcile).toBe(false);
  expect(mocks.create).toHaveBeenCalledTimes(1);expect(mocks.put).not.toHaveBeenCalled();expectNoPaymentUse();
 });
 it("an uncertain create reconciles the empty-tax remote invoice exactly once and still blocks real differences",async()=>{
  await create();for(const line of invoice!.line_items!)line.tax_id="";
  const claim=randomUUID();
  await sql`update public.order_invoice_ledger set invoice_id=null,invoice_number=null,invoice_state='uncertain',claim_kind='create',claim_token=${claim}::uuid where order_id=${orderId}::uuid`.execute(db);
  let r=await preview();expect(r.canReconcile).toBe(true);expect(r.uncertain).toBe(true);
  invoice!.line_items![0].description="Actually different remote fabric";
  r=await preview();expect(r.canReconcile).toBe(true);
  const blocked=await reconcileOrderInvoiceUi({orderId,fingerprint:r.fingerprint});
  expect(blocked.ok).toBe(false);if(!blocked.ok)expect(blocked.error).toContain("does not match");
  expect((await loadInvoiceLedger(orderId))?.claim_token).toBe(claim);expect(mocks.put).not.toHaveBeenCalled();
  invoice!.line_items![0].description="Living room\nSheer curtains";
  const before=await protectedState();
  r=await preview();expect(r.canReconcile).toBe(true);
  expect(await reconcileOrderInvoiceUi({orderId,fingerprint:r.fingerprint})).toEqual({ok:true,data:undefined});
  const ledger=await loadInvoiceLedger(orderId);
  expect(ledger?.invoice_id).toBe(invoice!.invoice_id);expect(ledger?.invoice_state).toBe("linked");expect(ledger?.claim_token).toBeNull();expect(ledger?.claim_kind).toBeNull();expect(ledger?.payment_state).toBe("idle");
  const after=await protectedState();expect(after.order).toEqual(before.order);expect(after.events).toEqual(before.events);expect(after.lead).toEqual(before.lead);expect(after.leadEvents).toEqual(before.leadEvents);
  expect((await auditActions()).filter(action=>action==="invoice_reconciled")).toHaveLength(1);
  expect(mocks.create).toHaveBeenCalledTimes(1);expect(mocks.put).not.toHaveBeenCalled();expect(mocks.createPayment).not.toHaveBeenCalled();expectNoPaymentUse();
  const fresh=await preview();expect(fresh.equal).toBe(true);expect(fresh.uncertain).toBe(false);expect(fresh.canReconcile).toBe(false);
 });
 it("concurrent creation calls claim durably before a single POST",async()=>{await save();const r=await preview();const results=await Promise.allSettled([createInvoiceFromOrder({orderId,fingerprint:r.fingerprint}),createInvoiceFromOrder({orderId,fingerprint:r.fingerprint})]);expect(results.filter(result=>result.status==="fulfilled")).toHaveLength(1);expect(mocks.create).toHaveBeenCalledTimes(1);expectNoPaymentUse();});
 it("existing unowned customer invoice requires explicit linking and never adopts implicitly",async()=>{await mocks.create({orderId:"external-order",customerId:`contact-${customerId}`,lines:[{name:"Different",quantity:1,rate:4730}]});const r=await preview();expect(r.invoiceId).toBeNull();expect(r.crm).toBeNull();await linkExistingOrderInvoice({orderId,fingerprint:r.fingerprint,invoiceId:invoice!.invoice_id,confirm:true});expect((await preview()).crm).toBeNull();expectNoPaymentUse();});
 it("linked paid invoice without CRM items adopts the fetched document then completes invoice sync",async()=>{await mocks.create({orderId:`external-${orderId}`,customerId:`contact-${customerId}`,lines:[{name:"Adopted curtains",description:"Imported from Zoho",quantity:1,rate:4730}]});addPayment();const paidInvoice=structuredClone(invoice!),paidPayment=structuredClone(payment!);let r=await preview();await linkExistingOrderInvoice({orderId,fingerprint:r.fingerprint,invoiceId:invoice!.invoice_id,confirm:true});r=await preview();expect(r.crm).toBeNull();expect(r.invoiceId).toBe(invoice!.invoice_id);expect(r.equal).toBe(false);await expect(selectInvoiceSource({orderId,fingerprint:"stale",choice:"zoho",confirm:true})).rejects.toThrow("Refresh");mocks.create.mockClear();mocks.put.mockClear();await selectInvoiceSource({orderId,fingerprint:r.fingerprint,choice:"zoho",confirm:true});expect(invoice).toEqual(paidInvoice);expect(payment).toEqual(paidPayment);expect(mocks.create).not.toHaveBeenCalled();expect(mocks.put).not.toHaveBeenCalled();r=await preview();expect(r.equal).toBe(true);const before=await protectedState();await continueOrderInvoice({orderId,fingerprint:r.fingerprint});expect(invoice).toEqual(paidInvoice);expect(payment).toEqual(paidPayment);expect(await protectedState()).toEqual(before);expect(mocks.createPayment).not.toHaveBeenCalled();expect(await db.selectFrom("order_quotations").select("id").where("order_id","=",orderId).execute()).toEqual([]);expect(mocks.estimate).not.toHaveBeenCalled();expectNoPaymentUse();});
 it("adopting a linked invoice of a different total amends the order total explicitly",async()=>{await mocks.create({orderId:`external-${orderId}`,customerId:`contact-${customerId}`,lines:[{name:"Premium suite",quantity:1,rate:5000}]});invoice!.total=5000;invoice!.balance=5000;let r=await preview();await linkExistingOrderInvoice({orderId,fingerprint:r.fingerprint,invoiceId:invoice!.invoice_id,confirm:true});r=await preview();expect(r.crm).toBeNull();await selectInvoiceSource({orderId,fingerprint:r.fingerprint,choice:"zoho",confirm:true});r=await preview();expect(r.totalCents).toBe(500000);expect(r.equal).toBe(true);expect(mocks.put).not.toHaveBeenCalled();expectNoPaymentUse();});
 it("a linked invoice below the recorded deposit cannot be adopted and stays document-free",async()=>{await mocks.create({orderId:`external-${orderId}`,customerId:`contact-${customerId}`,lines:[{name:"Partial",quantity:1,rate:1000}]});invoice!.total=1000;invoice!.balance=1000;let r=await preview();await linkExistingOrderInvoice({orderId,fingerprint:r.fingerprint,invoiceId:invoice!.invoice_id,confirm:true});r=await preview();expect(r.crm).toBeNull();await expect(selectInvoiceSource({orderId,fingerprint:r.fingerprint,choice:"zoho",confirm:true})).rejects.toThrow("below the recorded deposit");expect((await loadInvoiceLedger(orderId))?.document).toBeNull();expect(mocks.put).not.toHaveBeenCalled();expect(mocks.createPayment).not.toHaveBeenCalled();expectNoPaymentUse();});
 it("unknown creation claim without an ID cannot create after an empty lookup",async()=>{await save();await sql`update public.order_invoice_ledger set invoice_state='uncertain',claim_kind='create',claim_token=${randomUUID()}::uuid where order_id=${orderId}::uuid`.execute(db);const r=await preview();expect(r.canCreate).toBe(false);await expect(createInvoiceFromOrder({orderId,fingerprint:r.fingerprint})).rejects.toThrow("earlier operation");expect(mocks.create).not.toHaveBeenCalled();expectNoPaymentUse();});
 it("substantive invoice drift during the separate deposit lookup prevents a payment POST",async()=>{await create();allowPaymentChecks();const r=await preview();let calls=0;mocks.payments.mockImplementation(async()=>{if(++calls===2)invoice!.line_items![0].description="Changed during lookup";return [];});await expect(confirmOrderInvoiceDeposit({orderId,fingerprint:r.mutationFingerprint,confirmReceipt:true})).rejects.toThrow("Invoice items or payment activity changed");expect(mocks.createPayment).not.toHaveBeenCalled();});
 it("lost payment response in the separate service reuses the remote payment without another POST",async()=>{await create();allowPaymentChecks();const remoteCreate=mocks.createPayment.getMockImplementation()!;mocks.createPayment.mockImplementation(async()=>{await remoteCreate();throw new Error("Lost response");});let r=await preview();await expect(confirmOrderInvoiceDeposit({orderId,fingerprint:r.mutationFingerprint,confirmReceipt:true})).rejects.toThrow("unconfirmed");expect((await loadInvoiceLedger(orderId))?.payment_state).toBe("uncertain");r=await preview();await confirmOrderInvoiceDeposit({orderId,fingerprint:r.mutationFingerprint,paymentId:payment!.payment_id});expect(mocks.createPayment).toHaveBeenCalledTimes(1);expect((await loadInvoiceLedger(orderId))?.payment_state).toBe("linked");});
 it("a repeat customer can explicitly reject unrelated invoice candidates",async()=>{await save();await mocks.create({orderId:"another-order",customerId:`contact-${customerId}`,lines:[{name:"Other order",quantity:1,rate:4730}]});const candidate=structuredClone(invoice!);mocks.list.mockResolvedValue([candidate]);mocks.create.mockClear();const r=await preview();expect(r.candidates).toHaveLength(1);await expect(createInvoiceFromOrder({orderId,fingerprint:r.fingerprint})).rejects.toThrow("existing customer invoice");await createInvoiceFromOrder({orderId,fingerprint:r.fingerprint,confirmNoCandidateMatch:true});expect(mocks.create).toHaveBeenCalledTimes(1);expect(invoice!.reference_number).toBe(`CRM-ORDER-${orderId}`);expectNoPaymentUse();});
 it("existing conflicting historical quote has zero influence on invoice sync",async()=>{const q=randomUUID();await sql`insert into public.order_quotations(id,order_id,revision,crm_quote_key,status,issue_date,lines,quoted_total_cents,created_by,updated_by) values(${q}::uuid,${orderId}::uuid,1,${q},'conflict','2026-11-01','[{"name":"Outdated historical amount","rateCents":123}]'::jsonb,123,${actor}::uuid,${actor}::uuid)`.execute(db);await create();const r=await preview();await continueOrderInvoice({orderId,fingerprint:r.fingerprint});expect(mocks.estimate).not.toHaveBeenCalled();expect((await db.selectFrom("order_quotations").select("quoted_total_cents").where("id","=",q).executeTakeFirstOrThrow()).quoted_total_cents).toBe(123);expectNoPaymentUse();});
 it("creation preflight GET failure releases only its unsent claim and permits retry",async()=>{await save();const r=await preview();let calls=0;mocks.list.mockImplementation(async()=>{if(++calls===2)throw new Error("Preflight read failed");return [];});await expect(createInvoiceFromOrder({orderId,fingerprint:r.fingerprint})).rejects.toThrow("No invoice was sent");expect((await loadInvoiceLedger(orderId))?.invoice_state).toBe("idle");expect((await loadInvoiceLedger(orderId))?.claim_token).toBeNull();expect(mocks.create).not.toHaveBeenCalled();const next=await preview();await createInvoiceFromOrder({orderId,fingerprint:next.fingerprint});expect(mocks.create).toHaveBeenCalledTimes(1);expectNoPaymentUse();});
 it("candidate appearing before POST releases the unsent claim without creating",async()=>{await save();const r=await preview();let calls=0;mocks.list.mockImplementation(async()=>++calls===1?[]:[{invoice_id:"appeared",customer_id:`contact-${customerId}`,currency_code:"SGD",status:"sent"}]);await expect(createInvoiceFromOrder({orderId,fingerprint:r.fingerprint})).rejects.toThrow("appeared");expect((await loadInvoiceLedger(orderId))?.invoice_state).toBe("idle");expect(mocks.create).not.toHaveBeenCalled();expectNoPaymentUse();});
 it("payment preflight lookup failure in the separate service does not become an uncertain POST",async()=>{await create();allowPaymentChecks();const r=await preview();let calls=0;mocks.payments.mockImplementation(async()=>{if(++calls===2)throw new Error("Read failed");return [];});await expect(confirmOrderInvoiceDeposit({orderId,fingerprint:r.mutationFingerprint,confirmReceipt:true})).rejects.toThrow("No payment was sent");expect((await loadInvoiceLedger(orderId))?.payment_state).toBe("idle");expect(mocks.createPayment).not.toHaveBeenCalled();});
 it("customer identity swap during remote lookup cannot link the selected old contact",async()=>{await sql`delete from public.customer_zoho_links where customer_id=${customerId}::uuid`.execute(db);const other=randomUUID(),otherLead=randomUUID();await sql`insert into public.customers(id,name,mobile,created_by) values(${other}::uuid,'Other test customer','90000001',${actor}::uuid)`.execute(db);await sql`insert into public.leads(id,customer_id,lead_ref,contact_channel,owner_id,lead_status,funnel_stage,first_initiated_at) values(${otherLead}::uuid,${other}::uuid,${`INVOICE-${otherLead}`},'Other',${actor}::uuid,'Active','Qualify Lead',now())`.execute(db);try{const r=await preview();let transitioned=false;mocks.contact.mockImplementation(async()=>{const changed=await sql`update public.orders set customer_id=${other}::uuid,lead_id=${otherLead}::uuid where id=${orderId}::uuid returning customer_id,lead_id`.execute(db);transitioned=changed.rows.length===1;return {contact_id:"selected-contact",contact_name:"Selected customer",status:"active",contact_type:"customer"};});const result=await confirmInvoiceCustomerUi({orderId,fingerprint:r.fingerprint,contactId:"selected-contact"});const stored=await db.selectFrom("orders").select(["customer_id","lead_id"]).where("id","=",orderId).executeTakeFirstOrThrow();expect(transitioned).toBe(true);expect(stored).toEqual({customer_id:other,lead_id:otherLead});expect(result.ok).toBe(false);if(!result.ok){expect(result.error).toBe("The CRM order changed. Refresh its invoice details.");expect(result.error).not.toMatch(/foreign key|violates/i);}expect(await db.selectFrom("customer_zoho_links").select("customer_id").where("customer_id","=",other).execute()).toEqual([]);}finally{await sql`update public.orders set customer_id=${customerId}::uuid,lead_id=${leadId}::uuid where id=${orderId}::uuid`.execute(db);await sql`delete from public.appointment_events where lead_id=${otherLead}::uuid`.execute(db);await sql`delete from public.appointments where lead_id=${otherLead}::uuid`.execute(db);await sql`delete from public.lead_stage_events where lead_id=${otherLead}::uuid`.execute(db);await sql`delete from public.lead_interactions where lead_id=${otherLead}::uuid`.execute(db);await sql`delete from public.lead_import_baselines where lead_id=${otherLead}::uuid`.execute(db);await sql`delete from public.lead_legacy_import where lead_id=${otherLead}::uuid`.execute(db);await sql`delete from public.leads where id=${otherLead}::uuid`.execute(db);await sql`delete from public.customer_zoho_links where customer_id=${other}::uuid`.execute(db);await sql`delete from public.customers where id=${other}::uuid`.execute(db);}expectNoPaymentUse();});
 it("later stages reject direct customer linking before remote lookup",async()=>{await sql`delete from public.customer_zoho_links where customer_id=${customerId}::uuid`.execute(db);for(const status of ["quotation_sent","deposit_received","po_ready"])await sql`insert into public.order_status_events(order_id,status,created_by) values(${orderId}::uuid,${status}::public.fulfilment_status,${actor}::uuid)`.execute(db);const r=await preview();const result=await confirmInvoiceCustomerUi({orderId,fingerprint:r.fingerprint,contactId:"selected-contact"});expect(result.ok).toBe(false);expect(mocks.contact).not.toHaveBeenCalled();expectNoPaymentUse();});
 it("Zoho-assigned item IDs do not create false differences and saved edits retain IDs",async()=>{await create();invoice!.line_items![0].item_id="catalogue-curtain";expect((await preview()).equal).toBe(true);let r=await preview();await selectInvoiceSource({orderId,fingerprint:r.fingerprint,choice:"zoho",confirm:true});r=await preview();await saveOrderInvoiceItems({orderId,fingerprint:r.fingerprint,totalCents:473000,lines:lines.map((line,index)=>({...line,itemId:index===0?"catalogue-curtain":null,description:index===0?"Updated CRM description":line.description}))});expect((await loadInvoiceLedger(orderId))?.document?.lines[0].itemId).toBe("catalogue-curtain");expect((await preview()).equal).toBe(false);expectNoPaymentUse();});
 it("simple editing cannot silently remove adopted tax metadata",async()=>{await create();invoice!.line_items![0].rate=4300;invoice!.line_items![0].tax_id="gst";invoice!.line_items![0].tax_percentage=10;invoice!.tax_total=430;invoice!.taxes=[{tax_id:"gst",tax_name:"GST",tax_percentage:10,tax_amount:430}];let r=await preview();await selectInvoiceSource({orderId,fingerprint:r.fingerprint,choice:"zoho",confirm:true});r=await preview();expect(r.itemEditorIssue).toBeTruthy();await expect(saveOrderInvoiceItems({orderId,fingerprint:r.fingerprint,totalCents:473000,lines})).rejects.toThrow("tax");expect((await loadInvoiceLedger(orderId))?.document?.taxCents).toBe(43000);expectNoPaymentUse();});
 const recreateOrderMoneyView=async(executor:Kysely<unknown>)=>{await sql.raw(`
  create or replace view public.order_money
  with (security_invoker = true) as
  select
    base.order_id,
    base.quoted_cents,
    base.invoiced_cents,
    base.invoice_number,
    base.zoho_invoice_ready,
    coalesce(base.invoiced_cents, base.quoted_cents) as basis_cents,
    base.paid_cents,
    coalesce(base.invoiced_cents, base.quoted_cents) - base.paid_cents as outstanding_cents,
    (base.invoiced_cents is not null and base.invoiced_cents <> base.quoted_cents) as invoice_mismatch,
    base.in_flight
  from (
    select
      o.id as order_id,
      o.price_quoted_cents as quoted_cents,
      case
        when l.invoice_id is not null and l.invoice_state = 'linked'
          then (l.document->>'totalCents')::integer
        else null
      end as invoiced_cents,
      case
        when l.invoice_id is not null and l.invoice_state = 'linked'
          then l.invoice_number
        else null
      end as invoice_number,
      (
        l.invoice_id is not null
        and l.invoice_state = 'linked'
        and l.claim_token is null
        and not coalesce(l.legacy_unresolved, false)
      ) as zoho_invoice_ready,
      coalesce(p.paid_cents, 0) as paid_cents,
      coalesce(p.in_flight, false) as in_flight
    from public.orders o
    left join public.order_invoice_ledger l on l.order_id = o.id
    left join lateral (
      select
        coalesce(sum(op.amount_cents) filter (where op.voided_at is null and op.state = 'linked'), 0)::integer as paid_cents,
        coalesce(bool_or(op.state in ('pending', 'uncertain') and op.voided_at is null), false) as in_flight
      from public.order_payments op
      where op.order_id = o.id
    ) p on true
  ) base
 `).execute(executor);};
 it.each([{qInvoice:null,cInvoice:"invoice-A",state:"synced",expected:"invoice-A",unresolved:false,document:true},{qInvoice:"invoice-B",cInvoice:"invoice-A",state:"synced",expected:"invoice-B",unresolved:true,document:false},{qInvoice:null,cInvoice:"invoice-A",state:"uncertain",expected:"invoice-A",unresolved:false,document:false}])("migration preserves financial identity and uncertainty %j",async scenario=>{
  const {up}=await import("../../../data/migrations/20261127090000_order_invoice_ledger");const sentinel=new Error("ROLLBACK_MIGRATION_FIXTURE");
  try {await db.transaction().execute(async trx=>{
   await sql`drop view if exists public.order_money;drop function public.confirm_order_invoice_deposit(uuid,text,text,integer,integer,text,uuid);drop table public.order_invoice_audit;drop table public.order_invoice_ledger`.execute(trx);
   const q=randomUUID();await sql`insert into public.order_quotations(id,order_id,revision,crm_quote_key,status,issue_date,lines,quoted_total_cents,zoho_contact_id,zoho_invoice_id,created_by,updated_by) values(${q}::uuid,${orderId}::uuid,1,${q},'local_draft','2026-11-01','[]',1,${`contact-${customerId}`},${scenario.qInvoice},${actor}::uuid,${actor}::uuid)`.execute(trx);
   await sql`insert into public.order_invoice_commercial(order_id,quotation_id,invoice_id,document,state,updated_by) values(${orderId}::uuid,${q}::uuid,${scenario.cInvoice},'{"totalCents":473000,"lines":[]}'::jsonb,${scenario.state},${actor}::uuid)`.execute(trx);
   await up(trx as unknown as Kysely<unknown>);await recreateOrderMoneyView(trx as unknown as Kysely<unknown>);const row=(await sql<{invoice_id:string;legacy_unresolved:boolean;document:unknown;invoice_state:string}>`select invoice_id,legacy_unresolved,document,invoice_state from public.order_invoice_ledger where order_id=${orderId}::uuid`.execute(trx)).rows[0];expect(row.invoice_id).toBe(scenario.expected);expect(row.legacy_unresolved).toBe(scenario.unresolved);expect(Boolean(row.document)).toBe(scenario.document);if(scenario.state==="uncertain")expect(row.invoice_state).toBe("uncertain");throw sentinel;
  });}catch(error){if(error!==sentinel)throw error;}
 });
 it("migration retains superseded pending payment claim tokens and null-ID invoiced uncertainty",async()=>{
  const {up}=await import("../../../data/migrations/20261127090000_order_invoice_ledger");const sentinel=new Error("ROLLBACK_MIGRATION_FIXTURE");const token=randomUUID();
  try{await db.transaction().execute(async trx=>{
   await sql`drop view if exists public.order_money;drop function public.confirm_order_invoice_deposit(uuid,text,text,integer,integer,text,uuid);drop table public.order_invoice_audit;drop table public.order_invoice_ledger`.execute(trx);
   const q=randomUUID();await sql`insert into public.order_quotations(id,order_id,revision,crm_quote_key,status,issue_date,lines,quoted_total_cents,zoho_status,payment_sync_state,payment_claim_token,payment_claimed_at,superseded_at,superseded_by,created_by,updated_by) values(${q}::uuid,${orderId}::uuid,1,${q},'superseded','2026-11-01','[]',1,'invoiced','pending',${token}::uuid,now(),now(),${actor}::uuid,${actor}::uuid,${actor}::uuid)`.execute(trx);
   await up(trx as unknown as Kysely<unknown>);await recreateOrderMoneyView(trx as unknown as Kysely<unknown>);const row=(await sql<{legacy_unresolved:boolean;legacy_operations:Array<{payment_claim_token:string}>}>`select legacy_unresolved,legacy_operations from public.order_invoice_ledger where order_id=${orderId}::uuid`.execute(trx)).rows[0];expect(row.legacy_unresolved).toBe(true);expect(row.legacy_operations[0].payment_claim_token).toBe(token);throw sentinel;
  });}catch(error){if(error!==sentinel)throw error;}
 });
 const depositEventRows=async()=>(await sql<{status:string;note:string|null}>`select status,note from public.order_status_events where order_id=${orderId}::uuid order by created_at,id`.execute(db)).rows;
 const permitCount=async()=>Number((await sql<{n:string}>`select count(*)::text as n from public.order_invoice_recovery_permits where order_id=${orderId}::uuid`.execute(db)).rows[0].n);
 const advanceDeposit=async(expectedStatus:"order_recorded"|"quotation_sent"="order_recorded")=>{const r=await preview();return advanceOrderStatus({orderId,expectedStatus,invoiceReviewedDeposit:true,invoiceFingerprint:r.fingerprint});};
 it("a matched invoice at order_recorded advances to deposit_received with one event and the lead milestone",async()=>{
  await create();const r=await preview();expect(r.equal).toBe(true);expect(r.canContinueToManufacturing).toBe(true);expect(r.depositCents).toBe(236500);
  await advanceOrderStatus({orderId,expectedStatus:"order_recorded",invoiceReviewedDeposit:true,invoiceFingerprint:r.fingerprint});
  const state=await protectedState();
  expect(state.order.current_status).toBe("deposit_received");
  expect(state.events.map(e=>e.status)).toEqual(["order_recorded","deposit_received"]);
  expect(state.lead.funnel_stage).toBe("Won");expect(state.lead.last_outcome).toBe("Customer Confirmed");
  // Phase 18 §D: order_recorded derives Send Quotation before deposit_received derives Won.
  expect(state.leadEvents.map(e=>e.to_stage)).toEqual(["Send Quotation","Won"]);
  expect(state.ledger).toEqual({payment_id:null,payment_number:null,payment_state:"idle",claim_token:null,claim_kind:null});
  const rows=await depositEventRows();expect(rows[1].note).toContain("recorded CRM deposit");expect(rows[1].note).toContain("No Zoho payment");
  expect(await permitCount()).toBe(0);
  expectNoPaymentUse();expect(mocks.put).not.toHaveBeenCalled();
 });
 it("a matched invoice at quotation_sent advances the same way without a synthetic history",async()=>{
  await create();
  await sql`insert into public.order_status_events(order_id,status,note,created_by) values(${orderId}::uuid,'quotation_sent','Customer quotation sent',${actor}::uuid)`.execute(db);
  await advanceDeposit("quotation_sent");
  const state=await protectedState();
  expect(state.order.current_status).toBe("deposit_received");
  expect(state.events.map(e=>e.status)).toEqual(["order_recorded","quotation_sent","deposit_received"]);
  expect(state.lead.funnel_stage).toBe("Won");
  expect(await permitCount()).toBe(0);
  expectNoPaymentUse();
 });
 it("an already verified matched invoice stays eligible for the same handoff",async()=>{
  await create();let r=await preview();await continueOrderInvoice({orderId,fingerprint:r.fingerprint});r=await preview();expect(r.syncComplete).toBe(true);expect(r.canContinueToManufacturing).toBe(true);
  await advanceOrderStatus({orderId,expectedStatus:"order_recorded",invoiceReviewedDeposit:true,invoiceFingerprint:r.fingerprint});
  expect((await protectedState()).events.map(e=>e.status)).toEqual(["order_recorded","deposit_received"]);
  expectNoPaymentUse();
 });
 it("invoice sync verification alone never advances the stage",async()=>{
  await create();const r=await preview();await continueOrderInvoice({orderId,fingerprint:r.fingerprint});
  const state=await protectedState();
  expect(state.order.current_status).toBe("order_recorded");
  expect(state.events.map(e=>e.status)).toEqual(["order_recorded"]);
 });
 it("a pending or uncertain payment claim blocks the handoff and stays untouched",async()=>{
  await create();const claim=randomUUID();
  await sql`update public.order_invoice_ledger set payment_id='local-claim',payment_number='LOCAL-1',payment_state='uncertain',claim_token=${claim}::uuid,claim_kind='payment' where order_id=${orderId}::uuid`.execute(db);
  const r=await preview();expect(r.canContinueToManufacturing).toBe(false);
  await expect(advanceOrderStatus({orderId,expectedStatus:"order_recorded",invoiceReviewedDeposit:true,invoiceFingerprint:r.fingerprint})).rejects.toThrow("reconcile the payment first");
  const state=await protectedState();
  expect(state.order.current_status).toBe("order_recorded");
  expect(state.ledger).toEqual({payment_id:"local-claim",payment_number:"LOCAL-1",payment_state:"uncertain",claim_token:claim,claim_kind:"payment"});
  expect(state.events.map(e=>e.status)).toEqual(["order_recorded"]);
  expectNoPaymentUse();
 });
 it("re-checks a payment claim that appears after the invoice review is prepared",async()=>{
  await create();const r=await preview();const claim=randomUUID();const real=mocks.invoice.getMockImplementation()!;let injected=false;
  mocks.invoice.mockImplementation(async(id:string)=>{
   const document=await real(id);
   if(!injected){injected=true;await sql`update public.order_invoice_ledger set payment_state='pending',claim_token=${claim}::uuid,claim_kind='payment' where order_id=${orderId}::uuid`.execute(db);}
   return document;
  });
  await expect(advanceOrderStatus({orderId,expectedStatus:"order_recorded",invoiceReviewedDeposit:true,invoiceFingerprint:r.fingerprint})).rejects.toThrow("reconcile the payment first");
  expect(injected).toBe(true);
  const state=await protectedState();
  expect(state.order.current_status).toBe("order_recorded");
  expect(state.ledger).toEqual({payment_id:null,payment_number:null,payment_state:"pending",claim_token:claim,claim_kind:"payment"});
  expect(state.events.map(e=>e.status)).toEqual(["order_recorded"]);
  expectNoPaymentUse();
 });
 it("rejects a confirm whose displayed fingerprint is stale after the deposit changed",async()=>{
  await create();const r=await preview();
  await sql`update public.orders set deposit_cents=100000 where id=${orderId}::uuid`.execute(db);
  await expect(advanceOrderStatus({orderId,expectedStatus:"order_recorded",invoiceReviewedDeposit:true,invoiceFingerprint:r.fingerprint})).rejects.toThrow("Refresh");
  expect((await protectedState()).events.map(e=>e.status)).toEqual(["order_recorded"]);
 });
 it("re-checks the local snapshot under the row lock for in-flight changes",async()=>{
  await create();const r=await preview();
  const real=mocks.invoice.getMockImplementation()!;let changed=false;
  mocks.invoice.mockImplementation(async(id:string)=>{const doc=await real(id);await sql`update public.orders set deposit_cents=100000 where id=${orderId}::uuid`.execute(db);changed=true;return doc;});
  await expect(advanceOrderStatus({orderId,expectedStatus:"order_recorded",invoiceReviewedDeposit:true,invoiceFingerprint:r.fingerprint})).rejects.toThrow("changed");
  expect(changed).toBe(true);
  expect((await protectedState()).events.map(e=>e.status)).toEqual(["order_recorded"]);
 });
 it("fails closed when items, customer, source or the deposit differ from the verified review",async()=>{
  await create();
  invoice!.line_items![0].description="Changed after match";await expect(advanceDeposit()).rejects.toThrow("comparison");
  invoice!.line_items![0].description="Living room\nSheer curtains";
  await sql`update public.customer_zoho_links set zoho_contact_id='other-contact' where customer_id=${customerId}::uuid`.execute(db);await expect(advanceDeposit()).rejects.toThrow();
  await sql`update public.customer_zoho_links set zoho_contact_id=${`contact-${customerId}`} where customer_id=${customerId}::uuid`.execute(db);
  await sql`update public.orders set extra_install_sgd_cents=100 where id=${orderId}::uuid`.execute(db);await expect(advanceDeposit()).rejects.toThrow("comparison");
  await sql`update public.orders set extra_install_sgd_cents=0,deposit_cents=0 where id=${orderId}::uuid`.execute(db);
  expect((await preview()).canContinueToManufacturing).toBe(false);await expect(advanceDeposit()).rejects.toThrow("deposit");
  await sql`update public.orders set deposit_cents=473001 where id=${orderId}::uuid`.execute(db);await expect(advanceDeposit()).rejects.toThrow("deposit");
  expect((await protectedState()).events.map(e=>e.status)).toEqual(["order_recorded"]);
  expectNoPaymentUse();
 });
 it("rejects drafts and non-operations roles before any write",async()=>{
  await create();
  mocks.session.mockResolvedValue({user:{id:actor},profile:{role:"consultant"}});
  const denied=await preview();expect(denied.operator).toBe(false);expect(denied.canContinueToManufacturing).toBe(false);
  await expect(advanceOrderStatus({orderId,expectedStatus:"order_recorded",invoiceReviewedDeposit:true,invoiceFingerprint:denied.fingerprint})).rejects.toThrow("Forbidden");
  mocks.session.mockResolvedValue({user:{id:actor},profile:{role:"admin"}});
  await sql`update public.orders set is_draft=true where id=${orderId}::uuid`.execute(db);await expect(advanceDeposit()).rejects.toThrow();
  expect((await protectedState()).events.map(e=>e.status)).toEqual(["order_recorded"]);
  expectNoPaymentUse();
 });
 it("repeat, stale-stage and concurrent confirms produce exactly one deposit event",async()=>{
  await create();const r=await preview();
  const results=await Promise.allSettled([advanceOrderStatus({orderId,expectedStatus:"order_recorded",invoiceReviewedDeposit:true,invoiceFingerprint:r.fingerprint}),advanceOrderStatus({orderId,expectedStatus:"order_recorded",invoiceReviewedDeposit:true,invoiceFingerprint:r.fingerprint})]);
  expect(results.filter(result=>result.status==="fulfilled")).toHaveLength(1);
  await expect(advanceDeposit()).rejects.toThrow();
  const fresh=await preview();expect(fresh.canContinueToManufacturing).toBe(false);
  await expect(advanceOrderStatus({orderId,expectedStatus:"deposit_received",invoiceReviewedDeposit:true,invoiceFingerprint:fresh.fingerprint})).rejects.toThrow("before the deposit stage");
  const state=await protectedState();
  expect(state.order.current_status).toBe("deposit_received");
  expect(state.events.map(e=>e.status)).toEqual(["order_recorded","deposit_received"]);
  expect(await permitCount()).toBe(0);
 });
 it("the existing manufacture confirm still advances the handoff order to po_ready",async()=>{
  await create();await advanceDeposit();
  const roomId=randomUUID(),windowId=randomUUID();
  await sql`insert into public.rooms(id,order_id,label,position,type) values(${roomId}::uuid,${orderId}::uuid,'Living Room',0,'Living Room'::public.room_type)`.execute(db);
  await sql`insert into public.windows(id,room_id,position,width_cm,height_cm,draw) values(${windowId}::uuid,${roomId}::uuid,0,200,250,'Double'::public.draw_direction)`.execute(db);
  const previous=(await sql<{width_delta_cm:number|null;height_delta_cm:number|null}>`select width_delta_cm,height_delta_cm from public.manufacture_allowances where product_line='curtain'`.execute(db)).rows[0];
  await sql`update public.manufacture_allowances set width_delta_cm=10,height_delta_cm=10 where product_line='curtain'`.execute(db);
  try{
   await confirmManufactureMeasurements({orderId,lines:[{lineId:windowId,kind:"window"}]});
   const state=await protectedState();
   expect(state.order.current_status).toBe("po_ready");
   expect(state.events.map(e=>e.status)).toEqual(["order_recorded","deposit_received","po_ready"]);
  }finally{
   if(previous)await sql`update public.manufacture_allowances set width_delta_cm=${previous.width_delta_cm},height_delta_cm=${previous.height_delta_cm} where product_line='curtain'`.execute(db);
  }
 });
 async function savedQuote() {
  const id=randomUUID();
  await sql`insert into public.order_quotations(id,order_id,revision,crm_quote_key,status,issue_date,lines,quoted_total_cents,zoho_contact_id,zoho_estimate_number,sent_at,sent_by,sent_channel,zoho_estimate_id,pdf_storage_path,pdf_sha256,created_by,updated_by)
   values(${id}::uuid,${orderId}::uuid,1,${id},'sent','2026-11-01',${JSON.stringify(lines.map(line=>({...line,zohoItemId:null})))}::jsonb,473000,${`contact-${customerId}`},'QT-4730',now(),${actor}::uuid,'Email',${`estimate-${id}`},'synthetic/quotation.pdf',${'a'.repeat(64)},${actor}::uuid,${actor}::uuid)`.execute(db);
  return id;
 }
 const receipt=async()=>{const r=await preview();return createInvoiceAndRecordDepositUi({orderId,fingerprint:r.receipt.fingerprint,confirmReceipt:true});};
 it("creates invoice and records deposit from the agreed quotation without manual item save",async()=>{
  await savedQuote();allowPaymentChecks();const r=await preview();
  expect(r.crm).toBeNull();expect(r.receipt.canConfirm).toBe(true);expect(r.receipt.document?.lines.map(l=>l.name)).toEqual(lines.map(l=>l.name));expect(await loadInvoiceLedger(orderId)).toBeNull();
  expect(await receipt()).toEqual({ok:true,data:undefined});
  const state=await protectedState();expect(state.order.current_status).toBe("deposit_received");expect(state.ledger.payment_state).toBe("linked");expect(mocks.create).toHaveBeenCalledTimes(1);expect(mocks.createPayment).toHaveBeenCalledTimes(1);
  expect(await receipt()).toEqual({ok:true,data:undefined});expect(mocks.create).toHaveBeenCalledTimes(1);expect(mocks.createPayment).toHaveBeenCalledTimes(1);expect((await protectedState()).events.filter(e=>e.status==="deposit_received")).toHaveLength(1);
 });
 it("reuses linked invoice and matching payment through the combined action",async()=>{
  await create();allowPaymentChecks();addPayment();mocks.create.mockClear();
  expect((await receipt()).ok).toBe(true);expect(mocks.create).not.toHaveBeenCalled();expect(mocks.createPayment).not.toHaveBeenCalled();
 });
 it("keeps the saved invoice on payment failure and retries only the payment",async()=>{
  await savedQuote();allowPaymentChecks();mocks.payments.mockRejectedValueOnce(new Error("Temporary read failure"));
  const failed=await receipt();expect(failed.ok).toBe(false);if(!failed.ok)expect(failed.error).toContain("Invoice INV-4730 is saved");
  expect((await protectedState()).order.current_status).toBe("order_recorded");expect((await loadInvoiceLedger(orderId))?.invoice_id).toBeTruthy();
  expect((await receipt()).ok).toBe(true);expect(mocks.create).toHaveBeenCalledTimes(1);expect(mocks.createPayment).toHaveBeenCalledTimes(1);
 });
 it("rejects missing receipt consent and changed same-total quotation before creating",async()=>{
  const id=await savedQuote();allowPaymentChecks();const r=await preview();
  expect((await createInvoiceAndRecordDepositUi({orderId,fingerprint:r.receipt.fingerprint,confirmReceipt:false})).ok).toBe(false);
  await sql`update public.order_quotations set lines=jsonb_set(lines,'{0,description}','"Different agreed fabric"'::jsonb) where id=${id}::uuid`.execute(db);
  expect((await createInvoiceAndRecordDepositUi({orderId,fingerprint:r.receipt.fingerprint,confirmReceipt:true})).ok).toBe(false);expect(mocks.create).not.toHaveBeenCalled();expect(mocks.createPayment).not.toHaveBeenCalled();
 });
 it("detects quotation changes during invoice creation before payment",async()=>{
  const id=await savedQuote();allowPaymentChecks();const original=mocks.create.getMockImplementation()!;
  mocks.create.mockImplementation(async(...args:unknown[])=>{const result=await original(...args);await sql`update public.order_quotations set lines=jsonb_set(lines,'{0,description}','"Changed during create"'::jsonb) where id=${id}::uuid`.execute(db);return result;});
  expect((await receipt()).ok).toBe(false);expect(mocks.create).toHaveBeenCalledTimes(1);expect(mocks.createPayment).not.toHaveBeenCalled();expect((await protectedState()).order.current_status).toBe("order_recorded");
 });
 it("blocks invalid deposit or missing payment scope before invoice creation",async()=>{
  await savedQuote();allowPaymentChecks();await sql`update public.orders set deposit_cents=0 where id=${orderId}::uuid`.execute(db);
  const invalid=await preview();expect(invalid.receipt.canConfirm).toBe(false);expect(invalid.receipt.hasAgreedItems).toBe(true);expect(invalid.receipt.source).toBe("quotation");expect(invalid.receipt.document?.totalCents).toBe(473000);expect((await receipt()).ok).toBe(false);
  await sql`update public.orders set deposit_cents=236500 where id=${orderId}::uuid`.execute(db);mocks.paymentsReady.mockRejectedValueOnce(new Error("Scope missing"));expect((await receipt()).ok).toBe(false);expect(mocks.create).not.toHaveBeenCalled();
 });
 it("does not choose draft, conflicting or superseded quotation items",async()=>{
  const id=await savedQuote();for(const status of ["local_draft","conflict","superseded"]){await sql`update public.order_quotations set status=${status}::quotation_status,superseded_at=case when ${status}='superseded' then now() else null end,superseded_by=case when ${status}='superseded' then ${actor}::uuid else null end where id=${id}::uuid`.execute(db);const r=await preview();expect(r.receipt.canConfirm).toBe(false);expect(r.receipt.hasAgreedItems).toBe(false);}
 });
 it("concurrent combined submissions create each financial record at most once",async()=>{
  await savedQuote();allowPaymentChecks();const r=await preview();const input={orderId,fingerprint:r.receipt.fingerprint,confirmReceipt:true};
  const results=await Promise.all([createInvoiceAndRecordDepositUi(input),createInvoiceAndRecordDepositUi(input)]);expect(results.some(r=>r.ok)).toBe(true);expect(mocks.create).toHaveBeenCalledTimes(1);expect(mocks.createPayment).toHaveBeenCalledTimes(1);
 });
 it("combined action rejects consultants before any invoice or payment writes",async()=>{
  await savedQuote();allowPaymentChecks();const r=await preview();mocks.session.mockResolvedValue({user:{id:actor},profile:{role:"consultant"}});
  const readonly=await preview();expect(readonly.receipt.hasAgreedItems).toBe(true);expect(readonly.receipt.canConfirm).toBe(false);
  expect((await createInvoiceAndRecordDepositUi({orderId,fingerprint:r.receipt.fingerprint,confirmReceipt:true})).ok).toBe(false);expect(mocks.create).not.toHaveBeenCalled();expect(mocks.createPayment).not.toHaveBeenCalled();expect(await loadInvoiceLedger(orderId)).toBeNull();
 });
 it("combined action requires explicit rejection of unrelated customer invoice candidates",async()=>{
  await savedQuote();allowPaymentChecks();await mocks.create({orderId:"unrelated-order",customerId:`contact-${customerId}`,lines:[{name:"Other order",quantity:1,rate:4730}]});mocks.create.mockClear();
  expect((await receipt()).ok).toBe(false);expect(mocks.create).not.toHaveBeenCalled();expect(mocks.createPayment).not.toHaveBeenCalled();expect(await loadInvoiceLedger(orderId)).toBeNull();
 });
 it("combined action recovers a lost payment response without another payment POST",async()=>{
  await savedQuote();allowPaymentChecks();const original=mocks.createPayment.getMockImplementation()!;mocks.createPayment.mockImplementationOnce(async()=>{await original();throw new Error("Response lost");});
  expect((await receipt()).ok).toBe(false);expect((await loadInvoiceLedger(orderId))?.payment_state).toBe("uncertain");expect((await protectedState()).order.current_status).toBe("order_recorded");
  expect((await receipt()).ok).toBe(true);expect(mocks.create).toHaveBeenCalledTimes(1);expect(mocks.createPayment).toHaveBeenCalledTimes(1);expect((await protectedState()).order.current_status).toBe("deposit_received");
 });
 it("combined action stops payment after an equal-total quotation change during payment lookup",async()=>{
  const id=await savedQuote();allowPaymentChecks();mocks.payments.mockImplementationOnce(async()=>{await sql`update public.order_quotations set lines=jsonb_set(lines,'{0,description}','"Changed during payment lookup"'::jsonb) where id=${id}::uuid`.execute(db);return [];});
  expect((await receipt()).ok).toBe(false);expect(mocks.create).toHaveBeenCalledTimes(1);expect(mocks.createPayment).not.toHaveBeenCalled();expect((await protectedState()).order.current_status).toBe("order_recorded");
 });
 it("does not extend candidate rejection consent to an invoice appearing after item review",async()=>{
  await savedQuote();allowPaymentChecks();let reads=0;
  mocks.list.mockImplementation(async()=>++reads<3?[]:[{invoice_id:"new-customer-invoice",customer_id:`contact-${customerId}`,currency_code:"SGD",status:"sent",total:4730}]);
  const reviewed=await preview();const result=await createInvoiceAndRecordDepositUi({orderId,fingerprint:reviewed.receipt.fingerprint,confirmReceipt:true,confirmNoCandidateMatch:true});
  expect(result.ok).toBe(false);if(!result.ok)expect(result.error).toContain("invoice list changed");expect(mocks.create).not.toHaveBeenCalled();expect(mocks.createPayment).not.toHaveBeenCalled();
 });
 it.skipIf(process.env.INVOICE_FLOW_UI!=="1")("serves actual invoice-only workspace on a same-order local route",async()=>{
  await create();let scenario="matched with payment lookup failure";
  const fs=await import("node:fs/promises"),path=await import("node:path"),{createServer}=await import("node:http"),{build}=await import("esbuild");const directory="/tmp/drapeworks-invoice-only/browser";await fs.mkdir(directory,{recursive:true});
  const actions={advanceOrderStatusUi,createInvoiceAndRecordDepositUi,previewOrderInvoiceUi:async()=>preview(),saveOrderInvoiceItemsUi:saveOrderInvoiceItems,createInvoiceFromOrderUi:createInvoiceFromOrder,selectInvoiceSourceUi:selectInvoiceSource,linkExistingOrderInvoiceUi:linkExistingOrderInvoice,continueOrderInvoiceUi:continueOrderInvoice,confirmCurrentInvoiceItemsUi:confirmCurrentInvoiceItems,reconcileOrderInvoiceUi,searchInvoiceCustomersUi,confirmInvoiceCustomerUi};
  await fs.writeFile(path.join(directory,"actions.ts"),Object.keys(actions).map(name=>`export const ${name}=async(input:unknown)=>fetch('/action',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({method:'${name}',input})}).then(r=>r.json());`).join("\n"));
  await fs.writeFile(path.join(directory,"link.tsx"),"import React from 'react';export default function Link(props:React.AnchorHTMLAttributes<HTMLAnchorElement>){return <a {...props}/>;}");
  await fs.writeFile(path.join(directory,"unused-photos.ts"),["requestCompletionPhotoUpload","confirmCompletionPhotoUpload","cleanupOrphanCompletionPhoto","deleteCompletionPhoto"].map(name=>`export const ${name}=async()=>{throw new Error('Completion photo upload is outside this invoice test fixture');};`).join("\n"));
  await fs.writeFile(path.join(directory,"navigation.ts"),"export const useRouter=()=>({refresh:()=>window.dispatchEvent(new Event('fixture-refresh')),push:(href:string)=>{history.pushState({},'',href);window.dispatchEvent(new Event('app-navigation'));}});");
  await fs.writeFile(path.join(directory,"entry.tsx"),`import React,{useEffect,useState}from'react';import{createRoot}from'react-dom/client';import{OrderInvoiceWorkspace}from'@/components/orders/order-invoice-workspace';import{Toaster}from'sonner';function App(){const[id,setId]=useState('');const[scenario,setScenario]=useState('');const[order,setOrder]=useState<{display_id:string;current_status:string}|null>(null);const[path,setPath]=useState(location.pathname);const open=async(name=scenario)=>{const r=await fetch('/api/fixture').then(r=>r.json());setId(r.orderId);setScenario(r.scenario);setOrder(r.order);const target='/orders/'+r.orderId;if(location.pathname!==target){history.pushState({},'',target);setPath(target);}};useEffect(()=>{void open();const nav=()=>setPath(location.pathname);addEventListener('app-navigation',nav);addEventListener('popstate',nav);return()=>{removeEventListener('app-navigation',nav);removeEventListener('popstate',nav);};},[]);if(path==='/orders')return <main className="mx-auto max-w-5xl p-4"><h1 className="text-xl font-semibold">Orders · LOCAL TEST</h1><p className="mt-2 text-sm">No synthetic order list exists. Unexpected navigation stayed local.</p>{id&&<button className="mt-4 rounded border px-4 py-2" onClick={()=>{const target='/orders/'+id;history.pushState({},'',target);setPath(target);}}>Reopen synthetic order</button>}</main>;if(!path.startsWith('/orders/'))return <main className="mx-auto max-w-5xl p-4"><p className="text-sm">Loading synthetic order detail…</p></main>;return <main className="mx-auto max-w-5xl p-4"><aside className="mb-4 rounded border p-3 text-sm"><h1 className="text-xl font-semibold">Synthetic order {order?.display_id||id}</h1><p className="mt-1">Order status: {order?.current_status??'order_recorded'} · LOCAL TEST order-detail route</p><p className="mt-1">Actual invoice actions and Postgres · mocked Zoho/auth · no live writes</p><label className="mt-2 block">Test scenario <select className="border p-2" value={scenario} onChange={async e=>{setScenario(e.target.value);setId('');setOrder(null);await fetch('/scenario?name='+encodeURIComponent(e.target.value));await open(e.target.value);}}>{['agreed quote','existing invoice and payment','payment failure then retry','new invoice candidates after failure','zero deposit','matched with payment lookup failure','linked missing items adoption','no-tax recovery','difference','no invoice create','transport failure'].map(v=><option key={v}>{v}</option>)}</select></label></aside>{id&&<OrderInvoiceWorkspace key={id} orderId={id}/>}<Toaster/></main>}createRoot(document.getElementById('root')!).render(<App/>);`);
  await build({entryPoints:[path.join(directory,"entry.tsx")],outfile:path.join(directory,"app.js"),bundle:true,jsx:"automatic",platform:"browser",nodePaths:[path.join(process.cwd(),"node_modules")],alias:{"@":path.join(process.cwd(),"src"),"@/lib/actions/order-invoice":path.join(directory,"actions.ts"),"@/lib/actions/status":path.join(directory,"actions.ts"),"@/lib/actions/completion-photos":path.join(directory,"unused-photos.ts"),"next/navigation":path.join(directory,"navigation.ts"),"next/link":path.join(directory,"link.tsx")},define:{"process.env.NODE_ENV":'"development"'}});
  // Compile the current application stylesheet alongside the current component.
  // Reusing an unrelated .next build can omit newly introduced responsive classes.
  const {default:postcss}=await import("postcss"),{default:tailwind}=await import("@tailwindcss/postcss");
  const stylesheet=path.join(process.cwd(),"src/app/globals.css");
  const css=await postcss([tailwind({base:process.cwd()})]).process(await fs.readFile(stylesheet,"utf8"),{from:stylesheet,to:path.join(directory,"app.css")});
  await fs.writeFile(path.join(directory,"app.css"),css.css);
  let done!:()=>void;const finished=new Promise<void>(resolve=>{done=resolve;});const server=createServer(async(req,res)=>{try{res.setHeader("cache-control","no-store");if(req.url==="/finish"){res.end("done");done();return;}if(req.url==="/api/fixture"){res.setHeader("content-type","application/json");res.end(JSON.stringify({orderId,scenario,order:await db.selectFrom("orders").select(["display_id","current_status"]).where("id","=",orderId).executeTakeFirstOrThrow(),ledger:await loadInvoiceLedger(orderId),audit:await auditActions(),financial:{invoice,payment,invoicePosts:mocks.create.mock.calls.length,paymentPosts:mocks.createPayment.mock.calls.length}}));return;}
   if(req.url?.startsWith("/scenario?")){const name=new URL(req.url,"http://localhost").searchParams.get("name");scenario=name??"matched with payment lookup failure";await cleanup();await seed();if(["agreed quote","payment failure then retry","new invoice candidates after failure","zero deposit"].includes(name??"")){await savedQuote();allowPaymentChecks();if(name==="new invoice candidates after failure"){const first={invoice_id:"unrelated-first",invoice_number:"INV-OTHER-1",customer_id:`contact-${customerId}`,currency_code:"SGD",status:"sent",total:4730};mocks.list.mockResolvedValue([first]);mocks.paymentsReady.mockImplementationOnce(async()=>{mocks.list.mockResolvedValue([first,{...first,invoice_id:"unrelated-new",invoice_number:"INV-OTHER-2"}]);throw new Error("Synthetic payment readiness failure with a newly discovered invoice");});}if(name==="zero deposit")await sql`update public.orders set deposit_cents=0 where id=${orderId}::uuid`.execute(db);if(name==="payment failure then retry")mocks.payments.mockRejectedValueOnce(new Error("Synthetic payment lookup unavailable"));}else if(name==="existing invoice and payment"){await create();allowPaymentChecks();addPayment();}else if(name==="no invoice create")await save();else if(name==="linked missing items adoption"){await mocks.create({orderId:`external-${orderId}`,customerId:`contact-${customerId}`,lines:[{name:"Imported curtains",description:"Adopted from Zoho",quantity:1,rate:4730}]});const linked=await preview();await linkExistingOrderInvoice({orderId,fingerprint:linked.fingerprint,invoiceId:invoice!.invoice_id,confirm:true});}else if(name==="no-tax recovery"){await create();for(const line of invoice!.line_items!)line.tax_id="";await sql`update public.order_invoice_ledger set invoice_id=null,invoice_number=null,invoice_state='uncertain',claim_kind='create',claim_token=${randomUUID()}::uuid where order_id=${orderId}::uuid`.execute(db);allowPaymentChecks();}else{await create();if(name==="difference")invoice!.line_items![0].description="Approved alternate fabric";}res.end("ok");return;}
   if(req.url==="/action"){let body="";for await(const chunk of req){body+=chunk;if(body.length>100000)throw new Error("Too large");}const p=JSON.parse(body) as {method:keyof typeof actions;input:Record<string,unknown>};if(scenario==="transport failure"&&p.method==="previewOrderInvoiceUi"){res.statusCode=502;res.end("Synthetic non-JSON gateway failure");return;}try{const method=actions[p.method];if(!method)throw new Error("Unknown action");const data=await method(p.method==="previewOrderInvoiceUi"?undefined:{...p.input,orderId});res.end(JSON.stringify(["advanceOrderStatusUi","createInvoiceAndRecordDepositUi","reconcileOrderInvoiceUi","searchInvoiceCustomersUi","confirmInvoiceCustomerUi"].includes(p.method)?data:{ok:true,data:data??null}));}catch(error){res.end(JSON.stringify({ok:false,error:error instanceof Error?error.message:"Action failed"}));}return;}
   if(req.url==="/app.js"){res.setHeader("content-type","text/javascript");res.end(await fs.readFile(path.join(directory,"app.js")));return;}if(req.url==="/app.css"){res.setHeader("content-type","text/css");res.end(await fs.readFile(path.join(directory,"app.css"),"utf8"));return;}res.setHeader("content-type","text/html");res.end('<html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"><style>body{font-family:Arial,Helvetica,sans-serif}</style></head><body><div id="root"></div><script src="/app.js"></script></body></html>');}catch(error){res.statusCode=500;res.end(String(error));}});
  await new Promise<void>(resolve=>server.listen(4318,"127.0.0.1",resolve));console.log(`INVOICE ONLY ACTUAL DB PREVIEW http://127.0.0.1:4318/orders/${orderId}`);try{await finished;}finally{await new Promise<void>(resolve=>server.close(()=>resolve()));}
 },3600000);
 it("stamps the Singapore-local date on the created invoice",async()=>{
  vi.useFakeTimers();
  try {
   // 16:30Z is already 00:30 the NEXT day in Singapore — a UTC stamp would be off by one.
   vi.setSystemTime(new Date("2026-03-08T16:30:00Z"));
   await save();const r=await preview();await createInvoiceFromOrder({orderId,fingerprint:r.fingerprint});
   expect(mocks.create).toHaveBeenCalledWith(expect.objectContaining({date:"2026-03-09"}));
  } finally { vi.useRealTimers(); }
 });
 it("stamps the Singapore-local date on the created deposit payment",async()=>{
  await create();allowPaymentChecks();
  vi.useFakeTimers();
  try {
   vi.setSystemTime(new Date("2026-03-08T16:30:00Z"));
   const r=await preview();await confirmOrderInvoiceDeposit({orderId,fingerprint:r.mutationFingerprint,confirmReceipt:true});
   expect(mocks.createPayment).toHaveBeenCalledWith(expect.objectContaining({date:"2026-03-09"}));
  } finally { vi.useRealTimers(); }
 });
});
