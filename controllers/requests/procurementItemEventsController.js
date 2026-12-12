const {stockItemSql}=require('../../services/requestFulfillmentSql');
const { insertRequestedItem } = require('../../services/requestedItemWriteService');
const { assertReadyForCommand } = require('../../services/procurementIdentityPolicyService');
const { ownsStockRequest, canUpdateOwnStockRequest, pendingApprovalSql, canRegisterBeforeFinalApproval, activePendingApprovalSql } = require('../../services/ownStockProcurementPolicy');
const pool = require('../../config/db');
const createHttpError = require('../../utils/httpError');
const { ensureRequestedItemFinancialsTable } = require('../../utils/ensureRequestedItemFinancialsTable');
const uom = require('../../services/uomConversionService');

const PRIVILEGED_ROLES = new Set(['SCM', 'Admin', 'Procurement Supervisor', 'ProcurementSupervisor']);
const OVERAGE_APPROVER_ROLES = new Set(['SCM', 'Admin']);
const BLOCKED_REQUEST_STATUSES = new Set(['rejected', 'cancelled', 'canceled', 'closed', 'completed', 'received', 'available in stock', 'available_in_stock', 'in stock', 'in_stock']);
const BLOCKED_ITEM_STATUSES = new Set(['purchased', 'completed', 'fully_procured', 'canceled', 'cancelled', 'not_procured', 'unable_to_procure']);
const TERMINALLY_BLOCKED_ITEM_STATUSES = new Set(['canceled', 'cancelled', 'not_procured', 'unable_to_procure']);

const parsePositiveInteger = (value, fieldLabel) => {
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw createHttpError(400, `${fieldLabel} must be a positive integer`);
  }
  return numeric;
};

const parseOptionalNonNegativeNumber = (value, fieldLabel) => {
  if (value === undefined || value === null || value === '') return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) {
    throw createHttpError(400, `${fieldLabel} must be a non-negative number`);
  }
  return numeric;
};

const parseOptionalDate = (value) => {
  if (!value) return null;
  const text = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(Date.parse(`${text}T00:00:00Z`))) {
    throw createHttpError(400, 'procurement_date must be a valid YYYY-MM-DD date');
  }
  return text;
};

const hasProcurementEventAccess = (req, requestRow, itemRow) => {
  if (requestRow.assigned_to && Number(requestRow.assigned_to) === Number(req.user.id)) return true;
  if (itemRow.assigned_to && Number(itemRow.assigned_to) === Number(req.user.id)) return true;
  if (req.user.hasPermission?.('requests.manage')) return true;
  return PRIVILEGED_ROLES.has(req.user.role);
};

const deriveItemStatus = (newPurchasedQuantity, requestedQuantity) => {
  if (newPurchasedQuantity <= 0) return 'pending';
  if (newPurchasedQuantity < requestedQuantity) return 'partially_procured';
  return 'purchased';
};

const resolveProcurementEventItem = async (client, requestRow, requestId, itemId, actor) => {
  const itemRes = await client.query(
    `SELECT ri.*,${stockItemSql('ri')} AS is_available_in_stock, r.assigned_to AS request_assigned_to
     FROM public.requested_items ri
     JOIN requests r ON r.id = ri.request_id
     WHERE ri.id = $1 AND ri.request_id = $2
     FOR UPDATE OF ri`,
    [itemId, requestId]
  );

  if (itemRes.rowCount > 0) {
    return itemRes.rows[0];
  }

  if (requestRow.request_type !== 'Warehouse Supply') {
    return null;
  }

  const warehouseItemRes = await client.query(
    `SELECT *
     FROM public.warehouse_supply_items
     WHERE id = $1 AND request_id = $2
     FOR UPDATE`,
    [itemId, requestId]
  );

  if (warehouseItemRes.rowCount === 0) {
    return null;
  }

  const warehouseItem = warehouseItemRes.rows[0];
  if (warehouseItem.requested_item_id) {
    const linkedItemRes = await client.query(
      `SELECT ri.*, $2::integer AS request_assigned_to
       FROM public.requested_items ri
       WHERE ri.id = $1 AND ri.request_id = $3
       FOR UPDATE`,
      [warehouseItem.requested_item_id, requestRow.assigned_to, requestId]
    );

    if (linkedItemRes.rowCount > 0) {
      return linkedItemRes.rows[0];
    }
  }

  const insertedItem = await insertRequestedItem(client, requestId, {
    item_name: warehouseItem.item_name, quantity: warehouseItem.quantity,
  }, actor);

  await client.query(
    `UPDATE public.warehouse_supply_items
     SET requested_item_id = $1
     WHERE id = $2`,
    [insertedItem.id, warehouseItem.id]
  );

  return { ...insertedItem, request_assigned_to: requestRow.assigned_to };
};

