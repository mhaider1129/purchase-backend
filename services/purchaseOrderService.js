'use strict';
const { authorizeCommand } = require('./p2pAuthorization');

const { loadAndAssertSupplierEligible } = require('./supplierEligibilityService');
const { calculatePurchaseOrderTotals, compareDecimal } = require('./purchaseOrderTotalsService');
const { commitPurchaseOrder } = require('./budgetCommitmentService');
const defaultAudit = require('./auditService');
const defaultOutbox = require('./notificationOutboxService');
const { multiply } = require('./uomConversionService');
const { assertReadyForCommand, isCompatibilityCandidate } = require('./procurementIdentityPolicyService');
const normalizePoNumber = (value) => String(value || '').trim().toUpperCase();
const MAX_GENERATED_NUMBER_ATTEMPTS = 5;
const isPoNumberCollision = (error) => error?.code === '23505' && (
  error.constraint === 'purchase_orders_po_number_key'
  || /\bpo_number\b/i.test(String(error.detail || ''))
);
const createPurchaseOrderFromAwards = async ({ repository, requestId: routeRequestId = null, awardIds, quantities = {}, actor, input = {}, auditService = defaultAudit, outbox = defaultOutbox }) => repository.withTransaction(async (tx) => {
  const context=await authorizeCommand(tx, actor, 'procure-to-pay.purchase-orders.manage', {requestId:routeRequestId,awardIds,rfxId:input.rfx_id,rfxResponseId:input.rfx_response_id,contractId:input.contract_id});
  actor=context.actor;
  if(String(context.request?.status || '').trim().toLowerCase()==='closed') throw Object.assign(new Error('Closed requests cannot create purchase orders'),{code:'REQUEST_CLOSED',statusCode:409});

  if (!Array.isArray(awardIds) || !awardIds.length) throw Object.assign(new Error('At least one award is required'), { code: 'AWARD_REQUIRED' });
  const awards = await tx.lockAwards(awardIds);
  if (awards.length !== awardIds.length || awards.some((award) => award.status !== 'ACTIVE')) throw Object.assign(new Error('An active award was not found'), { code: 'AWARD_NOT_FOUND' });
  const supplierId = String(awards[0].supplier_id);
  if (awards.some((award) => String(award.supplier_id) !== supplierId) || (input.supplier_id && String(input.supplier_id) !== supplierId)) throw Object.assign(new Error('PO supplier must match every award supplier'), { code: 'PO_SUPPLIER_MISMATCH' });
  const requestId = String(awards[0].request_id);
  if (awards.some((award) => String(award.request_id) !== requestId)) throw Object.assign(new Error('Awards on a PO must belong to one request'), { code: 'PO_REQUEST_MISMATCH' });
  if (routeRequestId != null && Number(routeRequestId) !== Number(requestId)) throw Object.assign(new Error('The awards belong to a different purchase request'), { code: 'REQUEST_SCOPE_MISMATCH', statusCode: 409 });
  const currencies = new Set(awards.map((award) => String(award.currency).toUpperCase()));
  if (currencies.size !== 1) throw Object.assign(new Error('PO awards must use one currency'), { code: 'PO_CURRENCY_MISMATCH' });
  if(tx.client?.query) await require('./contractFinanceIntegrationService').requireLink(tx.client,{contract_id:input.contract_id,request_id:requestId,supplier_id:supplierId});
  await require('./contractFinanceIntegrationService').reference(tx.client,actor,input.contract_id,{request_id:requestId,supplier_id:supplierId,currency:awards[0].currency},{manage:true,active:true});
  const conversions = new Map();
  const snapshots = new Map();
  const technicalClearances = [];
  for (const award of awards) {
    const conversion = await tx.getAwardConversion(award.id);
    const quantity = String(quantities[award.id] ?? award.awarded_quantity);
    if (compareDecimal(quantity, 0) <= 0 || compareDecimal(quantity, conversion.remaining_quantity) > 0) throw Object.assign(new Error('PO quantity exceeds remaining award quantity'), { code: 'AWARD_QUANTITY_EXCEEDED' });
    conversions.set(String(award.id), quantity);
    const governed = Boolean(award.approved_product_id && award.supplier_catalog_item_id);
    const snapshot = governed ? await tx.loadAwardUomSnapshot(award.id) : await tx.loadAwardExceptionSnapshot?.(award.id);
    if (!snapshot) throw Object.assign(new Error('Award UOM identity cannot be resolved'), { code: 'AWARD_UOM_IDENTITY_REQUIRED', statusCode: 409 });
    const technicalClearance = await assertReadyForCommand(tx.client, { ...snapshot, id: award.request_item_id, request_id: award.request_id }, actor, 'create_purchase_order', {source_type:award.source_type,source_id:award.source_id,supplier_id:award.supplier_id, approved_product_id:award.approved_product_id, supplier_catalog_item_id:award.supplier_catalog_item_id,quantity,unit_price:award.unit_price,currency:award.currency});
    if (technicalClearance) technicalClearances.push(technicalClearance);
    if (isCompatibilityCandidate(snapshot) && award.line_type && award.line_type !== 'NON_INVENTORY') throw Object.assign(new Error('Unmapped compatibility lines must be non-inventory'), { code: 'PO_COMPATIBILITY_LINE_TYPE_INVALID', statusCode: 409 });
    if (isCompatibilityCandidate(snapshot) && (award.approved_product_id || award.supplier_catalog_item_id)) throw Object.assign(new Error('Resolve item identity before attaching physical catalog identities'), { code: 'AWARD_CATALOG_IDENTITY_INVALID', statusCode: 409 });
    if (!snapshot.source_uom || !snapshot.base_uom) throw Object.assign(new Error('Award requires a controlled UOM snapshot'), { code: 'AWARD_UOM_IDENTITY_INVALID', statusCode: 409 });
    if (governed && (!snapshot.generic_item_id || !snapshot.source_uom_id || !snapshot.base_uom_id || Number(snapshot.inventory_uom_id) !== Number(snapshot.base_uom_id))) throw Object.assign(new Error('Award UOM identity is inconsistent'), { code: 'AWARD_UOM_IDENTITY_INVALID', statusCode: 409 });
    if (governed && Number(snapshot.generic_base_uom_id) !== Number(snapshot.inventory_uom_id)) throw Object.assign(new Error('A governed Generic base-to-inventory UOM conversion is required'), { code: 'GENERIC_INVENTORY_UOM_CONVERSION_REQUIRED', statusCode: 409 });
    if(input.contract_id!=null && (snapshot.request_mode==='service' || award.line_type==='SERVICE')) throw Object.assign(new Error('Service and milestone contract acceptance require an approved source adapter'),{code:'CONTRACT_SOURCE_UNSUPPORTED',statusCode:409});
    snapshots.set(String(award.id), { ...snapshot, conversion_factor: governed ? multiply(snapshot.supplier_conversion_factor, snapshot.package_quantity) : snapshot.conversion_factor });
  }
  let poNumber = normalizePoNumber(input.po_number);
  const explicitPoNumber = Boolean(poNumber);
  if (poNumber) {
    if (await tx.findPurchaseOrderByNumber(poNumber)) throw Object.assign(new Error('Purchase order number already exists'), { code: 'PO_NUMBER_DUPLICATE', statusCode: 409 });
  }
  let header;
  for (let attempt = 1; attempt <= MAX_GENERATED_NUMBER_ATTEMPTS; attempt += 1) {
    if (!explicitPoNumber) {
      const generated = await tx.nextPurchaseOrderNumber();
      poNumber = normalizePoNumber(generated?.po_number);
      if (!poNumber) throw Object.assign(new Error('Canonical purchase order number generation failed'), { code: 'PO_NUMBER_GENERATION_FAILED' });
    }
    try {
      const insert = () => tx.insertHeader({ ...input, po_number: poNumber, request_id: awards[0].request_id, supplier_id: awards[0].supplier_id, currency: awards[0].currency, status: 'PO_DRAFT', created_by: actor.id });
      header = tx.withSavepoint ? await tx.withSavepoint(insert) : await insert();
      break;
    } catch (error) {
      if (explicitPoNumber && isPoNumberCollision(error)) throw Object.assign(new Error('Purchase order number already exists'), { code: 'PO_NUMBER_DUPLICATE', statusCode: 409 });
      if (!explicitPoNumber && isPoNumberCollision(error) && attempt < MAX_GENERATED_NUMBER_ATTEMPTS) continue;
      throw error;
    }
  }
  if (!header) throw Object.assign(new Error('Canonical purchase order number collided repeatedly'), { code: 'PO_NUMBER_GENERATION_FAILED', statusCode: 409 });
  const lines = [];
  for (const award of awards) { const snapshot=snapshots.get(String(award.id)); lines.push(await tx.insertLine({ purchase_order_id: header.id, request_id: award.request_id, request_item_id: award.request_item_id, requested_item_id: award.request_item_id, award_id: award.id, generic_item_id:snapshot.generic_item_id||null, approved_product_id: award.approved_product_id||null, supplier_catalog_item_id: award.supplier_catalog_item_id||null, item_name:snapshot.item_name||null, quantity: conversions.get(String(award.id)), unit_price: award.unit_price, price_source_type: award.source_type, price_source_id: award.source_id || award.id, line_type: award.line_type || (snapshot.request_mode==='service'?'SERVICE':'NON_INVENTORY'), source_uom_id:snapshot.source_uom_id||null,source_uom:snapshot.source_uom,base_uom_id:snapshot.base_uom_id||null,base_uom:snapshot.base_uom,conversion_factor:snapshot.conversion_factor })); }
  const created={...header,lines};
  if (tx.linkDocuments) {
    for (const award of awards) await tx.linkDocuments(header.request_id, 'PROCUREMENT_AWARD', award.id, 'PURCHASE_ORDER', header.id, actor.id);
    for (const clearance of technicalClearances) await tx.linkDocuments(header.request_id, 'TECHNICAL_REVIEW', clearance.review_id, 'PURCHASE_ORDER', header.id, actor.id);
  }
  // Connected repositories expose the transaction client required by the
  // canonical audit/outbox writers; lightweight calculation adapters do not.
  if(typeof tx.client?.query==='function') await event(tx,auditService,outbox,'PO_CREATED',created,actor,{requestedItemIds:[...new Set(lines.map(line=>line.requested_item_id))],supplierId:header.supplier_id,actorId:actor.id,technical_clearances:technicalClearances});
  return created;
});
const event = async (tx, auditService, outbox, action, po, actor, metadata = {}) => {
  await auditService.writeAuditEvent({ client: tx.client, entityType: 'purchase_order', entityId: po.id, requestId: po.request_id, instituteId: tx.financialContext?.instituteId, action, actorUserId: actor.id, beforeData:{status:tx.financialContext?.documents?.get(`purchaseOrder:${po.id}`)?.status||null},afterData:{status:po.status,contract_id:po.contract_id||null},metadata:{...metadata,contract_id:po.contract_id||null} });
  let requestedItemIds=metadata.requestedItemIds;
  if(!requestedItemIds&&typeof tx.loadPurchaseOrderLines==='function') requestedItemIds=(await tx.loadPurchaseOrderLines(po.id)).map(line=>line.requested_item_id).filter(Boolean);
  await outbox.enqueueNotification(tx.client, { type: action, entityType: 'purchase_order', entityId: po.id, payload: { purchase_order_id: po.id, requestedItemIds:[...new Set(requestedItemIds||[])], supplierId:po.supplier_id, actorId:actor.id, ...metadata }, idempotencyKey: `${action.toLowerCase()}:${po.id}` });
};
const loadScopedCommitment = async(tx,po,key,actor)=>{
  const commitment=await tx.findCommitmentByIdempotency(key);
  if(commitment)await authorizeCommand(tx,actor,'procure-to-pay.purchase-orders.manage',{requestId:po.request_id,purchaseOrderId:po.id,commitmentId:commitment.id});
  return commitment;
};
const releasePurchaseOrder = async ({ repository, purchaseOrderId, actor, auditService = defaultAudit, outbox = defaultOutbox }) => repository.withTransaction(async (tx) => {

  actor = (await authorizeCommand(tx, actor, 'procure-to-pay.purchase-orders.manage', {purchaseOrderId})).actor;
  const po = await tx.lockPurchaseOrder(purchaseOrderId);
  if (!po) throw Object.assign(new Error('Purchase order not found'), { code: 'PO_NOT_FOUND', statusCode: 404 });
  const key = `po-release:${purchaseOrderId}`;
  if (po.status === 'PO_ISSUED') return { purchaseOrder: await tx.loadPurchaseOrder(po.id), commitment: await loadScopedCommitment(tx,po,key,actor) };
  if (po.status !== 'PO_APPROVED' || !po.approved_at || !po.approved_by) throw Object.assign(new Error('PO must have completed approval before issue'), { code: 'INVALID_PO_TRANSITION', statusCode: 409 });
  if(!po.created_by || Number(po.created_by)===Number(po.approved_by)) throw Object.assign(new Error('Independent PO approval must be verified before issue'),{code:'PO_SELF_APPROVAL_DENIED',statusCode:403});
  const lines = await tx.loadPurchaseOrderLines(po.id);
  await loadAndAssertSupplierEligible(tx, po.supplier_id);
  for (const line of lines) if (!line.award_id || !line.requested_item_id || !line.price_source_type || !line.price_source_id) throw Object.assign(new Error('PO line traceability and price provenance are required'), { code: 'PO_LINE_TRACE_REQUIRED', statusCode: 409 });
  if(tx.client?.query) for(const line of lines) await require('./preprocurementTechnicalReviewGate').assertTechnicalClearance(tx.client,{id:line.requested_item_id,request_id:po.request_id},actor,'release_purchase_order',{supplier_id:po.supplier_id,approved_product_id:line.approved_product_id,source_type:line.price_source_type,source_id:line.price_source_id,supplier_catalog_item_id:line.supplier_catalog_item_id,quantity:line.quantity,unit_price:line.unit_price,currency:po.currency,purchase_order_id:po.id});
  const totals = calculatePurchaseOrderTotals({ lines, freight: po.freight, charges: po.charges });
  if(tx.client?.query) await require('./contractFinanceIntegrationService').issue(tx.client,actor,po,totals.grand_total);
  const commitment = await commitPurchaseOrder({ repository: tx, purchaseOrder: { ...po, grand_total: totals.grand_total }, idempotencyKey: key, actor });
  const issued = await tx.markPurchaseOrderIssued(po.id, totals, actor.id);
  if (tx.linkDocuments) await tx.linkDocuments(po.request_id, 'PURCHASE_ORDER', po.id, 'BUDGET_COMMITMENT', commitment.id, actor.id);
  await event(tx, auditService, outbox, 'BUDGET_COMMITTED', issued, actor, { commitment_id: commitment.id });
  await event(tx, auditService, outbox, 'PO_ISSUED', issued, actor, { commitment_id: commitment.id });
  return { purchaseOrder: { ...issued, lines }, commitment };
});
const submitPurchaseOrder = ({ repository, purchaseOrderId, actor, approvalRoute, auditService = defaultAudit, outbox = defaultOutbox }) => repository.withTransaction(async tx => {
  actor = (await authorizeCommand(tx, actor, 'procure-to-pay.purchase-orders.manage', {purchaseOrderId})).actor;
 const po=await tx.lockPurchaseOrder(purchaseOrderId); if (!po) throw Object.assign(new Error('Purchase order not found'),{statusCode:404}); if(po.status!=='PO_DRAFT') throw Object.assign(new Error(`Purchase order cannot be submitted from ${po.status}`),{code:'INVALID_PO_TRANSITION',statusCode:409}); const updated=await tx.markPurchaseOrderSubmitted(po.id,approvalRoute); await event(tx,auditService,outbox,'PO_SUBMITTED_FOR_APPROVAL',updated,actor); return updated; });
