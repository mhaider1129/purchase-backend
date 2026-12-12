jest.mock('../config/db', () => ({
  connect: jest.fn(),
  query: jest.fn(),
}));

jest.mock('../utils/ensureRequestedItemFinancialsTable', () => ({
  ensureRequestedItemFinancialsTable: jest.fn().mockResolvedValue(undefined),
}));

const pool = require('../config/db');
const { addProcurementItemEvent, decideProcurementOverage } = require('../controllers/requests/procurementItemEventsController');
const fs = require('fs');
const path = require('path');

const buildResponse = () => {
  const res = { status: jest.fn(), json: jest.fn() };
  res.status.mockReturnValue(res);
  return res;
};

const buildRequest = (body = {}, user = {}) => ({
  params: { requestId: '10', itemId: '20' },
  body: { unit_cost: 5, ...body },
  user: {
    id: 7,
    role: 'ProcurementSpecialist',
    hasPermission: jest.fn(() => false),
    ...user,
  },
});

const buildClient = ({ itemOverrides = {}, requestOverrides = {}, allFully = false, identityPolicy } = {}) => {
  const client = { query: jest.fn(), release: jest.fn() };
  const state = {
    item: {
      id: 20,
      request_id: 10,
      item_name: 'Gloves',
      request_mode:'generic_item',generic_item_id:4,catalog_status:'catalogued',
      quantity: 100,
      purchased_quantity: 0,
      unit_cost: 5,
      total_cost: 0,
      procurement_status: 'pending',
      assigned_to: null,
      ...itemOverrides,
    },
    request: { id: 10, status: 'Approved', assigned_to: 7, ...requestOverrides },
  };

  client.query.mockImplementation(async (sql, params) => {
    if (sql.includes('technical_review_available')) return { rows: [{technical_review_available:false}] };
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return {};
    if(sql==='SELECT status FROM requests WHERE id=$1 FOR UPDATE')return {rows:[state.request]};
    if (/SELECT r\.id, r\.status, r\.assigned_to, r\.request_type/.test(sql)) {
      return { rowCount: 1, rows: [state.request] };
    }
    if (/FROM public\.requested_items ri\s+JOIN requests r/.test(sql)) {
      return { rowCount: 1, rows: [{ ...state.item, request_assigned_to: state.request.assigned_to }] };
    }
    if (/SELECT id, name FROM suppliers/.test(sql)) return { rowCount: 1, rows: [{ id: params[0], name: 'ABC Supplier' }] };
    if (/INSERT INTO public\.procurement_item_events/.test(sql)) {
      return {
        rowCount: 1,
        rows: [{
          id: 1,
          request_id: params[0],
          requested_item_id: params[1],
          procurement_user_id: params[2],
          event_quantity: params[3],
          previous_purchased_quantity: params[4],
          new_purchased_quantity: params[5],
          remaining_quantity: params[6],
          unit_cost: params[7],
          total_cost: params[8],
          supplier_id: params[9],
          supplier_name: params[10],
        }],
      };
    }
    if (/UPDATE public\.requested_items/.test(sql)) {
      state.item = {
        ...state.item,
        purchased_quantity: params[0],
        unit_cost: params[1] ?? state.item.unit_cost,
        total_cost: params[2] ?? state.item.total_cost,
        procurement_status: params[3],
      };
      return { rowCount: 1, rows: [state.item] };
    }
    if (/INSERT INTO public\.requested_item_financials/.test(sql)) return {};
    if (/INSERT INTO request_logs/.test(sql)) return {};
    if (/COUNT\(\*\)::int AS total_items/.test(sql)) {
      return {
        rows: [{
          total_items: 1,
          fully_procured_items: allFully ? 1 : (state.item.purchased_quantity >= state.item.quantity ? 1 : 0),
          started_items: state.item.purchased_quantity > 0 ? 1 : 0,
        }],
      };
    }
    if (/UPDATE requests/.test(sql)) return {};
    if (sql.includes("to_regclass('public.procurement_identity_policy')")) return { rows: [{ available: identityPolicy !== undefined }] };
    if (sql.includes('SELECT enforce_item_identity')) return { rows: [{ enforce_item_identity: identityPolicy, reason: 'Catalog setup' }] };
    if (sql.includes('INSERT INTO item_master_audit_events')) return {};
      throw new Error(`Unexpected SQL: ${sql}`);
  });
  return client;
};

