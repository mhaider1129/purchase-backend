'use strict';
const assert=require('node:assert/strict');
async function run(client,url){
 require('./disposableDatabase').disposableDatabaseUrl(url);
 const service=require('../services/procurementCompletionService');
 const one=async(sql,p=[])=>(await client.query(sql,p)).rows[0];
 const actor={id:9701};let passed=0;
 const test=async(name,fn)=>{await fn();passed++;console.log('PASS closure '+name);};
 const make=async()=>{
  const r=await one("INSERT INTO requests(request_type,requester_id,department_id,institute_id,status,assigned_to) VALUES('Non-Stock',9701,801,801,'Partially Procured',9701) RETURNING *");
  await client.query("INSERT INTO requested_items(request_id,item_name,quantity,purchased_quantity,unit_of_measure,approval_status,procurement_status,request_mode,catalog_status,stocking_policy) VALUES($1,'Legacy completed tray',5,1,'EA','Approved','completed','approved_free_text_exception','approved_exception','non_stock'),($1,'Legacy declined line',50,0,'EA','Approved','not_procured','approved_free_text_exception','approved_exception','non_stock')",[r.id]);
  return r;
 };
 const preview=async r=>(await service.get(r.id,actor)).final_disposition_closure;
 const command=async r=>({reason:'Reviewed legacy final dispositions; remaining demand is not fulfilled.',snapshot:(await preview(r)).snapshot});
 const counts=async r=>one("SELECT (SELECT COUNT(*)::int FROM audit_logs WHERE action='request.closed' AND target_id=$1::integer) AS audit,(SELECT COUNT(*)::int FROM notification_outbox WHERE entity_type='request' AND entity_id=$1::text AND event_type='request.lifecycle.changed') AS outbox",[r.id]);
 const financialStockSnapshot=async()=>{
  const result={};for(const table of ['inventory_transactions','warehouse_stock_levels','purchase_orders','goods_receipts','ap_payables','payment_records','payment_allocations','journal_entries','journal_entry_lines'])result[table]=(await one(`SELECT md5(COALESCE(jsonb_agg(to_jsonb(x) ORDER BY to_jsonb(x)::text)::text,'[]')) h FROM ${table} x`)).h;
  return result;
 };
 const unchanged=async r=>(await client.query('SELECT * FROM requested_items WHERE request_id=$1 ORDER BY id',[r.id])).rows;
 await test('short completed and declined lines close only as exceptions, preserving all quantities and fulfillment',async()=>{
  const r=await make(),before=await unchanged(r),input=await command(r),financialBefore=await financialStockSnapshot();
  assert.equal((await service.get(r.id,actor)).can_complete,false);
  await assert.rejects(()=>service.complete(r.id,actor),{code:'COMPLETION_EVIDENCE_REQUIRED'});
  const result=await service.closeFinalDispositions(r.id,actor,input);
  assert.equal(result.after,'Closed');assert.deepEqual(await unchanged(r),before);assert.deepEqual(await financialStockSnapshot(),financialBefore);
  const state=await one('SELECT status,completed_at FROM requests WHERE id=$1',[r.id]);assert.equal(state.status,'Closed');assert.equal(state.completed_at,null);
  const c=await service.get(r.id,actor);assert.equal(c.fulfillment_complete,false);assert.equal(c.receipt_complete,false);assert.equal(c.can_complete,false);
  const reporting=require('../services/procurementReportingService'),sql=require('../services/requestFulfillmentSql');
  const view=await one(`SELECT ${reporting.recordSql('r')} c,${sql.inactiveRequestSql('r')} inactive,${sql.completedRequestSql('r')} completed FROM requests r WHERE r.id=$1`,[r.id]);
  assert.equal(view.c.category,'closed_unfulfilled');assert.equal(view.c.fulfillment_complete,false);assert.equal(view.inactive,true);assert.equal(view.completed,false);
  assert.deepEqual(await counts(r),{audit:1,outbox:1});
  assert.equal((await service.closeFinalDispositions(r.id,actor,input)).idempotent,true);
  assert.deepEqual(await counts(r),{audit:1,outbox:1});
 });
 await test('concurrent duplicate closure has one transition, audit and outbox',async()=>{
  const r=await make(),input=await command(r);
  const results=await Promise.all([service.closeFinalDispositions(r.id,actor,input),service.closeFinalDispositions(r.id,actor,input)]);
  assert.equal(results.filter(x=>x.changed).length,1);assert.equal(results.filter(x=>x.idempotent).length,1);assert.deepEqual(await counts(r),{audit:1,outbox:1});
 });
 await test('stale snapshot and unfinished decisions reject without mutation',async()=>{
  const r=await make(),input=await command(r);
  await client.query('UPDATE requested_items SET quantity=quantity+1 WHERE request_id=$1',[r.id]);
  await assert.rejects(()=>service.closeFinalDispositions(r.id,actor,input),{code:'STALE_FINAL_DISPOSITIONS'});
  await client.query("UPDATE requested_items SET procurement_status='pending' WHERE request_id=$1",[r.id]);
  await assert.rejects(()=>service.closeFinalDispositions(r.id,actor,input),{code:'ITEM_DECISIONS_NOT_FINAL'});
  assert.equal((await one('SELECT status FROM requests WHERE id=$1',[r.id])).status,'Partially Procured');assert.deepEqual(await counts(r),{audit:0,outbox:0});
 });
 await test('missing reason, unauthorized and foreign actors cannot close',async()=>{
  const r=await make(),input=await command(r);
  await assert.rejects(()=>service.closeFinalDispositions(r.id,actor,{...input,reason:''}),{code:'CLOSURE_REASON_REQUIRED'});
  await assert.rejects(()=>service.closeFinalDispositions(r.id,{id:9704},input));
  await assert.rejects(()=>service.closeFinalDispositions(r.id,{id:9702},input));
  assert.deepEqual(await counts(r),{audit:0,outbox:0});
 });
 for(const target of ['audit_logs','notification_outbox'])await test(target+' failure rolls closure and audit/outbox back',async()=>{
  const r=await make(),input=await command(r),before=await unchanged(r);
  await client.query(`CREATE FUNCTION closure_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'INJECTED_CLOSURE_FAILURE'; END $$; CREATE TRIGGER closure_failure BEFORE INSERT ON ${target} FOR EACH ROW EXECUTE FUNCTION closure_failure()`);
  try {await assert.rejects(()=>service.closeFinalDispositions(r.id,actor,input),/INJECTED_CLOSURE_FAILURE/);}
  finally {await client.query(`DROP TRIGGER closure_failure ON ${target}; DROP FUNCTION closure_failure()`);}
  assert.equal((await one('SELECT status FROM requests WHERE id=$1',[r.id])).status,'Partially Procured');assert.deepEqual(await unchanged(r),before);assert.deepEqual(await counts(r),{audit:0,outbox:0});
 });
 await test('concurrent governed PO creation wins before closure without stranding a commitment',async()=>{
  const r=await make(),input=await command(r),{Client}=require('pg'),other=new Client({connectionString:url});await other.connect();
  try {
   await other.query('BEGIN');await other.query('SELECT id FROM requests WHERE id=$1 FOR UPDATE',[r.id]);
   const supplier=await one('SELECT id FROM suppliers WHERE institute_id=801 LIMIT 1');
   await other.query("INSERT INTO purchase_orders(request_id,supplier_id,po_number,status,currency,total_amount) VALUES($1,$2,$3,'PO_ISSUED','USD',1)",[r.id,supplier.id,'closure-race-'+r.id]);
   const closing=assert.rejects(()=>service.closeFinalDispositions(r.id,actor,input),{code:'GOVERNED_FULFILLMENT_REQUIRED'});
   let waiting=false;for(let i=0;i<60;i++){waiting=Number((await one("SELECT count(*) n FROM pg_locks WHERE NOT granted AND locktype='transactionid'")).n)>0;if(waiting)break;await new Promise(resolve=>setTimeout(resolve,10));}assert.equal(waiting,true);
   await other.query('COMMIT');await closing;
   assert.equal((await one('SELECT status FROM requests WHERE id=$1',[r.id])).status,'Partially Procured');
  } finally {await other.query('ROLLBACK');await other.end();}
 });
 await test('unrecorded historical closure cannot fabricate an exception audit on retry',async()=>{
  const r=await make();await client.query("UPDATE requests SET status='Closed' WHERE id=$1",[r.id]);
  await assert.rejects(()=>service.closeFinalDispositions(r.id,actor,{reason:'Reviewed legacy dispositions; no delivery asserted.'}),{code:'REQUEST_ALREADY_CLOSED'});
  assert.deepEqual(await counts(r),{audit:0,outbox:0});
 });
 await test('closed requests reject new PO, sourcing and reservation writes while read history stays authorized',async()=>{
  const r=await make();await service.closeFinalDispositions(r.id,actor,await command(r));
  await client.query("INSERT INTO user_permissions(user_id,permission_id) SELECT 9701,id FROM permissions WHERE code IN ('rfx.manage','procure-to-pay.purchase-orders.manage','inventory.reserve') ON CONFLICT DO NOTHING");
  const repository=require('../repositories/connectedP2PRepository').createTransactionalP2PRepository(require('../config/db'));
  await assert.rejects(()=>require('../services/purchaseOrderService').createPurchaseOrderFromAwards({repository,requestId:r.id,awardIds:[],actor,input:{}}),{code:'REQUEST_CLOSED'});
  const a=await service.actor(client,actor);
  await assert.rejects(()=>require('../services/inventoryReservationService').reserve({warehouseId:811,inventoryItemId:801,quantity:1,documentType:'request',documentId:r.id,idempotencyKey:'closed-request-'+r.id,actor:a}),{code:'REQUEST_CLOSED'});
  await client.query('BEGIN');
  try {
   await assert.rejects(()=>require('../services/rfxAuthorization').authorize(client,actor,{requestId:r.id,requireOpen:true}),{code:'REQUEST_CLOSED'});
   assert.equal((await require('../services/rfxAuthorization').authorize(client,actor,{requestId:r.id})).request.id,r.id);
  } finally {await client.query('ROLLBACK');}
 });
 await test('pending approval and actor deactivation block exception closure',async()=>{
  const r=await make(),input=await command(r);
  await client.query("INSERT INTO approvals(request_id,approver_id,approval_level,status) VALUES($1,9701,1,'Pending')",[r.id]);
  await assert.rejects(()=>service.closeFinalDispositions(r.id,actor,input),{code:'APPROVAL_OR_EVIDENCE_REVIEW_REQUIRED'});
  await client.query("UPDATE users SET is_active=false WHERE id=9701");
  try {await assert.rejects(()=>service.closeFinalDispositions(r.id,actor,input),e=>e.statusCode===403);}
  finally {await client.query("UPDATE users SET is_active=true WHERE id=9701");}
  assert.deepEqual(await counts(r),{audit:0,outbox:0});
 });
 await test('request-linked reservation history cannot be hidden by legacy reference formatting',async()=>{
  const r=await make(),input=await command(r);
  const stock=await one('SELECT id FROM stock_items ORDER BY id LIMIT 1');assert.ok(stock);
  await client.query("INSERT INTO inventory_reservations(warehouse_id,stock_item_id,document_type,document_id,quantity,consumed_quantity,status,idempotency_key,created_by) VALUES(811,$3,'REQUEST',$1,1,0,'RELEASED',$2,9701)",['0'+r.id,'closure-history-'+r.id,stock.id]);
  await assert.rejects(()=>service.closeFinalDispositions(r.id,actor,input),{code:'GOVERNED_FULFILLMENT_REQUIRED'});
  assert.deepEqual(await counts(r),{audit:0,outbox:0});
 });
 console.log('Final disposition PostgreSQL scenarios passed: '+passed);
}
module.exports={run};