const approvePurchaseOrder = ({ repository, purchaseOrderId, actor, auditService = defaultAudit, outbox = defaultOutbox }) => repository.withTransaction(async tx => {
  actor = (await authorizeCommand(tx, actor, 'procure-to-pay.purchase-orders.manage', {purchaseOrderId})).actor;
 const po=await tx.lockPurchaseOrder(purchaseOrderId); if (!po) throw Object.assign(new Error('Purchase order not found'),{statusCode:404}); if(!po.created_by || Number(po.created_by)===Number(actor.id)) throw Object.assign(new Error('A different authorized person must approve the purchase order'),{code:'PO_SELF_APPROVAL_DENIED',statusCode:403}); if(po.status!=='PO_PENDING_APPROVAL') throw Object.assign(new Error(`Purchase order cannot be approved from ${po.status}`),{code:'INVALID_PO_TRANSITION',statusCode:409}); const updated=await tx.markPurchaseOrderApproved(po.id,actor.id); await event(tx,auditService,outbox,'PO_APPROVED',updated,actor); return updated; });
const cancelPurchaseOrder = ({ repository, purchaseOrderId, reason, actor, auditService = defaultAudit, outbox = defaultOutbox }) => repository.withTransaction(async tx => {
  actor = (await authorizeCommand(tx, actor, 'procure-to-pay.purchase-orders.manage', {purchaseOrderId})).actor;
 const po=await tx.lockPurchaseOrder(purchaseOrderId); if(!po) throw Object.assign(new Error('Purchase order not found'),{statusCode:404}); if(po.status==='PO_CANCELLED') return { purchaseOrder:po,commitment:await loadScopedCommitment(tx,po,`po-release:${po.id}`,actor) }; if(await tx.hasPurchaseOrderReceipts(po.id)) throw Object.assign(new Error('Receipt return or reversal is required'),{code:'RECEIPT_RETURN_OR_REVERSAL_REQUIRED',statusCode:409}); const commitment=await loadScopedCommitment(tx,po,`po-release:${po.id}`,actor); const updated=await tx.markPurchaseOrderCancelled(po.id,reason,actor.id); if(commitment?.state==='ACTIVE'){ await tx.releaseCommitment(commitment.id); await event(tx,auditService,outbox,'BUDGET_COMMITMENT_RELEASED',updated,actor,{commitment_id:commitment.id}); } await event(tx,auditService,outbox,'PO_CANCELLED',updated,actor,{reason}); return {purchaseOrder:updated,commitment}; });
