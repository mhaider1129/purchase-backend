//controllers/requestedItemsController.js
const { hasOwnStockPermission, canUpdateOwnStockRequest, pendingApprovalSql } = require('../services/ownStockProcurementPolicy');
const { stockItemSql } = require('../services/requestFulfillmentSql');
const pool = require('../config/db');
const createHttpError = require('../utils/httpError');
const { ensureWarehouseSupplyTables } = require('../utils/ensureWarehouseSupplyTables');
const ensureRequestedItemPoIssuanceColumn = require('../utils/ensureRequestedItemPoIssuanceColumn');
const { ensureRequestedItemFinancialsTable } = require('../utils/ensureRequestedItemFinancialsTable');
const { createNotifications } = require('../utils/notificationService');
const { insertRequestedItem } = require('../services/requestedItemWriteService');
const { assertReadyForCommand } = require('../services/procurementIdentityPolicyService');

const parseOptionalNumber = (value, fieldLabel) => {
  if (value === undefined || value === null || value === '') {
    return null;
  }

  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) {
    throw createHttpError(400, `${fieldLabel} must be a non-negative number`);
  }

  return numeric;
};

const parseOptionalInteger = (value, fieldLabel) => {
  if (value === undefined || value === null || value === '') {
    return null;
  }

  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw createHttpError(400, `${fieldLabel} must be a positive integer`);
  }

  return numeric;
};

const fetchRequestBaseline = async (client, requestId) => {
  const { rows } = await client.query(
    `SELECT estimated_cost FROM requests WHERE id = $1 LIMIT 1`,
    [requestId]
  );

  const estimated = rows[0]?.estimated_cost;
  const numericEstimated = Number(estimated);
  return Number.isFinite(numericEstimated) ? numericEstimated : null;
};

const fetchContractSnapshot = async (client, contractId, requestId) => {
  if (!contractId) {
    return { contractId: null, contractValue: null };
  }

  const parsedId = parseOptionalInteger(contractId, 'contract_id');
  const { rows } = await client.query(
    `SELECT c.contract_value FROM contracts c JOIN requests r ON r.id=$2 WHERE c.id=$1 AND ${require('../services/contractAuthorizationService').ownership('c')} AND ${require('../services/contractAuthorizationService').ownerSql('c')}=r.institute_id LIMIT 1 FOR SHARE OF c`,
    [parsedId,requestId]
  );

  if (rows.length === 0) {
    throw createHttpError(404, `Contract #${parsedId} was not found`);
  }

  const numericValue = rows[0]?.contract_value;
  return {
    contractId: parsedId,
    contractValue: numericValue === null || numericValue === undefined ? null : Number(numericValue),
  };
};

const assertProcurementAssignmentAccess = (req, assignedTo, actionLabel = 'update this request item') => {
  const isScmOverrideUser = req.user.hasPermission('requests.manage');
  if (isScmOverrideUser) {
    return;
  }

  if (!assignedTo) {
    throw createHttpError(409, 'This request has not been assigned to procurement yet');
  }

  if (Number(assignedTo) !== Number(req.user.id)) {
    throw createHttpError(
      403,
      `Only the assigned procurement user can ${actionLabel}. SCM can override via reassignment when needed.`
    );
  }
};

