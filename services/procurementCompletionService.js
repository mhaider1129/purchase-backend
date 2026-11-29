"use strict";
const withTransaction = require("../utils/withTransaction");
const contractAuth = require("./contractAuthorizationService");
const fail = (statusCode, message, code = "COMPLETION_EVIDENCE_REQUIRED") =>
  Object.assign(new Error(message), { statusCode, code });
const id = (value) => {
  if (
    !/^\d+$/.test(String(value)) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) < 1
  )
    throw fail(400, "A positive request ID is required", "INVALID_REQUEST_ID");
  return Number(value);
};
async function actor(client, input) {
  const a = await contractAuth.actor(input, client);
  const extra = (
    await client.query(
      "SELECT warehouse_id,section_id FROM users WHERE id=$1 FOR SHARE",
      [a.id],
    )
  ).rows[0];
  return Object.assign(a, extra);
}
async function schema(client) {
  if (
    !(
      await client.query(
        "SELECT (to_regprocedure('public.canonical_procurement_completion(integer,integer,integer)') IS NOT NULL AND to_regprocedure('public.canonical_receipt_inventory_quantity(bigint,integer,text,bigint)') IS NOT NULL) AS ready",
      )
    ).rows[0]?.ready
  )
    throw fail(
      503,
      "Apply manual SQL 067 and 068 before procurement completion",
      "COMPLETION_SCHEMA_REQUIRED",
    );
}
async function project(client, request) {
  await schema(client);
  const value = (
    await client.query(
      "SELECT public.canonical_procurement_completion($1,$2,NULL) AS completion",
      [request.id, request.institute_id],
    )
  ).rows[0]?.completion;
  if (!value)
    throw fail(
      404,
      "Request or completion source not found",
      "REQUEST_NOT_FOUND",
    );
  return value;
}
async function canRead(client, a, r) {
  const sameInstitute = String(a.institute_id) === String(r.institute_id);
  const cross =
    a.hasPermission("requests.cross-institute") &&
    (a.data_scopes?.institute_ids || [])
      .map(String)
      .includes(String(r.institute_id));
  if (!sameInstitute && !cross)
    throw fail(404, "Request not found", "REQUEST_NOT_FOUND");
  const owned =
    String(r.requester_id) === String(a.id) ||
    String(r.assigned_to) === String(a.id);
  const warehouse =
    r.request_type === "Warehouse Supply" &&
    String(a.warehouse_id) === String(r.supply_warehouse_id) &&
    (a.hasPermission("warehouse.view-supply") ||
      a.hasPermission("warehouse.manage-supply"));
  const department =
    String(a.department_id) === String(r.department_id) &&
    a.hasPermission("requests.view");
  const privileged =
    a.hasPermission("requests.manage") ||
    a.hasPermission("requests.view-all") ||
    a.hasPermission("procure-to-pay.lifecycle.view");
  const linked =
    (
      await client.query(
        "SELECT 1 FROM approvals WHERE request_id=$1 AND approver_id=$2 UNION ALL SELECT 1 FROM requested_items WHERE request_id=$1 AND assigned_to=$2 LIMIT 1",
        [r.id, a.id],
      )
    ).rowCount > 0;
  if (!owned && !warehouse && !department && !privileged && !linked)
    throw fail(404, "Request not found", "REQUEST_NOT_FOUND");
}
// Legacy final decisions may close coordination, never prove delivery. Keep this
// opt-in coordinator separate from the normal Completed/Received guard.
async function finalDispositionReadiness(client, request, actor, completion) {
  const blocked = (code) => ({ can_close: false, code });
  if (!actor.hasPermission('requests.manage') || String(actor.institute_id) !== String(request.institute_id)) return blocked('PERMISSION_DENIED');
  try { await require('../policies/requestPolicy').assertCanTransition({actor,request,permission:'requests.manage',requireExplicitPermission:true}); }
  catch (e) { if(e.statusCode===403) return blocked('PERMISSION_DENIED'); throw e; }
  const ownership=(await client.query(`SELECT EXISTS(SELECT 1 FROM departments d WHERE d.id=$1 AND d.institute_id=$2)
    AND ($3::integer IS NULL OR EXISTS(SELECT 1 FROM sections s WHERE s.id=$3 AND s.department_id=$1)) AS closure_ownership_valid`,[request.department_id,request.institute_id,request.section_id || null])).rows[0]?.closure_ownership_valid;
  if(!ownership)return blocked('INSTITUTE_SCOPE_DENIED');
  if (!['approved','assigned','partially procured','partially_procured','in progress'].includes(String(request.status).trim().toLowerCase()) || ['warehouse supply','warehouse_supply'].includes(String(request.request_type).trim().toLowerCase())) return blocked('NOT_LEGACY_ACTIVE_REQUEST');
  if (!completion.approved_demand || completion.terminal || completion.evidence_gap || Number(completion.legacy_inspection_pending_count || 0)>0) return blocked('APPROVAL_OR_EVIDENCE_REVIEW_REQUIRED');
  const schema=(await client.query(`SELECT
    (SELECT bool_and(to_regclass('public.'||name) IS NOT NULL) FROM unnest($1::text[]) names(name))
    AND EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='procurement_item_events' AND column_name='overage_approval_status') AS closure_schema_ready`,
    [['purchase_orders','goods_receipts','warehouse_supply_items','scop_requirement_profiles','procurement_awards','rfx_events','inventory_reservations','procurement_item_events']])).rows[0]?.closure_schema_ready;
  if(!schema)return blocked('CLOSURE_SCHEMA_REQUIRED');
  // Any governed execution/handoff remains under its original completion policy.
  const governed=(await client.query(`SELECT
    EXISTS(SELECT 1 FROM purchase_orders WHERE request_id=$1)
    OR EXISTS(SELECT 1 FROM goods_receipts WHERE request_id=$1)
    OR EXISTS(SELECT 1 FROM warehouse_supply_items w WHERE w.request_id=$1 OR EXISTS(SELECT 1 FROM requested_items i WHERE i.id=w.requested_item_id AND i.request_id=$1))
    OR EXISTS(SELECT 1 FROM scop_requirement_profiles WHERE request_id=$1)
    OR EXISTS(SELECT 1 FROM procurement_awards WHERE request_id=$1)
    OR EXISTS(SELECT 1 FROM rfx_events WHERE request_id=$1)
    OR EXISTS(SELECT 1 FROM procurement_item_events WHERE request_id=$1 AND overage_approval_status='pending')
    OR EXISTS(SELECT 1 FROM inventory_reservations WHERE ((lower(trim(document_type)) IN ('request','purchase_request') AND ltrim(trim(document_id),'0')=$1::text) OR (lower(trim(document_type)) IN ('requested_item','request_item') AND ltrim(trim(document_id),'0') IN (SELECT id::text FROM requested_items WHERE request_id=$1)))) AS present`,[request.id])).rows[0]?.present;
  if (governed || completion.procurement_started || completion.receipt_complete || completion.partially_received || completion.stock_resolved || completion.partially_fulfilled || completion.fulfillment_complete || (completion.items || []).some(item=>item.stock_resolved || item.inspection_pending)) return blocked('GOVERNED_FULFILLMENT_REQUIRED');
  const items=(await client.query(`SELECT id,item_name,quantity::text AS quantity,COALESCE(purchased_quantity,0)::text AS purchased_quantity,
    GREATEST(quantity-COALESCE(purchased_quantity,0),0)::text AS unpurchased_quantity,unit_of_measure,
    approval_status,procurement_status,procurement_comment,
    quantity>0 AS valid_demand,quantity>0 AND COALESCE(purchased_quantity,0)>=quantity AS purchased_in_full
    FROM requested_items WHERE request_id=$1 ORDER BY id FOR SHARE`,[request.id])).rows;
  const normalized=x=>String(x||'').trim().toLowerCase();
  const eligible=items.filter(x=>normalized(x.approval_status)!=='rejected');
  const final=new Set(['completed','not_procured','unable_to_procure','canceled','cancelled','purchased']);
  if (!eligible.length || eligible.some(x=>!x.valid_demand || !final.has(normalized(x.procurement_status)) || (normalized(x.procurement_status)==='purchased' && !x.purchased_in_full) || !['','approved'].includes(normalized(x.approval_status)))) return blocked('ITEM_DECISIONS_NOT_FINAL');
  if (!eligible.some(x=>normalized(x.procurement_status)!=='purchased')) return blocked('NO_FINAL_DISPOSITION_EXCEPTION');
  const snapshot=require('node:crypto').createHash('sha256').update(JSON.stringify({requestId:request.id,instituteId:request.institute_id,items})).digest('hex');
  return {can_close:true,snapshot,items,basis:'LEGACY_FINAL_DISPOSITIONS_NOT_FULFILLMENT'};
}
async function assertFinalDispositionClosure(client, request, input) {
  const ready=await finalDispositionReadiness(client,request,input.actor,await project(client,request));
  if (!ready.can_close) throw fail(409,'This request requires its governed approval or fulfillment workflow',ready.code);
  if (ready.snapshot!==input.metadata?.finalDispositionSnapshot) throw fail(409,'Item decisions changed. Refresh and review them before closing.','STALE_FINAL_DISPOSITIONS');
  if (!input.reason || input.reason.length<10 || input.reason.length>2000) throw fail(400,'A closure reason of 10 to 2000 characters is required','CLOSURE_REASON_REQUIRED');
  return {basis:ready.basis,items:ready.items,physicalFulfillmentVerified:false,financialSettlementChanged:false};
}
async function closeFinalDispositions(requestId,input,command,suppliedClient=null) {
  return withTransaction(async client=>{
    const a=await actor(client,input);
    const request=(await client.query('SELECT * FROM requests WHERE id=$1 FOR UPDATE',[id(requestId)])).rows[0];
    if(!request)throw fail(404,'Request not found','REQUEST_NOT_FOUND');
    await canRead(client,a,request);
    if(String(a.institute_id)!==String(request.institute_id) || !a.hasPermission('requests.manage'))throw fail(403,'Permission required: requests.manage in the owning institute','PERMISSION_DENIED');
    await require('../policies/requestPolicy').assertCanTransition({actor:a,request,permission:'requests.manage',requireExplicitPermission:true});
    // Parent lock serializes retries and canonical PO/handoff writers. A committed
    // closure is never replayed, including after audit/outbox acknowledgment loss.
    if(String(request.status).toLowerCase()==='closed'){
      const prior=(await client.query("SELECT details FROM audit_logs WHERE target_type='request' AND target_id=$1 AND action='request.closed'",[request.id])).rows;
      const recorded=prior.some(row=>{try{const e=typeof row.details==='string'?JSON.parse(row.details):row.details;return e?.metadata?.closureBasis==='LEGACY_FINAL_DISPOSITIONS_NOT_FULFILLMENT' && String(e.instituteId)===String(request.institute_id);}catch{return false;}});
      if(!recorded)throw fail(409,'Request was closed by a different workflow; review its history','REQUEST_ALREADY_CLOSED');
      return {requestId:request.id,after:'Closed',changed:false,idempotent:true};
    }
    const {StatusTransitionService}=require('../domain/statusTransitionService');
    const transitions=new StatusTransitionService().register('request',{transitions:{Approved:['Closed'],'In Progress':['Closed']},terminalStates:['Closed']});
    const lifecycle=require('./requestLifecycleService').createRequestLifecycleService({transitions,completionGuard:assertFinalDispositionClosure});
    return lifecycle.transition({requestId:request.id,actor:a,toStatus:'Closed',permission:'requests.manage',expectedStatus:request.status,reason:typeof command?.reason==='string'?command.reason.trim():'',idempotencyKey:`final-disposition-close:${request.id}`,allowIdempotent:true,metadata:{closureBasis:'LEGACY_FINAL_DISPOSITIONS_NOT_FULFILLMENT',finalDispositionSnapshot:command?.snapshot}},client);
  },{client:suppliedClient});
}
async function get(requestId, input, suppliedClient = null) {
  return withTransaction(
    async (client) => {
      const a = await actor(client, input);
      const r = (
        await client.query("SELECT * FROM requests WHERE id=$1 FOR SHARE", [
          id(requestId),
        ])
      ).rows[0];
      if (!r) throw fail(404, "Request not found", "REQUEST_NOT_FOUND");
      await canRead(client, a, r);
      const completion=await project(client,r);
      return {...completion,final_disposition_closure:await finalDispositionReadiness(client,r,a,completion)};
    },
    { client: suppliedClient },
  );
}
async function assertLifecycleCompletion(client, request, input) {
  if (!["Completed", "Received", "Closed"].includes(input.toStatus)) return;
  if (
    input.toStatus === "Completed" &&
    String(request.status).toLowerCase() === "received" &&
    input.metadata?.receiptIssue === true &&
    String(request.requester_id) === String(input.actor?.id)
  ) {
    const issue = (
      await client.query(
        "SELECT 1 FROM requested_items WHERE request_id=$1 AND received_by=$2 AND NULLIF(trim(receipt_issue_status),'') IS NOT NULL LIMIT 1",
        [request.id, input.actor.id],
      )
    ).rowCount;
    if (issue) return;
  }
  // Reversal locks the original movement FOR UPDATE. Hold the same source rows
  // FOR SHARE until lifecycle audit/outbox commit, then take a fresh projection.
  await client.query(
    `WITH RECURSIVE completion_sources AS (SELECT m.id FROM inventory_transactions m WHERE
   (m.source_document_type='goods_receipt' AND EXISTS(SELECT 1 FROM goods_receipts gr WHERE gr.id::text=m.source_document_id AND gr.request_id=$1))
   OR (m.source_document_type='warehouse_supply' AND (m.source_document_id=$1::text OR EXISTS(
     SELECT 1 FROM warehouse_supply_items wsi JOIN requested_items ri ON ri.id=wsi.requested_item_id
     WHERE wsi.request_id::text=m.source_document_id AND ri.request_id=$1)))
   UNION SELECT rv.id FROM inventory_transactions rv JOIN completion_sources p ON rv.reversal_of_movement_id=p.id)
   SELECT m.id FROM inventory_transactions m JOIN completion_sources s ON s.id=m.id ORDER BY m.id FOR SHARE OF m`,
    [request.id],
  );
  const c = await project(client, request);
  if (
    !c.can_complete &&
    !(
      String(request.status).toLowerCase() === "closed" &&
      c.fulfillment_complete
    )
  )
    throw fail(
      409,
      "Approved demand requires accepted receiving or verified warehouse issue evidence before completion",
    );
  if (input.toStatus === "Received" && !c.requester_acknowledgment_complete)
    throw fail(409, "Requester acknowledgment is incomplete");
  return c;
}
async function complete(requestId, input, suppliedClient = null) {
  return withTransaction(
    async (client) => {
      const a = await actor(client, input);
      const r = (
        await client.query("SELECT * FROM requests WHERE id=$1 FOR UPDATE", [
          id(requestId),
        ])
      ).rows[0];
      if (!r) throw fail(404, "Request not found", "REQUEST_NOT_FOUND");
      await canRead(client, a, r);
      const warehouse = r.request_type === "Warehouse Supply";
      const permission = warehouse
        ? "warehouse.manage-supply"
        : "requests.manage";
      if (!a.hasPermission(permission))
        throw fail(
          403,
          `Permission required: ${permission}`,
          "PERMISSION_DENIED",
        );
      if (
        warehouse &&
        (String(a.warehouse_id) !== String(r.supply_warehouse_id) ||
          String(a.institute_id) !== String(r.institute_id))
      )
        throw fail(
          403,
          "Warehouse completion is outside the assigned institute/warehouse",
          "WAREHOUSE_SCOPE_DENIED",
        );
      const result = await require("./requestLifecycleService").transition(
        {
          requestId: r.id,
          actor: a,
          toStatus: "Completed",
          permission,
          expectedStatus: r.status,
          allowIdempotent: true,
          idempotencyKey: `request-completion:${r.id}`,
          reason: "Authoritative quantities satisfy approved demand",
        },
        client,
      );
      return { ...result, completion: await project(client, r) };
    },
    { client: suppliedClient },
  );
}
module.exports = {
  closeFinalDispositions,
  finalDispositionReadiness,
  assertFinalDispositionClosure,
  get,
  project,
  actor,
  canRead,
  complete,
  assertLifecycleCompletion,
  schema,
  fail,
};
