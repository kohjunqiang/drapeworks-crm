"use server";
import "server-only";
import { revalidatePath } from "next/cache";
import { requireRole } from "@/lib/auth/require-role";
import { syncAppointment, unsyncAppointment } from "@/lib/calendar/sync";
import { db } from "@/lib/db/kysely";
import { liveLeadSql } from "@/lib/leads/live-lead";
import { executeConfirmedCustomerLink } from "@/lib/customers/confirm-link";
import { describeCollision } from "@/lib/customers/collision";
import { lockLiveCustomer, mobileEditCollision, setCustomerContact, type IdentityCollision } from "@/lib/customers/identity";
import { abortWith, runAtomicAction } from "@/lib/customers/atomic";
import { sql, type Transaction } from "kysely";
import type { DB } from "@/lib/db/schema";
import { appointmentSnapshotRestore } from "@/lib/leads/appointment-restore";
import { appointmentCreateSchema, appointmentRescheduleSchema, appointmentStatusSchema } from "@/lib/validation/appointment";
import { queueZohoSalutationSync, syncZohoSalutation } from "@/lib/zoho/salutation-sync";
import { isClosedLeadStage } from "@/lib/leads/priority";
import { EARLIER_SCHEDULED_BOOKING_REFUSAL } from "@/lib/leads/booking";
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
  // Link merge or a contact edit never commits without the booking.
  const outcome:BookingResult=await runAtomicAction(()=>db.transaction().execute(async (trx):Promise<BookingResult>=>{
    const occurredAt=new Date();const scheduledAt=sgInstant(p.date,p.time);
    const before=await trx.selectFrom("leads")
      .select([
        "funnel_stage","last_outcome","is_archived","customer_id","updated_at","cycle",
        sql<string | null>`next_action_date::text`.as("next_action_date_text"),
      ])
      .where("id","=",p.lead_id).forUpdate().executeTakeFirst();
    if(!before||before.is_archived)return abortWith({ok:false as const,error:"This lead is no longer available"});
    if(isClosedLeadStage(before.funnel_stage))return abortWith({ok:false as const,error:`This lead is closed (${before.funnel_stage}). Reopen it before booking an appointment.`});
    // The invariant is lead-wide, not enquiry-scoped: while the lead row is
    // locked, any still-scheduled visit (including one a stale page now sees as
    // an earlier enquiry) must be resolved before this insert is attempted.
    const scheduledConflict=async(currentCycle:number)=>{
      const existing=await trx.selectFrom("appointments").select(["id","cycle"])
        .where("lead_id","=",p.lead_id).where("status","=","scheduled").executeTakeFirst();
      if(!existing)return null;
      return existing.cycle===currentCycle
        ? "This lead already has a scheduled appointment"
        : EARLIER_SCHEDULED_BOOKING_REFUSAL;
    };
    const initialConflict=await scheduledConflict(before.cycle);
    if(initialConflict)return abortWith({ok:false as const,error:initialConflict});
    const consultant=await trx.selectFrom("profiles").select("id")
      .where("id","=",p.consultant_id).where("is_active","=",true)
      .where("role","in",["consultant","admin"]).executeTakeFirst();
    if(!consultant)return abortWith({ok:false as const,error:"Select an active consultant"});
    // The lead's identity is its customer C (Phase 18D: leads carry no
    // name/mobile). Read once, before any Link, so an untouched field is
    // compared against what the form showed and a confirmed Link never renames
    // the survivor. A plain read: setCustomerContact takes the customer locks.
    const shown=await trx.selectFrom("customers").select(["name","mobile","telegram_chat_id"])
      .where("id","=",before.customer_id).executeTakeFirstOrThrow();
    // Keeping the lead's own customer needs a contact on file just as an
    // unfilled mobile does; picking a different customer goes through Link.
    const addsNoContact=p.customer.mode==="new"?!p.customer.mobile:p.customer.customer_id===before.customer_id;
    if(addsNoContact&&!shown.mobile&&!shown.telegram_chat_id){
      return abortWith({ok:false as const,error:"Enter a mobile number for this customer before booking"});
    }

    // The picker never repoints C silently: a different customer is a
    // collision that needs a confirmed Link (merge), refused or deferred to an
    // admin otherwise.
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
      if(customerId!==p.customer.customer_id){
        const picked=await trx.selectFrom("customers").select(["id","name","merged_into_id"])
          .where("id","=",p.customer.customer_id).executeTakeFirst();
        if(!picked||picked.merged_into_id)return abortWith({ok:false as const,error:"This customer is no longer available. Search again."});
        customerId=await linkTo(await describeCustomer(trx,picked.id,picked.name));
      }else{
        customerId=(await lockLiveCustomer(trx,p.customer.customer_id)).id;
      }
    }else{
      const nextMobile=p.customer.mobile;
      const collision=await mobileEditCollision(trx,customerId,nextMobile,shown.mobile);
      if(collision)customerId=await linkTo(collision);
      else if(p.link_customer_id)return abortWith({ok:false as const,error:"This customer match changed. Reload and try again."});
      if(p.expected_updated_at&&before.updated_at.getTime()!==p.expected_updated_at.getTime()){
        return abortWith({ok:false as const,error:"This lead changed since you opened it. Reload and try again."});
      }
      const contact=await setCustomerContact(trx,customerId,{
        name:p.customer.name,
        ...(nextMobile!==undefined?{mobile:nextMobile}:{}),
        ...(p.customer.email?{email:p.customer.email}:{}),
      },{base:{name:shown.name,mobile:shown.mobile}});
      if(contact.collision)return collisionResult(contact.collision);
      if(contact.nameOrSalutationChanged){
        const customer=await trx.selectFrom("customers").select("salutation").where("id","=",customerId).executeTakeFirst();
        await queueZohoSalutationSync(trx,customerId,customer?.salutation??null);
        zohoCustomerId=customerId;
      }
    }

    // customer_id is never written here: a confirmed Link moves the lead with
    // its customer. That same Link can renumber or archive the lead inside
    // this transaction, so re-read the locked row before deriving the booking
    // snapshot; never write the appointment against the stale pre-merge cycle.
    const current=await trx.selectFrom("leads")
      .select([
        "funnel_stage","last_outcome","is_archived","cycle",
        sql<string | null>`next_action_date::text`.as("next_action_date_text"),
      ])
      .where("id","=",p.lead_id).executeTakeFirst();
    if(!current||current.is_archived)return abortWith({ok:false as const,error:"This lead changed since you opened it. Reload and try again."});
    if(isClosedLeadStage(current.funnel_stage))return abortWith({ok:false as const,error:`This lead is closed (${current.funnel_stage}). Reopen it before booking an appointment.`});
    // Phase 18 §D: while the current enquiry has a live job the lead's stage
    // follows the job, so a follow-up appointment writes no stage.
    const followsJob=await hasLiveCurrentCycleJob(trx,p.lead_id);
    const movesLead=!followsJob&&current.funnel_stage!=="Attend Appointment";
    // Re-check immediately before inserting: a confirmed customer Link can
    // bring the surviving lead's scheduled visit into this transaction after
    // the first check. The refusal must roll that write back too, never leave
    // the merge committed without the booking the operator confirmed.
    const beforeInsertConflict=await scheduledConflict(current.cycle);
    if(beforeInsertConflict)return abortWith({ok:false as const,error:beforeInsertConflict});
    const appointment=await trx.insertInto("appointments").values({lead_id:p.lead_id,customer_id:customerId,cycle:current.cycle,scheduled_at:scheduledAt,duration_mins:p.duration_mins,development:p.development??null,address:p.address??null,notes:p.notes??null,status:"scheduled",lead_stage_before:movesLead?current.funnel_stage:null,lead_outcome_before:movesLead?current.last_outcome:null,lead_action_date_before:movesLead?current.next_action_date_text:null,google_sync_state:"pending",created_by:session.user.id}).returning("id").executeTakeFirstOrThrow();
    await trx.insertInto("appointment_events").values({appointment_id:appointment.id,lead_id:p.lead_id,cycle:current.cycle,event_type:"booked",occurred_at:occurredAt,scheduled_at:scheduledAt,created_by:session.user.id}).execute();
    await trx.updateTable("leads").set({
      ...(followsJob?{}:{funnel_stage:"Attend Appointment",last_outcome:"Appointment Booked"}),
      next_action_date:p.date,
      assigned_consultant_id:p.consultant_id,updated_at:new Date(),
    }).where("id","=",p.lead_id).execute();
    if(movesLead)await trx.insertInto("lead_stage_events").values({lead_id:p.lead_id,cycle:current.cycle,from_stage:current.funnel_stage,to_stage:"Attend Appointment",changed_at:occurredAt,changed_by:session.user.id,source:"system"}).execute();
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
    const before=await trx.selectFrom("appointments").select(["lead_id","scheduled_at","cycle"]).where("id","=",p.id).where("status","=","scheduled").forUpdate().executeTakeFirst();
    if(!before)throw new Error("This appointment is no longer scheduled. Reload and try again.");
    const lead=await trx.selectFrom("leads").select(["is_archived","cycle"]).where("id","=",before.lead_id).forUpdate().executeTakeFirst();
    if(!lead||lead.is_archived)throw new Error("This lead is no longer available");
    const updated=await trx.updateTable("appointments").set({scheduled_at:scheduledAt,duration_mins:p.duration_mins,updated_at:occurredAt}).where("id","=",p.id).where("status","=","scheduled").returning("lead_id").executeTakeFirst();
    if(!updated)throw new Error("This appointment is no longer scheduled. Reload and try again.");
    await trx.insertInto("appointment_events").values({appointment_id:p.id,lead_id:updated.lead_id,cycle:before.cycle,event_type:"rescheduled",occurred_at:occurredAt,scheduled_at:scheduledAt,previous_scheduled_at:before.scheduled_at,created_by:session.user.id}).execute();
    if(before.cycle===lead.cycle)await trx.updateTable("leads").set({next_action_date:p.date,updated_at:occurredAt}).where("id","=",updated.lead_id).execute();
    await trx.insertInto("lead_interactions").values({lead_id:updated.lead_id,cycle:before.cycle,occurred_at:occurredAt,direction:null,interaction_type:"Appointment",note:"Appointment rescheduled",created_by:session.user.id}).execute();return updated.lead_id;
  });
  await syncAppointment(p.id);refresh(leadId);
}

