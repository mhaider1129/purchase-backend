jest.mock('../config/db',()=>({query:jest.fn(),connect:jest.fn()}));
const {buildRequestSummary}=require('../controllers/requests/requestWorkspaceController');
test('commercial completion never claims fulfillment completion in the workspace',()=>{
 const summary=buildRequestSummary({id:1463,status:'Fully Procured',assigned_to:7},[{status:'Approved'}],[{requested_quantity:30,purchased_quantity:30,remaining_quantity:0}]);
 expect(summary).toMatchObject({request_status:'Fully Procured',procurement_status:'Fully Procured',approval_status:'Approved',current_bottleneck:'Receiving and fulfillment'});
 expect(summary.next_required_action).toMatch(/accepted receipt/);
});
test('partial purchasing and terminal request state remain distinct',()=>{
 const items=[{requested_quantity:30,purchased_quantity:10,remaining_quantity:20}];
 expect(buildRequestSummary({id:1,status:'Partially Procured',assigned_to:7},[],items).procurement_status).toBe('partially_procured');
 expect(buildRequestSummary({id:1,status:'Rejected'},[],items).request_status).toBe('Rejected');
});
test('rejected and cancelled residual lines do not send fully purchased demand back to procurement assignment',()=>{
 const summary=buildRequestSummary({id:1,status:'Fully Procured'},[],[{remaining_quantity:0,purchased_quantity:1},{approval_status:'Rejected',remaining_quantity:100},{procurement_status:'cancelled',remaining_quantity:100}]);
 expect(summary.current_bottleneck).toBe('Receiving and fulfillment');
 expect(summary.procurement_status).toBe('Fully Procured');
});
