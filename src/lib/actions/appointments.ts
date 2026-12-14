"use server";
import "server-only";
import { revalidatePath } from "next/cache";
import { requireRole } from "@/lib/auth/require-role";
import { syncAppointment, unsyncAppointment } from "@/lib/calendar/sync";
import { db } from "@/lib/db/kysely";
import { liveLeadSql } from "@/lib/leads/live-lead";
import { executeConfirmedCustomerLink } from "@/lib/customers/confirm-link";
import { describeCollision } from "@/lib/customers/collision";
import { findOrCreateCustomer, lockLiveCustomer, mobileEditCollision, setCustomerContact, type IdentityCollision } from "@/lib/customers/identity";
import { abortWith, runAtomicAction } from "@/lib/customers/atomic";
import type { Transaction } from "kysely";
import type { DB } from "@/lib/db/schema";
import { appointmentCreateSchema, appointmentRescheduleSchema, appointmentStatusSchema } from "@/lib/validation/appointment";
import { queueZohoSalutationSync, syncZohoSalutation } from "@/lib/zoho/salutation-sync";
import { isClosedLeadStage } from "@/lib/leads/priority";
import { hasLiveCurrentCycleJob, liveLeadWriteError } from "@/lib/leads/job-band";
const sgInstant=(date:string,time:string)=>new Date(`${date}T${time}:00+08:00`);
const refresh=(leadId:string)=>{revalidatePath("/queue");revalidatePath("/leads");revalidatePath(`/leads/${leadId}`)};

export type BookingResult =
  | { ok: true; appointmentId: string }
  | { ok: false; error: string; collision?: { customerId: string; name: string; leadId: string | null; leadRef: string | null; canLink: boolean } };

