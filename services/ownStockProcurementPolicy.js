const PERMISSION = 'procurement.update-own-stock-requests';
const ACTIVE_STATUSES = new Set(['approved', 'fully_approved', 'ready_for_procurement', 'assigned', 'in progress', 'partially procured', 'partially_procured', 'fully procured']);
const normalize = value => String(value ?? '').trim().toLowerCase();

const isWarehouseKeeper = user =>
  normalize(user?.role).replace(/[\s_]+/g, '') === 'warehousekeeper';
const isRequester = (user, request) =>
  user?.id != null && String(user.id) === String(request.requester_id);
const sameInstitute = (user, request) =>
  user.institute_id != null && String(user.institute_id) === String(request.institute_id);

const hasOwnStockPermission = user =>
  isWarehouseKeeper(user) && user.hasPermission?.(PERMISSION) === true;

const ownsStockRequest = (user, request) =>
  hasOwnStockPermission(user) &&
  normalize(request.request_type) === 'stock' &&
  isRequester(user, request) && sameInstitute(user, request);

const hasOpenProcurementStatus = request =>
  ACTIVE_STATUSES.has(normalize(request.status)) &&
  ACTIVE_STATUSES.has(normalize(request.stored_status ?? request.status));

const canUpdateOwnStockRequest = (user, request) =>
  ownsStockRequest(user, request) &&
  hasOpenProcurementStatus(request) &&
  request.has_pending_approvals === false;

const EARLY_PERMISSION = 'procurement.register-before-final-approval';
const EARLY_STATUSES = new Set(['submitted', 'pending', 'under review', 'under_review']);
const isActivePendingApproval = approval =>
  approval.is_active && !approval.is_superseded && normalize(approval.status) === 'pending';

const canRegisterBeforeFinalApproval = (user, request) =>
  user?.hasPermission?.(EARLY_PERMISSION) === true &&
  normalize(request.request_type) === 'stock' &&
  sameInstitute(user, request) &&
  request.has_active_pending_approval === true &&
  (EARLY_STATUSES.has(normalize(request.stored_status ?? request.status)) || hasOpenProcurementStatus(request)) &&
  (isRequester(user, request) ||
    (user.id != null && String(user.id) === String(request.assigned_to)) ||
    request.is_active_procurement_approver === true);

const activePendingApprovalSql = (request, actor) => `EXISTS (
  SELECT 1 FROM approvals early_approval
  WHERE early_approval.request_id = ${request}.id AND early_approval.is_active IS TRUE
    AND NOT COALESCE(early_approval.is_superseded, false)
    AND LOWER(TRIM(early_approval.status)) = 'pending'
    ${actor ? `AND early_approval.approver_id = ${actor}` : ''}
)`;

const ownStockProcurementBlock = (user, request) => {
  if (!isWarehouseKeeper(user)) return null;
  if (!isRequester(user, request)) {
    return hasOwnStockPermission(user) && normalize(request.request_type) === 'stock' ? 'requester_mismatch' : null;
  }
  if (normalize(request.request_type) !== 'stock') {
    return hasOwnStockPermission(user) ? 'stock_only' : null;
  }
  if (!hasOwnStockPermission(user)) return 'permission_required';
  if (!sameInstitute(user, request)) return 'institute_mismatch';
  if (request.has_pending_approvals !== false) return 'approval_pending';
  if (!hasOpenProcurementStatus(request)) return 'status_ineligible';
  return null;
};

const pendingApprovalSql = request => `EXISTS (
  SELECT 1 FROM approvals stock_approval
  WHERE stock_approval.request_id = ${request}.id
    AND NOT COALESCE(stock_approval.is_superseded, false)
    AND LOWER(TRIM(stock_approval.status)) IN ('pending', 'on hold', 'hold')
)`;

module.exports = { hasOwnStockPermission, ownsStockRequest, canUpdateOwnStockRequest, ownStockProcurementBlock, pendingApprovalSql, canRegisterBeforeFinalApproval, isActivePendingApproval, activePendingApprovalSql };
