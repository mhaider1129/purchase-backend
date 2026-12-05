const PERMISSION = 'procurement.update-own-stock-requests';
const ACTIVE_STATUSES = new Set(['approved', 'assigned', 'in progress', 'partially procured', 'partially_procured', 'fully procured']);
const normalize = value => String(value ?? '').trim().toLowerCase();

const hasOwnStockPermission = user =>
  normalize(user?.role).replace(/[\s_]+/g, '') === 'warehousekeeper' &&
  user.hasPermission?.(PERMISSION) === true;

const ownsStockRequest = (user, request) =>
  hasOwnStockPermission(user) &&
  normalize(request.request_type) === 'stock' &&
  user.id != null && String(user.id) === String(request.requester_id) &&
  user.institute_id != null && String(user.institute_id) === String(request.institute_id);

const canUpdateOwnStockRequest = (user, request) =>
  ownsStockRequest(user, request) &&
  ACTIVE_STATUSES.has(normalize(request.status)) &&
  ACTIVE_STATUSES.has(normalize(request.stored_status ?? request.status)) &&
  request.has_pending_approvals === false;

const pendingApprovalSql = request => `EXISTS (
  SELECT 1 FROM approvals stock_approval
  WHERE stock_approval.request_id = ${request}.id
    AND NOT COALESCE(stock_approval.is_superseded, false)
    AND LOWER(TRIM(stock_approval.status)) IN ('pending', 'on hold')
)`;

module.exports = { hasOwnStockPermission, ownsStockRequest, canUpdateOwnStockRequest, pendingApprovalSql };