const upsertItemFinancials = async (client, item, updates, userId) => {
  await ensureRequestedItemFinancialsTable(client);

  const requestBaseline =
    updates.savings_baseline !== undefined
      ? updates.savings_baseline
      : await fetchRequestBaseline(client, item.request_id);

  const { contractId, contractValue } = await fetchContractSnapshot(
    client,
    updates.contract_id,
    item.request_id
  );

  const params = [
    item.id,
    item.request_id,
    updates.po_number || null,
    updates.invoice_number || null,
    updates.committed_cost ?? null,
    updates.paid_cost ?? null,
    updates.currency || null,
    updates.savings_driver || null,
    updates.savings_notes || null,
    requestBaseline,
    contractId,
    updates.contract_value_snapshot ?? contractValue,
    userId || null,
  ];

  await client.query(
    `INSERT INTO public.requested_item_financials (
       requested_item_id,
       request_id,
       po_number,
       invoice_number,
       committed_cost,
       paid_cost,
       currency,
       savings_driver,
       savings_notes,
       savings_baseline,
       contract_id,
       contract_value_snapshot,
       created_by
     )
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (requested_item_id) DO UPDATE SET
       po_number = COALESCE(EXCLUDED.po_number, requested_item_financials.po_number),
       invoice_number = COALESCE(EXCLUDED.invoice_number, requested_item_financials.invoice_number),
       committed_cost = COALESCE(EXCLUDED.committed_cost, requested_item_financials.committed_cost),
       paid_cost = COALESCE(EXCLUDED.paid_cost, requested_item_financials.paid_cost),
       currency = COALESCE(EXCLUDED.currency, requested_item_financials.currency),
       savings_driver = COALESCE(EXCLUDED.savings_driver, requested_item_financials.savings_driver),
       savings_notes = COALESCE(EXCLUDED.savings_notes, requested_item_financials.savings_notes),
       savings_baseline = COALESCE(EXCLUDED.savings_baseline, requested_item_financials.savings_baseline),
       contract_id = COALESCE(EXCLUDED.contract_id, requested_item_financials.contract_id),
       contract_value_snapshot = COALESCE(EXCLUDED.contract_value_snapshot, requested_item_financials.contract_value_snapshot),
       updated_at = now(),
       created_by = COALESCE(requested_item_financials.created_by, EXCLUDED.created_by)`
    ,
    params
  );
};


