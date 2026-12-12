jest.mock('../config/db', () => ({ query: jest.fn(), connect: jest.fn() }));
const { buildAvailableActions, buildRequestSummary } = require('../controllers/requests/requestWorkspaceController');
const actor = { id:1, role:'SCM', institute_id:7, permissions:['requests.manage'], hasPermission: code => code === 'requests.manage' };
test('SCM can intervene before reaching their own level in their institute', () => {
  const request = { institute_id:7, status:'Submitted' };
  const approvals = [{ approver_id:3, status:'Pending', is_active:true }];
  expect(buildAvailableActions(actor,request,approvals,[])).toContain('scm_reject_request');
  expect(buildAvailableActions(actor,{ ...request,institute_id:8 },approvals,[])).not.toContain('scm_reject_request');
  expect(buildAvailableActions({ ...actor,role:'HOD' },request,approvals,[])).not.toContain('scm_reject_request');
  expect(buildAvailableActions(actor,{ ...request,status:'Approved' },approvals,[])).not.toContain('scm_reject_request');
  expect(buildAvailableActions(actor,request,[{ ...approvals[0],is_superseded:true }],[])).not.toContain('scm_reject_request');
});
test('rejected workspace shows stopped status, keeps history actions and offers no execution actions', () => {
  const request = { id:208, institute_id:7, status:'Rejected' };
  const approvals = [{ status:'Approved' }, { status:'Superseded',is_active:false }];
  const summary = buildRequestSummary(request,approvals,[{ remaining_quantity:1 }]);
  expect(summary).toMatchObject({ approval_status:'Rejected',procurement_status:'Rejected',current_bottleneck:'Request rejected' });
  const actions = buildAvailableActions(actor,request,approvals,[]);
  expect(actions).toEqual(expect.arrayContaining(['add_note','export_pdf']));
  expect(actions).not.toEqual(expect.arrayContaining(['approve_request']));
  expect(actions).not.toContain('register_procurement_entry');
  expect(actions).not.toContain('scm_reject_request');
});

test('opted-in warehouse keeper gets item actions on their approved stock request', () => {
  const permission = 'procurement.update-own-stock-requests';
  const keeper = { id: 7, institute_id: 1, role: 'warehouse_keeper', hasPermission: code => code === permission };
  const request = { requester_id: 7, institute_id: 1, request_type: 'Stock', status: 'Approved', has_pending_approvals: false };
  const actions = buildAvailableActions(keeper, request, [], [{ procurement_status: 'completed' }]);

  expect(actions).toEqual(expect.arrayContaining(['register_procurement_entry', 'mark_item_unable_to_procure']));
  for (const action of ['approve_request', 'assign_procurement', 'generate_rfq', 'create_po', 'mark_request_completed', 'decide_procurement_overage']) {
    expect(actions).not.toContain(action);
  }
  expect(buildAvailableActions(keeper, { ...request, requester_id: 9 }, [], [])).not.toContain('register_procurement_entry');
  expect(buildAvailableActions(keeper, { ...request, has_pending_approvals: true }, [], [])).not.toContain('register_procurement_entry');
  expect(buildAvailableActions({ ...keeper, hasPermission: () => false }, request, [], [])).not.toContain('register_procurement_entry');
});

test('reports why a warehouse keeper cannot register own-stock procurement', () => {
  const { ownStockProcurementBlock } = require('../services/ownStockProcurementPolicy');
  const keeper = { id: 7, institute_id: 1, role: 'warehouse_keeper', hasPermission: code => code === 'procurement.update-own-stock-requests' };
  const request = { requester_id: 7, institute_id: 1, request_type: 'Stock', status: 'ready_for_procurement', has_pending_approvals: false };

  expect(buildAvailableActions(keeper, request, [], [])).toContain('register_procurement_entry');
  expect(ownStockProcurementBlock(keeper, request)).toBeNull();
  expect(ownStockProcurementBlock(keeper, { ...request, requester_id: 8 })).toBe('requester_mismatch');
  expect(ownStockProcurementBlock(keeper, { ...request, request_type: 'Non-Stock' })).toBe('stock_only');
  expect(ownStockProcurementBlock(keeper, { ...request, institute_id: 2 })).toBe('institute_mismatch');
  expect(ownStockProcurementBlock(keeper, { ...request, has_pending_approvals: true })).toBe('approval_pending');
  expect(ownStockProcurementBlock(keeper, { ...request, status: 'Completed' })).toBe('status_ineligible');
  expect(ownStockProcurementBlock({ ...keeper, hasPermission: () => false }, request)).toBe('permission_required');
});

test('offers early stock registration to a permitted current warehouse approver', () => {
  const manager = { id: 7, institute_id: 1, role: 'WarehouseManager', hasPermission: code => code === 'procurement.register-before-final-approval' };
  const request = { requester_id: 9, institute_id: 1, request_type: 'Stock', status: 'Submitted', has_pending_approvals: true };
  const approvals = [{ approver_id: 7, is_active: true, status: 'Pending' }];
  const actions = buildAvailableActions(manager, request, approvals, []);
  expect(actions).toContain('register_procurement_entry');
  expect(actions).not.toContain('mark_item_unable_to_procure');
  expect(actions).not.toContain('mark_request_completed');
  expect(buildAvailableActions(manager, request, [{ ...approvals[0], is_superseded: true }], [])).not.toContain('register_procurement_entry');
  expect(buildAvailableActions(manager, { ...request, institute_id: 2 }, approvals, [])).not.toContain('register_procurement_entry');
  expect(buildAvailableActions({ ...manager, hasPermission: () => false }, request, approvals, [])).not.toContain('register_procurement_entry');
});