const recalculateRequestProcurementStatus = async (client, requestId) => {
  const { rows } = await client.query(
    `SELECT
       COUNT(*)::int AS total_items,
       COUNT(*) FILTER (WHERE quantity > 0 AND COALESCE(purchased_quantity, 0) >= quantity AND lower(trim(COALESCE(procurement_status,''))) NOT IN ('not_procured','unable_to_procure'))::int AS fully_procured_items,
       COUNT(*) FILTER (WHERE COALESCE(purchased_quantity, 0) > 0)::int AS started_items
     FROM public.requested_items
     WHERE request_id = $1
       AND lower(trim(COALESCE(approval_status, 'Approved'))) <> 'rejected'
       AND lower(trim(COALESCE(procurement_status, ''))) NOT IN ('canceled', 'cancelled')`,
    [requestId]
  );

  const summary = rows[0] || { total_items: 0, fully_procured_items: 0, started_items: 0 };
  const startedItems = Number(summary.started_items || 0);

  // Procurement registration is commercial progress, never receipt/fulfillment authority.
  if (startedItems > 0) {
    await client.query(
      `UPDATE requests
       SET status = 'Partially Procured', updated_at = CURRENT_TIMESTAMP
       WHERE id = $1
         AND NOT ${pendingApprovalSql('requests')}
         AND COALESCE(NULLIF(LOWER(TRIM(status)), ''), 'pending') NOT IN ('completed', 'received', 'rejected', 'cancelled', 'canceled', 'closed')`,
      [requestId]
    );
    // Preserve the compatibility lifecycle code above; return commercial progress.
    return Number(summary.total_items) > 0 && Number(summary.fully_procured_items) === Number(summary.total_items)
      ? 'Fully Procured' : 'Partially Procured';
  }

  await client.query(
    `UPDATE requests
     SET status = CASE WHEN assigned_to IS NOT NULL THEN 'Assigned' ELSE status END,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $1
       AND NOT ${pendingApprovalSql('requests')}
       AND COALESCE(NULLIF(LOWER(TRIM(status)), ''), 'pending') NOT IN ('completed', 'received', 'rejected', 'cancelled', 'canceled', 'closed')`,
    [requestId]
  );
  return 'Assigned';
};