export async function bookAppointment(input:unknown):Promise<BookingResult>{
  const session=await requireRole(["consultant","admin"]);const p=appointmentCreateSchema.parse(input);
  const actorRole=session.profile.role==="admin"?"admin":"consultant";
  let zohoCustomerId:string|null=null;
  const postCommitAppointmentIds:string[]=[];
  // Every refusal below aborts the transaction (abortWith), so a confirmed
  // Link merge or a find-or-create never commits without the booking.
  const outcome:BookingResult=await runAtomicAction(()=>db.transaction().execute(async (trx):Promise<BookingResult>=>{
    const occurredAt=new Date();const scheduledAt=sgInstant(p.date,p.time);
    const before=await trx.selectFrom("leads")
      .select(["funnel_stage","last_outcome","next_action_date","is_archived","customer_id","name","mobile","telegram_chat_id","updated_at"])
      .where("id","=",p.lead_id).forUpdate().executeTakeFirst();
    if(!before||before.is_archived)return abortWith({ok:false as const,error:"This lead is no longer available"});
    if(isClosedLeadStage(before.funnel_stage))return abortWith({ok:false as const,error:`This lead is closed (${before.funnel_stage}). Reopen it before booking an appointment.`});
    const existing=await trx.selectFrom("appointments").select("id")
      .where("lead_id","=",p.lead_id).where("status","=","scheduled").executeTakeFirst();
    if(existing)return abortWith({ok:false as const,error:"This lead already has a scheduled appointment"});
    const consultant=await trx.selectFrom("profiles").select("id")
      .where("id","=",p.consultant_id).where("is_active","=",true)
      .where("role","in",["consultant","admin"]).executeTakeFirst();
    if(!consultant)return abortWith({ok:false as const,error:"Select an active consultant"});
    if(p.customer.mode==="new"&&!p.customer.mobile&&!before.mobile&&!before.telegram_chat_id){
      return abortWith({ok:false as const,error:"Enter a mobile number for this customer before booking"});
    }

    // The lead's customer C (null only before repair step 2). The picker never
    // repoints C silently: a different customer is a collision that needs a
    // confirmed Link (merge), refused or deferred to an admin otherwise.
    let customerId=before.customer_id;
    const collisionResult=async(target:IdentityCollision)=>abortWith(await describeCollision(trx,customerId,target,actorRole));
    const linkTo=async(target:IdentityCollision)=>{
      if(!p.link_customer_id)return collisionResult(target);
      if(p.link_customer_id!==target.customerId)return abortWith({ok:false as const,error:"This customer match changed. Reload and try again."});
      // Optimistic token BEFORE any merge write.
      if(!p.expected_updated_at||before.updated_at.getTime()!==p.expected_updated_at.getTime()){
        return abortWith({ok:false as const,error:"This lead changed since you opened it. Reload and try again."});
      }
      const linked=await executeConfirmedCustomerLink(trx,{currentCustomerId:customerId,targetCustomerId:target.customerId,actorId:session.user.id,actorRole});
      if(!linked.ok)return abortWith({ok:false as const,error:linked.error});
      postCommitAppointmentIds.push(...linked.appointmentIds);
      return linked.survivorId;
    };

    if(p.customer.mode==="existing"){
      if(customerId&&customerId!==p.customer.customer_id){
        const picked=await trx.selectFrom("customers").select(["id","name","merged_into_id"])
          .where("id","=",p.customer.customer_id).executeTakeFirst();
        if(!picked||picked.merged_into_id)return abortWith({ok:false as const,error:"This customer is no longer available. Search again."});
        customerId=await linkTo(await describeCustomer(trx,picked.id,picked.name));
      }else{
        customerId=(await lockLiveCustomer(trx,p.customer.customer_id)).id;
      }
    }else if(customerId){
      const nextMobile=p.customer.mobile;
      const collision=await mobileEditCollision(trx,customerId,nextMobile,before.mobile);
      if(collision)customerId=await linkTo(collision);
      else if(p.link_customer_id)return abortWith({ok:false as const,error:"This customer match changed. Reload and try again."});
      const contact=await setCustomerContact(trx,customerId,{
        name:p.customer.name,
        ...(nextMobile!==undefined?{mobile:nextMobile}:{}),
        ...(p.customer.email?{email:p.customer.email}:{}),
      },{base:{name:before.name,mobile:before.mobile}});
      if(contact.collision)return collisionResult(contact.collision);
      if(contact.nameOrSalutationChanged){
        const customer=await trx.selectFrom("customers").select("salutation").where("id","=",customerId).executeTakeFirst();
        await queueZohoSalutationSync(trx,customerId,customer?.salutation??null);
        zohoCustomerId=customerId;
      }
    }else{
      // Lead without a customer: an automatic match links it, never renames.
      const resolved=await findOrCreateCustomer(trx,{
        name:p.customer.name,
        mobile:p.customer.mobile??before.mobile,
        telegramChatId:before.telegram_chat_id,
        email:p.customer.email||null,
        createdBy:session.user.id,
      });
      customerId=resolved.customerId;
    }
    if(!customerId)return abortWith({ok:false as const,error:"Could not resolve this booking's customer"});

    const appointment=await trx.insertInto("appointments").values({lead_id:p.lead_id,customer_id:customerId,scheduled_at:scheduledAt,duration_mins:p.duration_mins,development:p.development??null,address:p.address??null,notes:p.notes??null,status:"scheduled",lead_stage_before:before.funnel_stage,lead_outcome_before:before.last_outcome,lead_action_date_before:before.next_action_date,google_sync_state:"pending",created_by:session.user.id}).returning("id").executeTakeFirstOrThrow();
    await trx.insertInto("appointment_events").values({appointment_id:appointment.id,lead_id:p.lead_id,event_type:"booked",occurred_at:occurredAt,scheduled_at:scheduledAt,created_by:session.user.id}).execute();
    // customer_id is written only when the lead had none (or a confirmed Link
    // moved it); never an unconditional overwrite.
    // Phase 18 §D: while the current enquiry has a live job the lead's stage
    // follows the job, so a follow-up appointment writes no stage.
    const followsJob=await hasLiveCurrentCycleJob(trx,p.lead_id);
    await trx.updateTable("leads").set({
      ...(before.customer_id===null?{customer_id:customerId}:{}),
      ...(followsJob?{}:{funnel_stage:"Attend Appointment",last_outcome:"Appointment Booked"}),
      next_action_date:p.date,
      assigned_consultant_id:p.consultant_id,updated_at:new Date(),
    }).where("id","=",p.lead_id).execute();
    if(!followsJob&&before.funnel_stage!=="Attend Appointment")await trx.insertInto("lead_stage_events").values({lead_id:p.lead_id,from_stage:before.funnel_stage,to_stage:"Attend Appointment",changed_at:occurredAt,changed_by:session.user.id,source:"system"}).execute();
    postCommitAppointmentIds.push(appointment.id);
    return {ok:true,appointmentId:appointment.id};
  })).catch((error:unknown)=>{
    const message=liveLeadWriteError(error,"Attend Appointment");
    if(message)return {ok:false as const,error:message};
    throw error;
  });
  if(outcome.ok){
    for(const id of [...new Set(postCommitAppointmentIds)])await syncAppointment(id);
    if(zohoCustomerId)await syncZohoSalutation(zohoCustomerId);
    refresh(p.lead_id);
  }
  return outcome;
}

async function describeCustomer(trx:Transaction<DB>,customerId:string,name:string):Promise<IdentityCollision>{
  const lead=await trx.selectFrom("leads").select(["id","lead_ref"])
    .where("customer_id","=",customerId).where(liveLeadSql())
    .orderBy("created_at","desc").limit(1).executeTakeFirst();
  return {customerId,name,leadId:lead?.id??null,leadRef:lead?.lead_ref??null};
}