describe('procurement item events', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each([
    [{}, 201],
    [{ status: 'fully_approved' }, 201],
    [{ status: 'ready_for_procurement' }, 201],
    [{ requester_id: 8 }, 403],
    [{ institute_id: 9 }, 403],
    [{ request_type: 'Non-Stock' }, 403],
    [{ status: 'Submitted' }, 403],
    [{ has_pending_approvals: true }, 403],
  ])('scopes warehouse keeper procurement registration (%j)', async (overrides, expectedStatus) => {
    const client = buildClient({ requestOverrides: {
      assigned_to: 81,
      request_type: 'Stock',
      requester_id: 7,
      institute_id: 1,
      has_pending_approvals: false,
      ...overrides,
    } });
    pool.connect.mockResolvedValue(client);
    const res = buildResponse();
    const next = jest.fn();
    const user = {
      role: 'warehouse_keeper',
      institute_id: 1,
      hasPermission: code => code === 'procurement.update-own-stock-requests',
    };

    await addProcurementItemEvent(buildRequest({ event_quantity: 2 }, user), res, next);

    if (expectedStatus === 201) {
      expect(res.status).toHaveBeenCalledWith(201);
      expect(client.query).toHaveBeenCalledWith('COMMIT');
    } else {
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: expectedStatus }));
      expect(client.query).toHaveBeenCalledWith('ROLLBACK');
      expect(res.status).not.toHaveBeenCalled();
    }
  });

  it.each([
    [{}, true, 201],
    [{}, false, 403],
    [{ institute_id: 2 }, true, 403],
    [{ is_active_procurement_approver: false }, true, 403],
    [{ has_active_pending_approval: false }, true, 403],
    [{ request_type: 'Non-Stock' }, true, 403],
  ])('checks early registration and keeps approval pending (%j, grant %s)', async (overrides, grant, status) => {
    const client = buildClient({
      requestOverrides: {
        status: 'Submitted', request_type: 'Stock', institute_id: 1, requester_id: 99,
        assigned_to: null, has_pending_approvals: true, has_active_pending_approval: true,
        is_active_procurement_approver: true, ...overrides,
      },
      itemOverrides: { approval_status: 'Pending' },
    });
    pool.connect.mockResolvedValue(client);
    const res = buildResponse();
    const next = jest.fn();
    const req = buildRequest({ event_quantity: 2 }, {
      role: 'WarehouseManager', institute_id: 1,
      hasPermission: code => grant && code === 'procurement.register-before-final-approval',
    });

    await addProcurementItemEvent(req, res, next);

    expect(client.query.mock.calls.some(([sql]) => /^UPDATE requests/.test(sql))).toBe(false);
    if (status === 201) {
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ request_procurement_status: 'Submitted' }));
      expect(client.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO request_logs'),
        expect.arrayContaining([expect.stringContaining('before final approval')]));
    } else {
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: status }));
      expect(client.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO public.procurement_item_events'))).toBe(false);
    }
  });

  it.each([false, true, undefined])('legacy approved-exception procurement respects saved enforcement %s', async (identityPolicy) => {
    const client = buildClient({ identityPolicy, itemOverrides: {
      item_name: 'Hook', request_mode: 'approved_free_text_exception', catalog_status: 'approved_exception',
      stocking_policy: 'non_stock', generic_item_id: null, preferred_product_id: null, mandatory_product_id: null,
      approval_status: 'Approved', restriction_justification: null,
    } });
    pool.connect.mockResolvedValue(client);
    const res = buildResponse();
    const next = jest.fn();
    await addProcurementItemEvent(buildRequest({ event_quantity: 1, unit_cost: 5 }), res, next);
    if (identityPolicy === false) {
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(201);
      expect(client.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO item_master_audit_events'), expect.arrayContaining(['procurement.compatibility_used']));
    } else {
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409, code: 'ITEM_IDENTITY_RESOLUTION_REQUIRED' }));
      expect(res.json).not.toHaveBeenCalled();
      expect(client.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO public.procurement_item_events'))).toBe(false);
      expect(client.query).toHaveBeenCalledWith('ROLLBACK');
    }
  });

  it('adds the first procurement event and updates the item to Partially Procured', async () => {
    const client = buildClient();
    pool.connect.mockResolvedValue(client);
    const req = buildRequest({ event_quantity: 60, unit_cost: 5 });
    const res = buildResponse();
    const next = jest.fn();

    await addProcurementItemEvent(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining('FOR UPDATE OF ri'), [20, 10]);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      event: expect.objectContaining({
        event_quantity: 60,
        previous_purchased_quantity: 0,
        new_purchased_quantity: 60,
        remaining_quantity: 40,
      }),
      item: expect.objectContaining({
        purchased_quantity: 60,
        procurement_status: 'partially_procured',
      }),
    }));
    expect(client.query).toHaveBeenCalledWith('COMMIT');
  });

  it('adds the second procurement event and updates the item to Fully Procured', async () => {
    const client = buildClient({ itemOverrides: { purchased_quantity: 60, procurement_status: 'partially_procured' }, allFully: true });
    pool.connect.mockResolvedValue(client);
    const req = buildRequest({ event_quantity: 40, unit_cost: 5 });
    const res = buildResponse();
    const next = jest.fn();

    await addProcurementItemEvent(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      event: expect.objectContaining({
        event_quantity: 40,
        previous_purchased_quantity: 60,
        new_purchased_quantity: 100,
        remaining_quantity: 0,
      }),
      item: expect.objectContaining({
        purchased_quantity: 100,
        procurement_status: 'purchased',
      }),
      request_procurement_status: 'Fully Procured',
    }));
  });

  it('converts purchased packages into requested units and normalizes unit cost', async () => {
    const client = buildClient({ itemOverrides: { item_name: 'Tablets', quantity: 1000, unit_of_measure: 'Tablet', unit_cost: null } });
    pool.connect.mockResolvedValue(client);
    const req = buildRequest({ procurement_quantity: 10, procurement_unit_of_measure: 'Box', units_per_package: 100, unit_cost: 50000 });
    const res = buildResponse();
    const next = jest.fn();

    await addProcurementItemEvent(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      event: expect.objectContaining({ event_quantity: 1000, unit_cost: 500, total_cost: 500000 }),
      item: expect.objectContaining({ purchased_quantity: 1000, unit_cost: 500, total_cost: 500000 }),
    }));
  });

  it('submits an event quantity greater than remaining quantity for SCM approval', async () => {
    const client = buildClient({ itemOverrides: { purchased_quantity: 60, procurement_status: 'partially_procured' } });
    pool.connect.mockResolvedValue(client);
    const req = buildRequest({ event_quantity: 41, procurement_note: 'Supplier carton cannot be split' });
    const res = buildResponse();
    const next = jest.fn();

    await addProcurementItemEvent(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(202);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ requires_scm_approval: true }));
    expect(client.query).toHaveBeenCalledWith('COMMIT');
    expect(client.query).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE public.requested_items'), expect.anything());
  });

  it('requires a justification for an over-quantity request', async () => {
    const client = buildClient({ itemOverrides: { purchased_quantity: 60, procurement_status: 'partially_procured' } });
    pool.connect.mockResolvedValue(client);
    const req = buildRequest({ event_quantity: 41 });
    const res = buildResponse();
    const next = jest.fn();

    await addProcurementItemEvent(req, res, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400 }));
    expect(next.mock.calls[0][0].message).toContain('justification note');
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
  });

  it('allows a fully procured item to request an additional approved overage', async () => {
    const client = buildClient({ itemOverrides: { purchased_quantity: 100, procurement_status: 'purchased' } });
    pool.connect.mockResolvedValue(client);
    const req = buildRequest({ event_quantity: 1, procurement_note: 'Minimum order quantity' });
    const res = buildResponse();
    const next = jest.fn();

    await addProcurementItemEvent(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(202);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ requires_scm_approval: true }));
  });

  it('blocks procurement for an item rejected during approval even when its procurement status is pending', async () => {
    const client = buildClient({ itemOverrides: { approval_status: 'Rejected', procurement_status: 'pending' } });
    pool.connect.mockResolvedValue(client);
    const req = buildRequest({ event_quantity: 1 });
    const res = buildResponse();
    const next = jest.fn();

    await addProcurementItemEvent(req, res, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({
      statusCode: 400,
      message: 'Cannot register procurement for a rejected item',
    }));
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(res.status).not.toHaveBeenCalled();
  });

  it('rolls back an unresolved warehouse procurement bridge instead of silently approving it', async () => {
    const client = buildClient({ requestOverrides: { request_type: 'Warehouse Supply' } });
    const state = {
      item: {
        id: 88,
        request_id: 10,
        item_name: 'Gloves',
        quantity: 100,
        purchased_quantity: 0,
        unit_cost: null,
        total_cost: null,
        procurement_status: 'pending',
        assigned_to: null,
      },
    };

    client.query.mockImplementation(async (sql, params) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return {};
      if (/SELECT r\.id, r\.status, r\.assigned_to, r\.request_type/.test(sql)) {
        return { rowCount: 1, rows: [{ id: 10, status: 'Approved', assigned_to: 7, request_type: 'Warehouse Supply' }] };
      }
      if (/FROM public\.requested_items ri\s+JOIN requests r/.test(sql)) {
        return { rowCount: 0, rows: [] };
      }
      if (/FROM public\.warehouse_supply_items/.test(sql)) {
        return { rowCount: 1, rows: [{ id: 20, request_id: 10, requested_item_id: null, item_name: 'Gloves', quantity: 100 }] };
      }
      if (/INSERT INTO public\.requested_items/.test(sql)) {
        return { rowCount: 1, rows: [{ ...state.item, request_assigned_to: 7 }] };
      }
      if (/UPDATE public\.warehouse_supply_items/.test(sql)) return {};
      if (/INSERT INTO public\.procurement_item_events/.test(sql)) {
        return {
          rowCount: 1,
          rows: [{
            id: 1,
            request_id: params[0],
            requested_item_id: params[1],
            procurement_user_id: params[2],
            event_quantity: params[3],
            previous_purchased_quantity: params[4],
            new_purchased_quantity: params[5],
            remaining_quantity: params[6],
          }],
        };
      }
      if (/UPDATE public\.requested_items/.test(sql)) {
        state.item = {
          ...state.item,
          purchased_quantity: params[0],
          unit_cost: params[1] ?? state.item.unit_cost,
          total_cost: params[2] ?? state.item.total_cost,
          procurement_status: params[3],
        };
        return { rowCount: 1, rows: [{...state.item,request_mode:'free_text',catalog_status:'pending_mapping'}] };
      }
      if (/INSERT INTO request_logs/.test(sql)) return {};
      if (/COUNT\(\*\)::int AS total_items/.test(sql)) {
        return { rows: [{ total_items: 1, fully_procured_items: 0, started_items: 1 }] };
      }
      if (/UPDATE requests/.test(sql)) return {};
      if(sql.includes('procurement_identity_policy')) return {rows:[{available:false}]};
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    pool.connect.mockResolvedValue(client);
    const req = buildRequest({ event_quantity: 1 });
    const res = buildResponse();
    const next = jest.fn();

    await addProcurementItemEvent(req, res, next);

    expect(next).toHaveBeenCalledWith(expect.objectContaining({code:'ITEM_IDENTITY_RESOLUTION_REQUIRED'}));
    const [sql,values]=client.query.mock.calls.find(([sql])=>sql.includes('INSERT INTO public.requested_items'));
    const columns=sql.match(/\(request_id,([^)]*)\)/)[1].split(',');
    expect(values[1+columns.indexOf('request_mode')]).toBe('free_text');
    expect(values[1+columns.indexOf('catalog_status')]).toBe('pending_mapping');
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(client.query.mock.calls.some(([sql])=>/INSERT INTO public\.procurement_item_events/.test(sql))).toBe(false);
  });

  it('preserves old purchased_quantity as the starting point when no events exist', async () => {
    const client = buildClient({ itemOverrides: { purchased_quantity: 25, procurement_status: 'pending' } });
    pool.connect.mockResolvedValue(client);
    const req = buildRequest({ event_quantity: 10 });
    const res = buildResponse();
    const next = jest.fn();

    await addProcurementItemEvent(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      event: expect.objectContaining({
        previous_purchased_quantity: 25,
        new_purchased_quantity: 35,
        remaining_quantity: 65,
      }),
      item: expect.objectContaining({
        purchased_quantity: 35,
        procurement_status: 'partially_procured',
      }),
    }));
  });

  it('approves an over-quantity event and records the decision audit details', async () => {
    const client = { query: jest.fn(), release: jest.fn() };
    client.query.mockImplementation(async (sql, params) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return {};
      if(sql==='SELECT status FROM requests WHERE id=$1 FOR UPDATE')return {rows:[{status:'Partially Procured'}]};
      if (/FROM information_schema\.columns/.test(sql)) return { rows: [
        { column_name: 'overage_decided_by' },
        { column_name: 'overage_decided_at' },
        { column_name: 'overage_decision_note' },
      ] };
      if (/FROM public\.procurement_item_events pie/.test(sql)) {
        return { rowCount: 1, rows: [{
          id: 31, request_id: 10, requested_item_id: 20, item_name: 'Gloves',
          event_quantity: 3, purchased_quantity: 100, unit_cost: '310000.00',
          current_unit_cost: 5, current_total_cost: 500, overage_approval_status: 'pending',
        }] };
      }
      if (/UPDATE public\.requested_items/.test(sql)) {
        return { rowCount: 1, rows: [{ id: 20, purchased_quantity: params[0], total_cost: params[2] }] };
      }
      if (/UPDATE public\.procurement_item_events/.test(sql)) return { rowCount: 1 };
      if (/COUNT\(\*\)::int AS total_items/.test(sql)) {
        return { rows: [{ total_items: 1, fully_procured_items: 1, started_items: 1 }] };
      }
      if (/UPDATE requests/.test(sql) || /INSERT INTO request_logs/.test(sql)) return { rowCount: 1 };
      if(sql.includes('procurement_identity_policy')) return {rows:[{available:false}]};
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    pool.connect.mockResolvedValue(client);
    const req = buildRequest({ decision: 'approved', decision_note: 'MOQ accepted' }, { role: 'SCM' });
    req.params.eventId = '31';
    const res = buildResponse();
    const next = jest.fn();

    await decideProcurementOverage(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining('overage_decided_by = $3'), [100, 103, 7, 'MOQ accepted', 31]);
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining('unit_cost = COALESCE($2::numeric, unit_cost)'), [103, '310000.00', 31930000, 7, 20]);
    expect(client.query).toHaveBeenCalledWith('COMMIT');
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ message: 'Over-quantity request approved.' }));
  });

  it('decides a pending overage when legacy tables lack decision metadata columns', async () => {
    const client = { query: jest.fn(), release: jest.fn() };
    client.query.mockImplementation(async (sql, params) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return {};
      if(sql==='SELECT status FROM requests WHERE id=$1 FOR UPDATE')return {rows:[{status:'Partially Procured'}]};
      if (/FROM information_schema\.columns/.test(sql)) return { rows: [] };
      if (/FROM public\.procurement_item_events pie/.test(sql)) return { rowCount: 1, rows: [{
        id: 32, request_id: 10, requested_item_id: 20, item_name: 'Gloves', event_quantity: 3,
        purchased_quantity: 100, overage_approval_status: 'pending',
      }] };
      if (/UPDATE public\.procurement_item_events/.test(sql)) return { rowCount: 1 };
      if (/INSERT INTO request_logs/.test(sql)) return { rowCount: 1 };
      if(sql.includes('procurement_identity_policy')) return {rows:[{available:false}]};
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    pool.connect.mockResolvedValue(client);
    const req = buildRequest({ decision: 'rejected' }, { role: 'SCM' });
    req.params.eventId = '32';
    const res = buildResponse();
    const next = jest.fn();

    await decideProcurementOverage(req, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(client.query).toHaveBeenCalledWith(
      expect.stringMatching(/overage_approval_status = 'rejected' WHERE id = \$1/),
      [32]
    );
    expect(client.query).toHaveBeenCalledWith('COMMIT');
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ message: 'Over-quantity request rejected.' }));
    const logCall = client.query.mock.calls.find(([sql]) => /INSERT INTO request_logs/.test(sql));
    expect(logCall[1][1]).toBe('Procurement Overage Rejected');
  });

  it('ships the decision audit columns required by the overage endpoint', () => {
    const migration = fs.readFileSync(
      path.join(__dirname, '../sql/migrations/20261003_procurement_event_overage_decisions.sql'),
      'utf8'
    );

    expect(migration).toContain('ADD COLUMN IF NOT EXISTS overage_decided_by INTEGER');
    expect(migration).toContain('ADD COLUMN IF NOT EXISTS overage_decided_at TIMESTAMP');
    expect(migration).toContain('ADD COLUMN IF NOT EXISTS overage_decision_note TEXT');
    expect(migration).toContain('procurement_item_events_overage_decided_by_fkey');
  });
});