const addProcurementItemEvent = async (req, res, next) => {
  const requestId = parseInt(req.params.requestId, 10);
  const itemId = parseInt(req.params.itemId, 10);

  if (!Number.isInteger(requestId) || requestId <= 0 || !Number.isInteger(itemId) || itemId <= 0) {
    return next(createHttpError(400, 'requestId and itemId must be positive integers'));
  }

  let eventQuantity;
  let unitCost;
  let procurementDate;
  let supplierId;
  let procurementQuantity;
  let unitsPerPackage;
  let procurementUnitOfMeasure;
  try {
    procurementQuantity = req.body?.procurement_quantity === undefined || req.body?.procurement_quantity === null || req.body?.procurement_quantity === ''
      ? null
      : parsePositiveInteger(req.body.procurement_quantity, 'procurement_quantity');
    unitsPerPackage = req.body?.units_per_package === undefined || req.body?.units_per_package === null || req.body?.units_per_package === ''
      ? 1
      : parsePositiveInteger(req.body.units_per_package, 'units_per_package');
    eventQuantity = parsePositiveInteger(
      procurementQuantity === null ? req.body?.event_quantity : uom.packageQuantityToBaseQuantity(procurementQuantity, unitsPerPackage),
      'event_quantity',
    );
    if (req.body?.unit_cost === undefined || req.body.unit_cost === null || String(req.body.unit_cost).trim() === '') throw createHttpError(400, 'unit_cost is required to record procurement');
    unitCost = parseOptionalNonNegativeNumber(req.body.unit_cost, 'unit_cost');
    procurementDate = parseOptionalDate(req.body?.procurement_date);
    supplierId = req.body?.supplier_id === undefined || req.body?.supplier_id === null || req.body?.supplier_id === ''
      ? null
      : parsePositiveInteger(req.body.supplier_id, 'supplier_id');
  } catch (err) {
    return next(err);
  }

  const supplierName = req.body?.supplier_name ? String(req.body.supplier_name).trim() : null;
  procurementUnitOfMeasure = req.body?.procurement_unit_of_measure
    ? String(req.body.procurement_unit_of_measure).trim().slice(0, 100)
    : null;
  const procurementNote = req.body?.procurement_note ? String(req.body.procurement_note).trim() : null;
  const userId = req.user.id;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await ensureRequestedItemFinancialsTable(client);

    const requestRes = await client.query(
      `SELECT r.id, r.status, r.assigned_to, r.request_type, r.requester_id, r.institute_id,
              ${pendingApprovalSql('r')} AS has_pending_approvals,
              ${activePendingApprovalSql('r')} AS has_active_pending_approval,
              ${activePendingApprovalSql('r', '$2')} AS is_active_procurement_approver
       FROM requests r WHERE r.id = $1 FOR UPDATE`,
      [requestId, userId]
    );

    if (requestRes.rowCount === 0) {
      await client.query('ROLLBACK');
      return next(createHttpError(404, 'Request not found'));
    }

    const requestRow = requestRes.rows[0];
    const normalizedRequestStatus = String(requestRow.status || '').trim().toLowerCase();
    if (BLOCKED_REQUEST_STATUSES.has(normalizedRequestStatus)) {
      await client.query('ROLLBACK');
      return next(createHttpError(400, 'Cannot add procurement events to a rejected, cancelled, closed, completed, or received request'));
    }

    const item = await resolveProcurementEventItem(client, requestRow, requestId, itemId, req.user);

    if (!item) {
      await client.query('ROLLBACK');
      return next(createHttpError(404, 'Requested item not found for this request'));
    }

    const hasStandardAccess = hasProcurementEventAccess(req, requestRow, item);
    const canRegisterEarly = canRegisterBeforeFinalApproval(req.user, requestRow);
    if (!hasStandardAccess && !canRegisterEarly && !canUpdateOwnStockRequest(req.user, requestRow)) {
      await client.query('ROLLBACK');
      return next(createHttpError(403, 'You do not have permission to register procurement for this request'));
    }

    if (item.is_available_in_stock) {
      await client.query('ROLLBACK');
      return next(createHttpError(409, 'This item is available in stock and does not require procurement'));
    }

    if (String(item.approval_status || 'Approved').trim().toLowerCase() === 'rejected') {
      await client.query('ROLLBACK');
      return next(createHttpError(400, 'Cannot register procurement for a rejected item'));
    }

    const permittedItemStatuses = canRegisterEarly ? ['', 'approved', 'pending'] : ['', 'approved'];
    if (!hasStandardAccess && !permittedItemStatuses.includes(String(item.approval_status ?? '').trim().toLowerCase())) {
      await client.query('ROLLBACK');
      return next(createHttpError(409, canRegisterEarly ? 'Only pending or approved items can be procured' : 'Only approved items can be procured'));
    }

    await assertReadyForCommand(client, item, req.user, 'register_procurement', {supplier_id:supplierId});

    const requestedQuantity = Number(item.quantity || 0);
    const previousPurchasedQuantity = Number(item.purchased_quantity || 0);
    const remainingQuantityBeforeEvent = Math.max(requestedQuantity - previousPurchasedQuantity, 0);
    const normalizedItemStatus = String(item.procurement_status || '').trim().toLowerCase();

    const isOverage = eventQuantity > remainingQuantityBeforeEvent;

    if (TERMINALLY_BLOCKED_ITEM_STATUSES.has(normalizedItemStatus)
        || ((BLOCKED_ITEM_STATUSES.has(normalizedItemStatus) || remainingQuantityBeforeEvent <= 0) && !isOverage)) {
      await client.query('ROLLBACK');
      return next(createHttpError(400, 'Item is already fully procured, cancelled, or unable to procure'));
    }

    if (isOverage && !procurementNote) {
      await client.query('ROLLBACK');
      return next(createHttpError(400, 'A justification note is required when requesting more than the remaining quantity'));
    }

    if (supplierId !== null) {
      const supplierRes = await client.query(`SELECT id, name FROM suppliers WHERE id = $1`, [supplierId]);
      if (supplierRes.rowCount === 0) {
        await client.query('ROLLBACK');
        return next(createHttpError(404, 'Supplier not found'));
      }
    }

    const newPurchasedQuantity = previousPurchasedQuantity + eventQuantity;
    const remainingQuantity = Math.max(requestedQuantity - newPurchasedQuantity, 0);
    // The entered price applies to the purchased package (for example, one box).
    // requested_items.unit_cost remains the normalized price of one requested unit.
    const normalizedUnitCost = unitCost !== null ? uom.packagePriceToBaseUnitCost(unitCost, unitsPerPackage) : null;
    const effectiveUnitCost = normalizedUnitCost !== null ? normalizedUnitCost : (item.unit_cost === null || item.unit_cost === undefined ? null : Number(item.unit_cost));
    const eventTotalCost = unitCost !== null
      ? Number(((procurementQuantity ?? eventQuantity) * unitCost).toFixed(2))
      : null;
    const itemTotalCost = effectiveUnitCost !== null ? Number((newPurchasedQuantity * effectiveUnitCost).toFixed(2)) : item.total_cost;
    const procurementStatus = deriveItemStatus(newPurchasedQuantity, requestedQuantity);
    const overageApprovalStatus = isOverage ? 'pending' : 'not_required';

    const eventRes = await client.query(
      `INSERT INTO public.procurement_item_events (
         request_id, requested_item_id, procurement_user_id, event_quantity,
         previous_purchased_quantity, new_purchased_quantity, remaining_quantity,
         unit_cost, total_cost, supplier_id, supplier_name, procurement_note, procurement_date,
         procurement_quantity, procurement_unit_of_measure, units_per_package, package_unit_cost,
         overage_approval_status
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,COALESCE($13::date, CURRENT_DATE),$14,$15,$16,$17,$18)
       RETURNING *`,
      [
        requestId,
        item.id,
        userId,
        eventQuantity,
        previousPurchasedQuantity,
        newPurchasedQuantity,
        remainingQuantity,
        normalizedUnitCost,
        eventTotalCost,
        supplierId,
        supplierName,
        procurementNote,
        procurementDate,
        procurementQuantity ?? eventQuantity,
        procurementUnitOfMeasure || item.unit_of_measure || null,
        unitsPerPackage,
        unitCost,
        overageApprovalStatus,
      ]
    );

    if (isOverage) {
      await client.query(
        `INSERT INTO request_logs (request_id, action, actor_id, comments)
         VALUES ($1, 'Procurement Overage Approval Requested', $2, $3)`,
        [requestId, userId, `Requested ${eventQuantity} for '${item.item_name}', exceeding the remaining quantity ${remainingQuantityBeforeEvent}. Justification: ${procurementNote}`]
      );
      await client.query('COMMIT');
      return res.status(202).json({
        message: 'Over-quantity entry submitted for SCM approval. Quantities will update only after approval.',
        event: eventRes.rows[0],
        requires_scm_approval: true,
      });
    }

    const updatedItemRes = await client.query(
      `UPDATE public.requested_items
       SET purchased_quantity = $1,
           unit_cost = COALESCE($2::numeric, unit_cost),
           total_cost = COALESCE($3::numeric, total_cost),
           procurement_status = $4,
           procurement_updated_by = $5,
           procurement_updated_at = CURRENT_TIMESTAMP
       WHERE id = $6
       RETURNING *`,
      [newPurchasedQuantity, normalizedUnitCost, itemTotalCost, procurementStatus, userId, item.id]
    );

    if (effectiveUnitCost !== null) {
      await client.query(
        `INSERT INTO public.requested_item_financials (requested_item_id, request_id, committed_cost, created_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (requested_item_id) DO UPDATE SET
           committed_cost = EXCLUDED.committed_cost,
           updated_at = now(),
           created_by = COALESCE(requested_item_financials.created_by, EXCLUDED.created_by)`,
        [item.id, requestId, itemTotalCost, userId]
      );
    }

    await client.query(
      `INSERT INTO request_logs (request_id, action, actor_id, comments)
       VALUES ($1, 'Procurement Entry Added', $2, $3)`,
      [requestId, userId, `Added procurement entry${requestRow.has_pending_approvals ? ' before final approval' : ''} of ${eventQuantity} for '${item.item_name}'. Purchased quantity ${previousPurchasedQuantity} → ${newPurchasedQuantity}; remaining ${remainingQuantity}.`]
    );

    const requestProcurementStatus = requestRow.has_pending_approvals
      ? requestRow.status
      : await recalculateRequestProcurementStatus(client, requestId);

    await client.query('COMMIT');

    res.status(201).json({
      message: '✅ Procurement entry added successfully',
      event: eventRes.rows[0],
      item: updatedItemRes.rows[0],
      request_procurement_status: requestProcurementStatus,
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('❌ Failed to add procurement entry:', err.message);
    next(err.statusCode ? err : createHttpError(500, 'Failed to add procurement entry'));
  } finally {
    client.release();
  }
};

const decideProcurementOverage = async (req, res, next) => {
  const requestId = Number(req.params.requestId);
  const eventId = Number(req.params.eventId);
  const decision = String(req.body?.decision || '').trim().toLowerCase();
  const decisionNote = String(req.body?.decision_note || '').trim() || null;
  if (!Number.isInteger(requestId) || requestId <= 0 || !Number.isInteger(eventId) || eventId <= 0) {
    return next(createHttpError(400, 'requestId and eventId must be positive integers'));
  }
  if (!['approved', 'rejected'].includes(decision)) return next(createHttpError(400, 'decision must be approved or rejected'));
  if (!OVERAGE_APPROVER_ROLES.has(req.user.role) && !req.user.hasPermission?.('requests.manage')) {
    return next(createHttpError(403, 'Only SCM or Admin may decide over-quantity requests'));
  }

  const client = await pool.connect();
  try {
    // Pending overages can exist on installations created before the optional
    // decision-metadata columns were shipped. The request log remains the audit
    // record there; newer schemas additionally receive the structured metadata.
    const metadataColumnsRes = await client.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'procurement_item_events'
         AND column_name IN ('overage_decided_by', 'overage_decided_at', 'overage_decision_note')`
    );
    const metadataColumns = new Set(metadataColumnsRes.rows.map((row) => row.column_name));
    const supportsDecisionMetadata = ['overage_decided_by', 'overage_decided_at', 'overage_decision_note']
      .every((column) => metadataColumns.has(column));
    await client.query('BEGIN');
    const parent=(await client.query('SELECT status FROM requests WHERE id=$1 FOR UPDATE',[requestId])).rows[0];
    if(!parent)throw createHttpError(404,'Request not found');
    const parentStatus = String(parent.status).trim().toLowerCase();
    if (parentStatus === 'closed') throw createHttpError(409, 'This request is closed and procurement decisions are final');
    if (decision === 'approved' && BLOCKED_REQUEST_STATUSES.has(parentStatus)) {
      throw createHttpError(409, 'Cannot approve an over-quantity entry on a terminal request');
    }
    const eventRes = await client.query(
      `SELECT pie.*, ri.item_name, ri.quantity, ri.purchased_quantity, ri.unit_cost AS current_unit_cost,
              ri.total_cost AS current_total_cost
       FROM public.procurement_item_events pie
       JOIN public.requested_items ri ON ri.id = pie.requested_item_id
       WHERE pie.id = $1 AND pie.request_id = $2 FOR UPDATE OF pie, ri`,
      [eventId, requestId]
    );
    if (!eventRes.rowCount) {
      await client.query('ROLLBACK');
      return next(createHttpError(404, 'Over-quantity request not found'));
    }
    const event = eventRes.rows[0];
    if (event.overage_approval_status !== 'pending') {
      await client.query('ROLLBACK');
      return next(createHttpError(409, 'This over-quantity request has already been decided'));
    }

    let updatedItem = null;
    if (decision === 'approved') {
      const currentPurchased = Number(event.purchased_quantity || 0);
      const newPurchased = currentPurchased + Number(event.event_quantity);
      const effectiveUnitCost = event.unit_cost ?? event.current_unit_cost;
      const totalCost = effectiveUnitCost === null ? event.current_total_cost : Number((newPurchased * Number(effectiveUnitCost)).toFixed(2));
      const itemRes = await client.query(
        `UPDATE public.requested_items SET purchased_quantity = $1, unit_cost = COALESCE($2::numeric, unit_cost),
           total_cost = COALESCE($3::numeric, total_cost), procurement_status = 'purchased',
           procurement_updated_by = $4, procurement_updated_at = CURRENT_TIMESTAMP
         WHERE id = $5 RETURNING *`,
        [newPurchased, event.unit_cost, totalCost, req.user.id, event.requested_item_id]
      );
      updatedItem = itemRes.rows[0];
      if (supportsDecisionMetadata) {
        await client.query(
          `UPDATE public.procurement_item_events SET previous_purchased_quantity = $1, new_purchased_quantity = $2,
             remaining_quantity = 0, overage_approval_status = 'approved', overage_decided_by = $3,
             overage_decided_at = CURRENT_TIMESTAMP, overage_decision_note = $4 WHERE id = $5`,
          [currentPurchased, newPurchased, req.user.id, decisionNote, eventId]
        );
      } else {
        await client.query(
          `UPDATE public.procurement_item_events SET previous_purchased_quantity = $1, new_purchased_quantity = $2,
             remaining_quantity = 0, overage_approval_status = 'approved' WHERE id = $3`,
          [currentPurchased, newPurchased, eventId]
        );
      }
      await recalculateRequestProcurementStatus(client, requestId);
    } else {
      if (supportsDecisionMetadata) {
        await client.query(
          `UPDATE public.procurement_item_events SET overage_approval_status = 'rejected', overage_decided_by = $1,
             overage_decided_at = CURRENT_TIMESTAMP, overage_decision_note = $2 WHERE id = $3`,
          [req.user.id, decisionNote, eventId]
        );
      } else {
        await client.query(
          `UPDATE public.procurement_item_events SET overage_approval_status = 'rejected' WHERE id = $1`,
          [eventId]
        );
      }
    }
    await client.query(
      `INSERT INTO request_logs (request_id, action, actor_id, comments) VALUES ($1, $2, $3, $4)`,
      [requestId, `Procurement Overage ${decision === 'approved' ? 'Approved' : 'Rejected'}`, req.user.id, `${event.item_name}: ${event.event_quantity}. ${decisionNote || ''}`]
    );
    await client.query('COMMIT');
    return res.json({ message: `Over-quantity request ${decision}.`, item: updatedItem });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('❌ Failed to decide procurement overage:', err.message);
    return next(err.statusCode ? err : createHttpError(500, 'Failed to decide over-quantity request'));
  } finally {
    client.release();
  }
};

const getProcurementItemEvents = async (req, res, next) => {
  const requestId = parseInt(req.params.requestId, 10);
  const itemId = parseInt(req.params.itemId, 10);

  if (!Number.isInteger(requestId) || requestId <= 0 || !Number.isInteger(itemId) || itemId <= 0) {
    return next(createHttpError(400, 'requestId and itemId must be positive integers'));
  }

  try {
    const accessRes = await pool.query(
      `SELECT r.id AS request_id,
              r.assigned_to, r.request_type, r.requester_id, r.institute_id,
              COALESCE(ri.id, linked_ri.id) AS item_id,
              COALESCE(ri.assigned_to, linked_ri.assigned_to) AS item_assigned_to
       FROM requests r
       LEFT JOIN public.requested_items ri ON ri.request_id = r.id AND ri.id = $2
       LEFT JOIN public.warehouse_supply_items wsi ON wsi.request_id = r.id AND wsi.id = $2
       LEFT JOIN public.requested_items linked_ri ON linked_ri.request_id = r.id AND linked_ri.id = wsi.requested_item_id
       WHERE r.id = $1
         AND (ri.id IS NOT NULL OR wsi.id IS NOT NULL)`,
      [requestId, itemId]
    );

    if (accessRes.rowCount === 0) {
      return next(createHttpError(404, 'Request item not found'));
    }

    const accessRow = accessRes.rows[0];
    if (!hasProcurementEventAccess(req, accessRow, { assigned_to: accessRow.item_assigned_to }) && !ownsStockRequest(req.user, accessRow)) {
      return next(createHttpError(403, 'You do not have access to procurement events for this item'));
    }

    if (!accessRow.item_id) {
      return res.json({ events: [] });
    }

    const eventsRes = await pool.query(
      `SELECT pie.*, u.name AS procurement_user_name
       FROM public.procurement_item_events pie
       LEFT JOIN users u ON u.id = pie.procurement_user_id
       WHERE pie.request_id = $1 AND pie.requested_item_id = $2
       ORDER BY pie.procurement_date ASC, pie.created_at ASC, pie.id ASC`,
      [requestId, accessRow.item_id]
    );

    res.json({ events: eventsRes.rows });
  } catch (err) {
    console.error('❌ Failed to fetch procurement events:', err.message);
    next(createHttpError(500, 'Failed to fetch procurement events'));
  }
};

module.exports = {
  addProcurementItemEvent,
  getProcurementItemEvents,
  recalculateRequestProcurementStatus,
  decideProcurementOverage,
};