export async function rescheduleAppointment(input:unknown):Promise<void>{
  const session=await requireRole(["consultant","admin"]);const p=appointmentRescheduleSchema.parse(input);
  const leadId=await db.transaction().execute(async trx=>{
    const occurredAt=new Date();const scheduledAt=sgInstant(p.date,p.time);
    const before=await trx.selectFrom("appointments").select(["lead_id","scheduled_at"]).where("id","=",p.id).where("status","=","scheduled").forUpdate().executeTakeFirst();
    if(!before)throw new Error("This appointment is no longer scheduled. Reload and try again.");
    const lead=await trx.selectFrom("leads").select("is_archived").where("id","=",before.lead_id).forUpdate().executeTakeFirst();
    if(!lead||lead.is_archived)throw new Error("This lead is no longer available");
    const updated=await trx.updateTable("appointments").set({scheduled_at:scheduledAt,duration_mins:p.duration_mins,updated_at:occurredAt}).where("id","=",p.id).where("status","=","scheduled").returning("lead_id").executeTakeFirst();
    if(!updated)throw new Error("This appointment is no longer scheduled. Reload and try again.");
    await trx.insertInto("appointment_events").values({appointment_id:p.id,lead_id:updated.lead_id,event_type:"rescheduled",occurred_at:occurredAt,scheduled_at:scheduledAt,previous_scheduled_at:before.scheduled_at,created_by:session.user.id}).execute();
    await trx.updateTable("leads").set({next_action_date:p.date,updated_at:occurredAt}).where("id","=",updated.lead_id).execute();
    await trx.insertInto("lead_interactions").values({lead_id:updated.lead_id,occurred_at:occurredAt,direction:null,interaction_type:"Appointment",note:"Appointment rescheduled",created_by:session.user.id}).execute();return updated.lead_id;
  });
  await syncAppointment(p.id);refresh(leadId);
}

export async function setAppointmentStatus(input:unknown):Promise<void>{
  const session=await requireRole(["consultant","admin"]);const p=appointmentStatusSchema.parse(input);
  const leadId=await db.transaction().execute(async trx=>{
    const occurredAt=new Date();
    const appointmentRef=await trx.selectFrom("appointments").select("lead_id").where("id","=",p.id).where("status","=","scheduled").executeTakeFirst();
    if(!appointmentRef)throw new Error("This appointment is no longer scheduled — reload to see its current status.");
    const draftOrder=await trx.selectFrom("orders").select("id")
      .where("lead_id","=",appointmentRef.lead_id).where("is_draft","=",true)
      .forUpdate().executeTakeFirst();
    if(draftOrder)throw new Error("Continue or delete the consultation draft before changing this appointment status");
    const before=await trx.selectFrom("appointments").select("lead_id").where("id","=",p.id).where("status","=","scheduled").forUpdate().executeTakeFirst();
    if(!before)throw new Error("This appointment is no longer scheduled — reload to see its current status.");
    // A draft can be inserted after the first read but before we acquire the
    // appointment lock. Recheck while holding that lock: creating an order for
    // this appointment must now wait, so this closes the race without reversing
    // the global order -> appointment lock order when a draft already exists.
    const concurrentDraft=await trx.selectFrom("orders").select("id")
      .where("lead_id","=",before.lead_id).where("is_draft","=",true)
      .executeTakeFirst();
    if(concurrentDraft)throw new Error("Continue or delete the consultation draft before changing this appointment status");
    const lead=await trx.selectFrom("leads").select("is_archived").where("id","=",before.lead_id).forUpdate().executeTakeFirst();
    if(!lead||lead.is_archived)throw new Error("This lead is no longer available");
    const updated=await trx.updateTable("appointments").set({status:p.status,updated_at:occurredAt}).where("id","=",p.id).where("status","=","scheduled").returning(["lead_id","scheduled_at","lead_stage_before","lead_outcome_before","lead_action_date_before"]).executeTakeFirst();
    if(!updated)throw new Error("This appointment is no longer scheduled — reload to see its current status.");
    await trx.insertInto("appointment_events").values({appointment_id:p.id,lead_id:updated.lead_id,event_type:p.status,occurred_at:occurredAt,scheduled_at:updated.scheduled_at,created_by:session.user.id}).execute();
    // Phase 18 §D: a live current-cycle job owns the stage — cancelling or a
    // no-show restores nothing on the lead.
    if((p.status==="cancelled"||p.status==="no_show")&&!(await hasLiveCurrentCycleJob(trx,updated.lead_id))){
      const target=updated.lead_stage_before??"Book Appointment";
      await trx.updateTable("leads").set({funnel_stage:target,last_outcome:updated.lead_outcome_before,next_action_date:updated.lead_action_date_before as Date|null,updated_at:occurredAt}).where("id","=",updated.lead_id).execute();
      await trx.insertInto("lead_stage_events").values({lead_id:updated.lead_id,from_stage:"Attend Appointment",to_stage:target,changed_at:occurredAt,changed_by:session.user.id,source:"system"}).execute();
    }
    return updated.lead_id;
  });
  if(p.status==="cancelled"||p.status==="no_show")await unsyncAppointment(p.id);refresh(leadId);
}

export async function retryAppointmentSync(appointmentId:string):Promise<void>{await requireRole(["consultant","admin"]);const result=await syncAppointment(appointmentId);if(!result.ok)throw new Error(result.error);const row=await db.selectFrom("appointments").select("lead_id").where("id","=",appointmentId).executeTakeFirstOrThrow();revalidatePath(`/leads/${row.lead_id}`)}