export async function setAppointmentStatus(input:unknown):Promise<void>{
  const session=await requireRole(["consultant","admin"]);const p=appointmentStatusSchema.parse(input);
  const leadId=await db.transaction().execute(async trx=>{
    const occurredAt=new Date();
    const appointmentRef=await trx.selectFrom("appointments").select(["lead_id","cycle"]).where("id","=",p.id).where("status","=","scheduled").executeTakeFirst();
    if(!appointmentRef)throw new Error("This appointment is no longer scheduled — reload to see its current status.");
    const draftOrder=await trx.selectFrom("orders").select("id")
      .where("appointment_id","=",p.id).where("is_draft","=",true)
      .forUpdate().executeTakeFirst();
    if(draftOrder)throw new Error("Continue or delete the consultation draft before changing this appointment status");
    const before=await trx.selectFrom("appointments")
      .select([
        "lead_id","cycle","lead_stage_before","lead_outcome_before",
        sql<string | null>`lead_action_date_before::text`.as("lead_action_date_before_text"),
      ])
      .where("id","=",p.id).where("status","=","scheduled").forUpdate().executeTakeFirst();
    if(!before)throw new Error("This appointment is no longer scheduled — reload to see its current status.");
    // A draft can be inserted after the first read but before we acquire the
    // appointment lock. Recheck while holding that lock: creating an order for
    // this appointment must now wait, so this closes the race without reversing
    // the global order -> appointment lock order when a draft already exists.
    const concurrentDraft=await trx.selectFrom("orders").select("id")
      .where("appointment_id","=",p.id).where("is_draft","=",true)
      .executeTakeFirst();
    if(concurrentDraft)throw new Error("Continue or delete the consultation draft before changing this appointment status");
    const lead=await trx.selectFrom("leads")
      .select([
        "is_archived","cycle","funnel_stage","last_outcome",
        sql<string | null>`next_action_date::text`.as("next_action_date_text"),
      ])
      .where("id","=",before.lead_id).forUpdate().executeTakeFirst();
    if(!lead||lead.is_archived)throw new Error("This lead is no longer available");
    const updated=await trx.updateTable("appointments").set({status:p.status,updated_at:occurredAt}).where("id","=",p.id).where("status","=","scheduled").returning(["lead_id","scheduled_at"]).executeTakeFirst();
    if(!updated)throw new Error("This appointment is no longer scheduled — reload to see its current status.");
    await trx.insertInto("appointment_events").values({appointment_id:p.id,lead_id:updated.lead_id,cycle:before.cycle,event_type:p.status,occurred_at:occurredAt,scheduled_at:updated.scheduled_at,created_by:session.user.id}).execute();
    const restore=appointmentSnapshotRestore({
      appointmentCycle:before.cycle,
      leadCycle:lead.cycle,
      leadStage:lead.funnel_stage,
      leadOutcome:lead.last_outcome,
      leadActionDateText:lead.next_action_date_text,
      scheduledAt:updated.scheduled_at,
      stageBefore:before.lead_stage_before,
      outcomeBefore:before.lead_outcome_before,
      actionDateBeforeText:before.lead_action_date_before_text,
    });
    // Phase 18 §D: a live current-cycle job owns the stage — cancelling or a
    // no-show restores nothing on the lead.
    if(restore&&!(await hasLiveCurrentCycleJob(trx,updated.lead_id))){
      await trx.updateTable("leads").set({funnel_stage:restore.funnelStage,last_outcome:restore.lastOutcome,next_action_date:restore.nextActionDateText,updated_at:occurredAt}).where("id","=",updated.lead_id).execute();
      await trx.insertInto("lead_stage_events").values({lead_id:updated.lead_id,cycle:before.cycle,from_stage:"Attend Appointment",to_stage:restore.funnelStage,changed_at:occurredAt,changed_by:session.user.id,source:"system"}).execute();
    }
    return updated.lead_id;
  });
  if(p.status==="cancelled"||p.status==="no_show")await unsyncAppointment(p.id);refresh(leadId);
}

export async function retryAppointmentSync(appointmentId:string):Promise<void>{await requireRole(["consultant","admin"]);const result=await syncAppointment(appointmentId);if(!result.ok)throw new Error(result.error);const row=await db.selectFrom("appointments").select("lead_id").where("id","=",appointmentId).executeTakeFirstOrThrow();revalidatePath(`/leads/${row.lead_id}`)}