// 📦 Add multiple items to a request
const addRequestedItems = async (req, res, next) => {
  const { request_id, items } = req.body;
  const { id: user_id } = req.user;

  if (!request_id || !Array.isArray(items) || items.length === 0) {
    return next(createHttpError(400, 'Invalid input: request_id and items are required'));
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await ensureRequestedItemFinancialsTable(client);
    const insertedItems = [];

    const typeRes = await client.query('SELECT request_type,status FROM requests WHERE id = $1 FOR UPDATE', [request_id]);
    if(String(typeRes.rows[0]?.status || '').trim().toLowerCase()==='closed') throw createHttpError(409,'This request is closed and item decisions are final');
    const reqType = typeRes.rows[0]?.request_type;
    if (!reqType) {
      await client.query('ROLLBACK');
      return next(createHttpError(404, 'Request not found'));
    }

    if (reqType === 'Warehouse Supply') {
      await ensureWarehouseSupplyTables(client);
    }

    for (const item of items) {
      const { item_name, quantity } = item;
      if (!item_name || !quantity || quantity <= 0) {
        throw createHttpError(400, 'Each item requires a name and positive quantity');
      }

      if (reqType === 'Warehouse Supply') {
        const result = await client.query(
          `INSERT INTO warehouse_supply_items (request_id, requested_item_id, item_name, quantity)
           VALUES ($1, NULL, $2, $3)
           RETURNING *`,
          [request_id, item_name, quantity]
        );
        insertedItems.push(result.rows[0]);
      } else {
        const saved = await insertRequestedItem(client, request_id, { ...item,
          total_cost: item.unit_cost != null ? Number(item.quantity) * Number(item.unit_cost) : null,
        }, req.user);
        insertedItems.push(saved);
      }
    }

    let newEstimatedCost = null;
    if (reqType !== 'Warehouse Supply') {
      const totalRes = await client.query(
        `SELECT COALESCE(SUM(quantity * unit_cost), 0) AS total FROM public.requested_items WHERE request_id = $1`,
        [request_id]
      );
      newEstimatedCost = parseFloat(totalRes.rows[0].total);

      await client.query(
        `UPDATE requests
         SET estimated_cost = $1, updated_at = CURRENT_TIMESTAMP
         WHERE id = $2`,
        [newEstimatedCost, request_id]
      );
    }
    
    await client.query(
      `INSERT INTO request_logs (request_id, action, actor_id, comments)
       VALUES ($1, 'Items Added', $2, $3)`,
      [request_id, user_id, `${insertedItems.length} items added`]
    );

    await client.query('COMMIT');

    res.status(201).json({
      message: '✅ Items added successfully',
      inserted_count: insertedItems.length,
      updated_estimated_cost: newEstimatedCost,
      insertedItems
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('❌ Failed to insert requested items:', err.message);
    next(err.statusCode ? err : createHttpError(500, 'Failed to add requested items'));
  } finally {
    client.release();
  }
};

// 💲 Update unit cost of a single item
const updateItemCost = async (req, res, next) => {
  const { id } = req.params;
  const item_id = id;
  const { unit_cost } = req.body;
  const { id: user_id } = req.user;

  const parsedUnitCost = Number(unit_cost);
  if (Number.isNaN(parsedUnitCost) || parsedUnitCost < 0) {
    return next(createHttpError(400, 'Valid unit cost is required and must be zero or greater'));
  }

  if (!req.user.hasPermission('procurement.update-cost')) {
    return next(createHttpError(403, 'You do not have permission to update this cost'));
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await ensureRequestedItemFinancialsTable(client);

    const itemRes = await client.query(
      `SELECT ri.*, r.assigned_to, r.estimated_cost AS request_estimated_cost
       FROM public.requested_items ri
       JOIN requests r ON ri.request_id = r.id
       WHERE ri.id = $1`,
      [item_id]
    );

    if (itemRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return next(createHttpError(404, 'Requested item not found'));
    }

    const item = itemRes.rows[0];
    assertProcurementAssignmentAccess(req, item.assigned_to, 'update cost on this request item');

    await client.query(
      `UPDATE public.requested_items
       SET unit_cost = $1::numeric,
           total_cost = quantity * $1::numeric
      WHERE id = $2`,
      [parsedUnitCost, item_id]
    );

    const requestedQty = Number(item.purchased_quantity ?? item.quantity ?? 0);
    const committedCost =
      Number.isFinite(requestedQty) && requestedQty >= 0
        ? Number((requestedQty * parsedUnitCost).toFixed(2))
        : null;

    await upsertItemFinancials(
      client,
      item,
      {
        committed_cost: committedCost,
        savings_baseline:
          item.request_estimated_cost !== undefined
            ? Number(item.request_estimated_cost)
            : null,
      },
      user_id
    );

    const totalRes = await client.query(
      `SELECT COALESCE(SUM(quantity * unit_cost), 0) AS total FROM public.requested_items WHERE request_id = $1`,
      [item.request_id]
    );

    const newTotal = parseFloat(totalRes.rows[0].total);

    await client.query(
      `UPDATE requests
       SET estimated_cost = $1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $2`,
      [newTotal, item.request_id]
    );

    await client.query(
      `INSERT INTO request_logs (request_id, action, actor_id, comments)
       VALUES ($1, 'Unit Cost Updated', $2, $3)`,
      [
        item.request_id,
        user_id,
        `Updated unit cost for '${item.item_name}' (ID: ${item_id}) to ${parsedUnitCost}`,
      ]
    );

    await client.query('COMMIT');

    res.json({
      message: '✅ Unit cost updated successfully',
      updated_estimated_cost: newTotal
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('❌ Failed to update item cost:', err.message);
    next(createHttpError(500, 'Failed to update item cost'));
  } finally {
    client.release();
  }
};

// 🆕 ✅ Update procurement status
const updateItemProcurementStatus = async (req, res, next) => {
  const { item_id } = req.params;
  const {
    procurement_status,
    procurement_comment,
    status,
    comment,
    po_issuance_method,
    invoice_number,
    paid_cost,
    committed_cost,
    currency,
    po_number,
    savings_driver,
    savings_notes,
    contract_id,
    contract_value_snapshot,
  } = req.body;
  const { id: user_id } = req.user;

  const statusAliases = {
    cancelled: 'canceled',
    unable_to_procure: 'not_procured',
    'partially procured': 'partially_procured',
    fully_procured: 'completed',
    'fully procured': 'completed',
  };
  const requestedProcurementStatus = procurement_status ?? status;
  const normalizedRequestedStatus = String(requestedProcurementStatus || '').trim().toLowerCase();
  const normalizedProcurementStatus = statusAliases[normalizedRequestedStatus] || normalizedRequestedStatus;
  const normalizedProcurementComment = procurement_comment ?? comment ?? null;
  const allowedStatuses = [
    'pending',
    'purchased',
    'partially_procured',
    'not_procured',
    'completed',
    'canceled',
  ];

  let parsedCommittedCost;
  let parsedPaidCost;
  let parsedContractId;
  let parsedContractSnapshot;
  try {
    parsedCommittedCost = parseOptionalNumber(committed_cost, 'committed_cost');
    parsedPaidCost = parseOptionalNumber(paid_cost, 'paid_cost');
    parsedContractId = parseOptionalInteger(contract_id, 'contract_id');
    parsedContractSnapshot = parseOptionalNumber(
      contract_value_snapshot,
      'contract_value_snapshot'
    );
  } catch (err) {
    return next(err);
  }

  const canUpdateProcurement = req.user.hasPermission('procurement.update-status');
  if (!canUpdateProcurement && !hasOwnStockPermission(req.user)) {
    return next(createHttpError(403, 'You do not have permission to update procurement status'));
  }

  if (!allowedStatuses.includes(normalizedProcurementStatus)) {
    return next(
      createHttpError(400, 'Invalid procurement status provided'),
    );
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    await ensureRequestedItemPoIssuanceColumn(client);
    await ensureRequestedItemFinancialsTable(client);

    const itemRes = await client.query(
      `SELECT ri.*, r.assigned_to, r.estimated_cost AS request_estimated_cost,
              r.request_type, r.initiated_by_technician_id, r.status AS request_status,
              r.requester_id, r.institute_id,
              ${pendingApprovalSql('r')} AS has_pending_approvals,
              ${stockItemSql('ri')} AS is_available_in_stock
         FROM public.requested_items ri
         JOIN requests r ON ri.request_id = r.id
        WHERE ri.id = $1 FOR UPDATE OF ri,r`,
      [item_id]
    );

    if (itemRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return next(createHttpError(404, 'Requested item not found'));
    }

    const item = itemRes.rows[0];
    const canUseStandardAccess = canUpdateProcurement &&
      (req.user.hasPermission('requests.manage') || (item.assigned_to && Number(item.assigned_to) === Number(user_id)));
    const useOwnStockAccess = !canUseStandardAccess && canUpdateOwnStockRequest(req.user, {
      ...item,
      status: item.request_status,
    });

    if (useOwnStockAccess) {
      if (item.is_available_in_stock || !['', 'approved'].includes(String(item.approval_status ?? '').trim().toLowerCase())) {
        throw createHttpError(409, 'Only approved items requiring procurement can be finalized');
      }
      if (!['completed', 'not_procured', 'canceled'].includes(normalizedProcurementStatus)) {
        throw createHttpError(400, 'Use a procurement entry to record quantities');
      }
      if (normalizedProcurementStatus === 'completed' && Number(item.purchased_quantity || 0) <= 0) {
        throw createHttpError(409, 'Record a procured quantity before closing this item as completed');
      }
      if ([po_issuance_method, invoice_number, paid_cost, committed_cost, currency, po_number,
        savings_driver, savings_notes, contract_id, contract_value_snapshot].some(value => value != null)) {
        throw createHttpError(403, 'This permission only allows item status and comment changes');
      }
    } else if (canUpdateProcurement) {
      assertProcurementAssignmentAccess(req, item.assigned_to, 'fulfill this order item');
    } else {
      throw createHttpError(403, 'You do not have permission to update procurement status for this request');
    }
    if (String(item.request_status || '').trim().toLowerCase() === 'rejected') throw createHttpError(409, 'This request has been rejected and procurement is stopped');
    if (String(item.request_status || '').trim().toLowerCase() === 'closed') throw createHttpError(409, 'This request is closed and item decisions are final');
    if (['purchased','partially_procured'].includes(normalizedProcurementStatus)) await assertReadyForCommand(client, item, req.user, 'register_procurement');

    const closesWithoutPurchase = ['not_procured', 'canceled'].includes(normalizedProcurementStatus);

    await client.query(
      `UPDATE public.requested_items
       SET procurement_status = $1,
           procurement_comment = $2,
           procurement_updated_by = $3,
           procurement_updated_at = CURRENT_TIMESTAMP,
           po_issuance_method = COALESCE($5, po_issuance_method),
           purchased_quantity = CASE
             WHEN $6 THEN COALESCE(purchased_quantity, 0)
             ELSE purchased_quantity
           END
       WHERE id = $4`,
      [
        normalizedProcurementStatus,
        normalizedProcurementComment,
        user_id,
        item_id,
        po_issuance_method || null,
        closesWithoutPurchase,
      ]
    );

    if (!useOwnStockAccess) {
      const requestedQty = Number(item.purchased_quantity ?? item.quantity ?? 0);
      const computedCommitted =
        parsedCommittedCost !== null && parsedCommittedCost !== undefined
          ? parsedCommittedCost
          : Number.isFinite(requestedQty) && item.unit_cost !== null && item.unit_cost !== undefined
            ? Number((requestedQty * Number(item.unit_cost)).toFixed(2))
            : null;

      await upsertItemFinancials(
        client,
        item,
        {
          po_number: po_number || null,
          invoice_number: invoice_number || null,
          paid_cost: parsedPaidCost,
          committed_cost: computedCommitted,
          currency: currency || null,
          savings_driver: savings_driver || null,
          savings_notes: savings_notes || null,
          contract_id: parsedContractId,
          contract_value_snapshot: parsedContractSnapshot ?? undefined,
          savings_baseline:
            item.request_estimated_cost !== undefined
              ? Number(item.request_estimated_cost)
              : undefined,
        },
        user_id
      );
    }

    await client.query(
      `INSERT INTO request_logs (request_id, action, actor_id, comments)
       VALUES ($1, 'Procurement Status Updated', $2, $3)`,
      [
        item.request_id,
        user_id,
        po_issuance_method
          ? `Updated status of item '${item.item_name}' to '${normalizedProcurementStatus}' (PO issuance: ${po_issuance_method})`
          : `Updated status of item '${item.item_name}' to '${normalizedProcurementStatus}'`,
      ]
    );

    if (
      normalizedProcurementStatus === 'purchased' &&
      item.procurement_status !== 'purchased' &&
      item.request_type === 'Maintenance' &&
      item.initiated_by_technician_id
    ) {
      await createNotifications([
        {
          userId: item.initiated_by_technician_id,
          title: `Maintenance request ${item.request_id} purchased`,
          message: `“${item.item_name}” from the maintenance request you submitted (ID: ${item.request_id}) has been purchased.`,
          link: `/requests/${item.request_id}`,
          metadata: {
            requestId: item.request_id,
            requestType: item.request_type,
            requestedItemId: item.id,
            action: 'maintenance_item_purchased',
          },
        },
      ], client);
    }

    await require('../utils/workflowEmailNotifications').queueRequestWorkflowEmail({client,
      requestId: item.request_id,
      subject: `Procurement item status updated for request #${item.request_id}`,
      message: [
        `${req.user?.name || 'A procurement user'} updated "${item.item_name}" to "${normalizedProcurementStatus}".`,
        normalizedProcurementComment ? `Comment: ${normalizedProcurementComment}` : '',
        po_issuance_method ? `PO issuance: ${po_issuance_method}` : '',
        invoice_number ? `Invoice: ${invoice_number}` : '',
      ].filter(Boolean).join('\n'),
      logLabel: 'procurement item status notification',
    });
    await client.query('COMMIT');

    res.json({ message: '✅ Procurement status updated successfully' });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('❌ Failed to update procurement status:', err.message);
    next(err.statusCode ? err : createHttpError(500, 'Failed to update procurement status'));
  } finally {
    client.release();
  }
};

// 🆕 Update purchased quantity of an item
const updateItemPurchasedQuantity = async (req, res, next) => {
  const { item_id } = req.params;
  let { purchased_quantity } = req.body;
  const { id: user_id } = req.user;

  if (!req.user.hasPermission('procurement.update-status')) {
    return next(createHttpError(403, 'You do not have permission to update purchased quantity'));
  }

  purchased_quantity = Number(purchased_quantity);
  if (isNaN(purchased_quantity) || purchased_quantity < 0) {
    return next(createHttpError(400, 'Valid purchased_quantity is required'));
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await ensureRequestedItemFinancialsTable(client);

    const itemRes = await client.query(
      `SELECT ri.*, r.assigned_to, r.status AS request_status
       FROM public.requested_items ri
       JOIN requests r ON ri.request_id = r.id
       WHERE ri.id = $1
       FOR UPDATE`,
      [item_id]
    );

    if (itemRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return next(createHttpError(404, 'Requested item not found'));
    }

    const item = itemRes.rows[0];
    assertProcurementAssignmentAccess(req, item.assigned_to, 'update purchased quantity for this order item');
    if (String(item.request_status || '').trim().toLowerCase() === 'rejected') throw createHttpError(409, 'This request has been rejected and procurement is stopped');
    if (String(item.request_status || '').trim().toLowerCase() === 'closed') throw createHttpError(409, 'This request is closed and item decisions are final');
    if (purchased_quantity > Number(item.purchased_quantity || 0)) await assertReadyForCommand(client, item, req.user, 'register_procurement');

    const currentReceivedQuantity = Number(item.received_quantity || 0);
    if (purchased_quantity < currentReceivedQuantity) {
      await client.query('ROLLBACK');
      return next(
        createHttpError(
          400,
          `Purchased quantity cannot be lower than already received quantity (${currentReceivedQuantity})`,
        ),
      );
    }

    await client.query(
      `UPDATE public.requested_items
       SET purchased_quantity = $1,
           procurement_updated_by = $2,
           procurement_updated_at = CURRENT_TIMESTAMP
       WHERE id = $3`,
      [purchased_quantity, user_id, item_id]
    );

    await client.query(
      `INSERT INTO request_logs (request_id, action, actor_id, comments)
       VALUES ($1, 'Purchased Quantity Updated', $2, $3)`,
      [item.request_id, user_id, `Set purchased qty to ${purchased_quantity} for '${item.item_name}'`]
    );

    const committedCost =
      item.unit_cost !== null && item.unit_cost !== undefined
        ? Number((purchased_quantity * Number(item.unit_cost)).toFixed(2))
        : null;

    if (committedCost !== null) {
      await upsertItemFinancials(
        client,
        item,
        { committed_cost: committedCost },
        user_id
      );
    }

    await client.query('COMMIT');

    res.json({ message: '✅ Purchased quantity updated successfully' });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('❌ Failed to update purchased quantity:', err.message);
    next(err.statusCode ? err : createHttpError(500, 'Failed to update purchased quantity'));
  } finally {
    client.release();
  }
};

module.exports = {
  addRequestedItems,
  updateItemCost,
  updateItemProcurementStatus,
  updateItemPurchasedQuantity,
};