describe('overage decision transaction safeguards', () => {
  const setup = ({ columns = [], auditFailure = false, requestStatus = 'Partially Procured' } = {}) => {
    let status = 'pending';
    const client = { release: jest.fn(), query: jest.fn(async (sql, params) => {
      if (['BEGIN', 'COMMIT', 'ROLLBACK'].includes(sql)) return {};
      if(sql==='SELECT status FROM requests WHERE id=$1 FOR UPDATE')return {rows:[{status:requestStatus}]};
      if (sql.includes('information_schema.columns')) return { rows: columns.map(column_name => ({ column_name })) };
      if (sql.includes('FROM public.procurement_item_events pie')) return { rowCount: 1, rows: [{ id: 31, requested_item_id: 20, item_name: 'Gloves', event_quantity: 3, purchased_quantity: 100, unit_cost: '310000.00', overage_approval_status: status }] };
      if (sql.startsWith('UPDATE public.requested_items')) return { rows: [{ id: 20, purchased_quantity: params[0] }] };
      if (sql.startsWith('UPDATE public.procurement_item_events')) { status = sql.includes("'approved'") ? 'approved' : 'rejected'; return { rowCount: 1 }; }
      if (sql.includes('COUNT(*)::int AS total_items')) return { rows: [{ total_items: 1, fully_procured_items: 1, started_items: 1 }] };
      if (sql.startsWith('UPDATE requests')) return {};
      if (sql.includes('INSERT INTO request_logs')) { if (auditFailure) throw new Error('audit write failed'); return {}; }
      throw new Error(`Unexpected SQL: ${sql}`);
    }) };
    pool.connect.mockResolvedValue(client);
    const req = buildRequest({ decision: 'approved' }, { role: 'SCM' });
    req.params.eventId = '31';
    return { client, req };
  };
  beforeEach(() => jest.clearAllMocks());
  it('cannot approve an old overage after exception closure',async()=>{
    const {client,req}=setup({requestStatus:'Closed'}),next=jest.fn();
    await decideProcurementOverage(req,buildResponse(),next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({statusCode:409}));
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(client.query.mock.calls.some(([sql])=>sql.startsWith('UPDATE public.requested_items'))).toBe(false);
  });

  it.each([[[]], [['overage_decided_by']]])('approves decimal-string costs with absent or partial metadata: %j', async columns => {
    const { client, req } = setup({ columns });
    const next = jest.fn();
    await decideProcurementOverage(req, buildResponse(), next);
    expect(next).not.toHaveBeenCalled();
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining('unit_cost = COALESCE($2::numeric, unit_cost)'), [103, '310000.00', 31930000, 7, 20]);
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining("overage_approval_status = 'approved' WHERE id = $3"), [100, 103, 31]);
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO request_logs'), expect.arrayContaining(['Procurement Overage Approved', 7]));
    expect(client.query).toHaveBeenCalledWith('COMMIT');
  });
  it('does not apply an approved event twice', async () => {
    const { client, req } = setup();
    await decideProcurementOverage(req, buildResponse(), jest.fn());
    const next = jest.fn();
    await decideProcurementOverage(req, buildResponse(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 409 }));
    expect(client.query.mock.calls.filter(([sql]) => sql.startsWith('UPDATE public.requested_items'))).toHaveLength(1);
    expect(client.query).toHaveBeenLastCalledWith('ROLLBACK');
  });
  it('rejects without changing quantities or costs', async () => {
    const { client, req } = setup(); req.body.decision = 'rejected';
    const next = jest.fn();
    await decideProcurementOverage(req, buildResponse(), next);
    expect(next).not.toHaveBeenCalled();
    expect(client.query.mock.calls.some(([sql]) => sql.startsWith('UPDATE public.requested_items'))).toBe(false);
    expect(client.query).toHaveBeenCalledWith('COMMIT');
  });
  it('rolls back approval when its audit write fails', async () => {
    const { client, req } = setup({ auditFailure: true });
    const next = jest.fn();
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    try { await decideProcurementOverage(req, buildResponse(), next); } finally { log.mockRestore(); }
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 500 }));
    expect(client.query).toHaveBeenLastCalledWith('ROLLBACK');
    expect(client.query).not.toHaveBeenCalledWith('COMMIT');
    expect(client.release).toHaveBeenCalled();
  });
  it('refuses unauthorized decisions before connecting to the database', async () => {
    const req = buildRequest({ decision: 'approved' }); req.params.eventId = '31';
    const next = jest.fn();
    await decideProcurementOverage(req, buildResponse(), next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 403 }));
    expect(pool.connect).not.toHaveBeenCalled();
  });
});

test('stock-resolved items reject new procurement without inserting a purchase event', async () => {
  const client=buildClient({itemOverrides:{is_available_in_stock:true}});
  pool.connect.mockResolvedValue(client);
  const next=jest.fn();
  await addProcurementItemEvent(buildRequest({event_quantity:1,unit_cost:5}),buildResponse(),next);
  expect(next).toHaveBeenCalledWith(expect.objectContaining({statusCode:409,message:expect.stringContaining('available in stock')}));
  expect(client.query.mock.calls.some(([sql])=>sql.includes('INSERT INTO public.procurement_item_events'))).toBe(false);
  expect(client.query).toHaveBeenCalledWith('ROLLBACK');
});


it.each([undefined, null, '', '  '])('requires an explicit unit cost before acquiring a database connection (%s)', async (cost) => {
  const next = jest.fn();
  pool.connect.mockClear();
  await addProcurementItemEvent(buildRequest({ event_quantity: 1, unit_cost: cost }), buildResponse(), next);
  expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400, message: 'unit_cost is required to record procurement' }));
  expect(pool.connect).not.toHaveBeenCalled();
});
