const reporting=require('../../services/procurementReportingService');
const {effectiveRequestStatusSql,fullyPurchasedRequestSql,assignedRequestSql,assignedProcurementScopeSql,assignedHistoryStatusSql,assignedCancelledStatusSql}=require('../../services/requestFulfillmentSql');
const pool = require('../../config/db');
const createHttpError = require('../../utils/httpError');

const getCompletedAssignedRequests = async (req, res, next) => {
  const userId = req.user.id;
  const { search } = req.query;

  try {
    const params = [userId];
    let searchClause = '';

    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      searchClause = `
        AND (
          LOWER(r.justification) LIKE $${params.length}
          OR LOWER(r.request_type) LIKE $${params.length}
          OR CAST(r.id AS TEXT) LIKE $${params.length}
          OR EXISTS (
            SELECT 1 FROM public.requested_items ri
            WHERE ri.request_id = r.id
              AND LOWER(ri.item_name) LIKE $${params.length}
          )
        )`;
    }


    const result = await reporting.scopedDatabase(pool,req.user).query(
      `SELECT r.*,${reporting.recordSql('r')} AS completion,${effectiveRequestStatusSql('r')} AS status,r.status AS stored_status, p.name AS project_name,
              COALESCE(NULLIF(TRIM(r.temporary_requester_name), ''), u.name) AS requester_name,
              CASE
                WHEN NULLIF(TRIM(r.temporary_requester_name), '') IS NOT NULL THEN 'Temporary Requester'
                ELSE u.role
              END AS requester_role,
              assigned_scope.completed_item_count,
              assigned_scope.latest_completed_at,
              COALESCE(r.assigned_to, 0) <> $1 AS is_split_assignment,
              assigned_scope.finalized AS assigned_procurement_finalized,
              ${fullyPurchasedRequestSql('r')} AS fully_procured
       FROM requests r
       LEFT JOIN projects p ON r.project_id = p.id
       LEFT JOIN users u ON r.requester_id = u.id
       ${assignedProcurementScopeSql('r', '$1')}
       WHERE ${assignedRequestSql('r', '$1')}
         AND NOT ${assignedCancelledStatusSql('r')}
         AND (${assignedHistoryStatusSql('r')} OR assigned_scope.finalized)${searchClause}
       ORDER BY COALESCE(assigned_scope.latest_completed_at, r.completed_at, r.updated_at) DESC NULLS LAST`,
      params
    );

    res.json({ data: result.rows });
  } catch (err) {
    console.error('❌ Error in getCompletedAssignedRequests:', err);
    next(createHttpError(500, 'Failed to fetch completed requests'));
  }
};

module.exports = { getCompletedAssignedRequests };