jest.mock('../config/db',()=>({query:jest.fn(),connect:jest.fn()}));
const {finalDispositionReadiness,assertFinalDispositionClosure}=require('../services/procurementCompletionService');
const actor={id:7,institute_id:9,department_id:10,hasPermission:p=>p==='requests.manage'};
const request={id:800,status:'Partially Procured',institute_id:9,department_id:10,request_type:'Non-Stock'};
const facts={approved_demand:true};
const line=(id,status,q='5',p='1')=>({id,item_name:`Item ${id}`,quantity:q,purchased_quantity:p,unpurchased_quantity:'4',procurement_status:status,approval_status:'Approved',valid_demand:true,purchased_in_full:false});
const client=(items,governed=false)=>({query:jest.fn(async(sql)=>({rows:sql.includes('AS closure_ownership_valid')?[{closure_ownership_valid:true}]:sql.includes('AS closure_schema_ready')?[{closure_schema_ready:true}]:sql.includes('AS present')?[{present:governed}]:items}))});
test('completed-short and not-procured lines permit only explicit exception closure',async()=>{
 const db=client([line(1,'completed'),line(2,'not_procured','50','0')]);
 const r=await finalDispositionReadiness(db,request,actor,facts);
 expect(r).toMatchObject({can_close:true,basis:'LEGACY_FINAL_DISPOSITIONS_NOT_FULFILLMENT'});
 expect(r.snapshot).toMatch(/^[a-f0-9]{64}$/);
 expect(r.items[0]).toMatchObject({quantity:'5',purchased_quantity:'1'});
});
test.each(['pending','partially_procured','unknown',''])('unfinished item decision %s blocks closure',async status=>{
 expect((await finalDispositionReadiness(client([line(1,status)]),request,actor,facts)).can_close).toBe(false);
});
test.each([{approved_demand:false},{approved_demand:true,evidence_gap:true},{approved_demand:true,legacy_inspection_pending_count:1},{approved_demand:true,receipt_complete:true}])('approval/inspection/evidence and governed fulfillment remain protected (%j)',async c=>{
 expect((await finalDispositionReadiness(client([line(1,'completed')]),request,actor,c)).can_close).toBe(false);
});
test('empty demand, invalid quantities, nonfinal purchased counters and governed handoffs fail closed',async()=>{
 expect((await finalDispositionReadiness(client([]),request,actor,facts)).can_close).toBe(false);
 expect((await finalDispositionReadiness(client([{...line(1,'completed'),valid_demand:false}]),request,actor,facts)).can_close).toBe(false);
 expect((await finalDispositionReadiness(client([line(1,'purchased')]),request,actor,facts)).can_close).toBe(false);
 expect((await finalDispositionReadiness(client([line(1,'completed')],true),request,actor,facts)).can_close).toBe(false);
});
test('fresh actor permission, institute and department scope are required',async()=>{
 const db=client([line(1,'completed')]);
 expect((await finalDispositionReadiness(db,request,{...actor,hasPermission:()=>false},facts)).can_close).toBe(false);
 expect((await finalDispositionReadiness(db,request,{...actor,institute_id:20},facts)).can_close).toBe(false);
 expect((await finalDispositionReadiness(db,request,{...actor,department_id:20},facts)).can_close).toBe(false);
});

test('partial stock evidence and missing closure schema are not treated as legacy finalization',async()=>{
 const db=client([line(1,'completed')]);
 expect((await finalDispositionReadiness(db,request,actor,{...facts,items:[{stock_resolved:true}]})).can_close).toBe(false);
 const absent={query:jest.fn(async sql=>({rows:[sql.includes('AS closure_ownership_valid')?{closure_ownership_valid:true}:{closure_schema_ready:false}]}))};
 expect((await finalDispositionReadiness(absent,request,actor,facts)).code).toBe('CLOSURE_SCHEMA_REQUIRED');
});