const closePurchaseOrder = ({ repository, purchaseOrderId, reason = '', actor, auditService = defaultAudit, outbox = defaultOutbox }) => repository.withTransaction(async tx => {

  actor = (await authorizeCommand(tx, actor, 'procure-to-pay.purchase-orders.manage', {purchaseOrderId})).actor;
  const po = await tx.lockPurchaseOrder(purchaseOrderId);
  if (!po) throw Object.assign(new Error('Purchase order not found'), { code: 'PO_NOT_FOUND', statusCode: 404 });
  if (po.status === 'PO_CLOSED') return { purchaseOrder: po, commitment: null };
  if (!['PO_ISSUED', 'PO_PARTIAL', 'PO_DELIVERED'].includes(po.status)) throw Object.assign(new Error(`Purchase order cannot be closed from ${po.status}`), { code: 'INVALID_PO_TRANSITION', statusCode: 409 });

  const totals = await tx.calculatePurchaseOrderReceiptTotals(po.id);
  const fullyDelivered = compareDecimal(totals?.ordered_quantity || '0', '0') > 0
    && compareDecimal(totals?.received_quantity || '0', totals?.ordered_quantity || '0') >= 0;
  const governedReason = String(reason || '').trim();
  if (!fullyDelivered && !governedReason) throw Object.assign(new Error('Reason is required to close a PO before full delivery'), { code: 'PO_CLOSE_REASON_REQUIRED', statusCode: 400 });

  const commitment = await tx.lockActivePoEncumbrance(po.id);
  if (commitment && compareDecimal(commitment.amount, '0') < 0) throw Object.assign(new Error('Active PO encumbrance cannot be negative'), { code: 'INVALID_PO_ENCUMBRANCE', statusCode: 409 });
  const released = commitment ? await tx.releaseCommitment(commitment.id) : null;
  if (commitment && !released) throw Object.assign(new Error('Active PO encumbrance changed while closing'), { code: 'PO_ENCUMBRANCE_CONFLICT', statusCode: 409 });
  if (released?.budget_envelope_id) await tx.synchronizeBudgetConsumedProjection(released.budget_envelope_id);

  const updated = await tx.markPurchaseOrderClosed(po.id, governedReason || null, actor.id);
  if (released && compareDecimal(released.amount, '0') > 0) await event(tx, auditService, outbox, 'BUDGET_COMMITMENT_RELEASED', updated, actor, { commitment_id: released.id, amount: released.amount });
  await event(tx, auditService, outbox, 'PO_CLOSED', updated, actor, { reason: governedReason || null });
  return { purchaseOrder: updated, commitment: released };
});
module.exports = { createPurchaseOrderFromAwards, releasePurchaseOrder, submitPurchaseOrder, approvePurchaseOrder, cancelPurchaseOrder, closePurchaseOrder };
