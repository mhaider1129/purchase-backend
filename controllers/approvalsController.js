const { displayStatusSql } = require('../repositories/approvalRepository');
const {
  applyRequestedItemEdits,
} = require("../services/requestedItemWriteService");
// src/controllers/approvalsController.js
const pool = require("../config/db");
const {
  verifyApprovalActionToken,
} = require("../utils/emailService");
const createHttpError = require("../utils/httpError");
const ensureApprovalReminderColumn = require("../utils/ensureApprovalReminderColumn");
const ensureRequestedItemApprovalColumns = require("../utils/ensureRequestedItemApprovalColumns");
const {
  ensureWarehouseSupplyApprovalColumns,
} = require("../utils/ensureWarehouseSupplyTables");
const getColumnType = require("../utils/getColumnType");
const { assignApprover } = require("./requests/createRequestController");
const {
  fetchApprovalRoutes,
  resolveRouteDomain,
} = require("./utils/approvalRoutes");
const {
  applyAutoAssignmentForApprovedRequest,
} = require("../services/requestAutoAssignmentService");
const ensureRequestEditApprovalsTable = require("../utils/ensureRequestEditApprovalsTable");
const {
  buildMaintenanceApprovalNotification,
} = require("../utils/maintenanceNotifications");
const { REQUEST_STATUS } = require("../constants/statusCatalog");
const hodRankingGate = require("../services/procurementPriority/hodRankingGateService");
const {
  continueApprovalWorkflowAfterLevel,
} = require("../services/approvalContinuationService");

// 🧰 Helper to rollback and return error
const rollbackWithError = async (client, res, next, status, msg) => {
  await client.query("ROLLBACK");
  return next(createHttpError(status, msg));
};

// 🔘 Handle Approval Decision
const handleApprovalDecision = async (req, res, next) => {
  const { id } = req.params;
  if (!/^\d+$/.test(id)) {
    return next(createHttpError(400, "Invalid approval ID"));
  }
  const approvalId = Number(id);
  const {
    status,
    comments,
    is_urgent,
    estimated_cost: estimatedCostInput,
  } = req.body;
  // authMiddleware exposes the logged in user's id as `id`
  const approver_id = req.user.id;
  const user_role = req.user.role;

  if (!["Approved", "Rejected"].includes(status)) {
    return next(createHttpError(400, "Invalid status value"));
  }

  const sanitizedEstimatedCost =
    estimatedCostInput !== undefined &&
    estimatedCostInput !== null &&
    String(estimatedCostInput).trim() !== ""
      ? Number(String(estimatedCostInput).replace(/,/g, ""))
      : null;

  if (sanitizedEstimatedCost !== null) {
    if (Number.isNaN(sanitizedEstimatedCost) || sanitizedEstimatedCost <= 0) {
      return next(
        createHttpError(400, "estimated_cost must be a positive number"),
      );
    }

    if (
      !req.user?.hasPermission ||
      !req.user.hasPermission("procurement.update-cost")
    ) {
      return next(
        createHttpError(
          403,
          "You do not have permission to update estimated cost during approval",
        ),
      );
    }
  }

  const approverId = req.user?.id ?? null;
  if (!approverId) {
    return next(
      createHttpError(403, "Unable to identify the current approver"),
    );
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // 1. Fetch Approval Row
    const approvalRes = await client.query(
      `SELECT * FROM approvals WHERE id = $1`,
      [approvalId],
    );
    const approval = approvalRes.rows[0];
    if (!approval)
      return rollbackWithError(client, res, next, 404, "Approval not found");
    if (!["Pending", "On Hold"].includes(approval.status)) {
      return rollbackWithError(
        client,
        res,
        next,
        403,
        `This approval has already been ${approval.status.toLowerCase()}.`,
      );
    }
    if (!approval.is_active)
      return rollbackWithError(
        client,
        res,
        next,
        403,
        "This approval is not yet active for your action.",
      );
    if (approval.approver_id !== approver_id)
      return rollbackWithError(
        client,
        res,
        next,
        403,
        "You are not authorized to act on this approval.",
      );
    const isEditApproval = approval.comments === "Edit Approval";

    // 2. Fetch Request
    const requestRes = await client.query(
      `SELECT r.*, p.name AS project_name, u.email AS requester_email
       FROM requests r
       LEFT JOIN projects p ON r.project_id = p.id
       JOIN users u ON r.requester_id = u.id
       WHERE r.id = $1 FOR UPDATE OF r`,
      [approval.request_id],
    );
    const request = requestRes.rows[0];
    if (!request)
      return rollbackWithError(client, res, next, 404, "Request not found");
    if (
      String(request.status || "")
        .trim()
        .toLowerCase() === "rejected"
    )
      return rollbackWithError(
        client,
        res,
        next,
        409,
        "This request has been rejected and its approval workflow is stopped",
      );

    if (request.request_type === "Warehouse Supply") {
      await ensureWarehouseSupplyApprovalColumns(client);
    } else {
      await ensureRequestedItemApprovalColumns(client);
    }

    if (isEditApproval) {
      await ensureRequestEditApprovalsTable(client);
    }

    const routedHodRes = await client.query(
      `SELECT scm_approval.id AS scm_approval_id, scm_user.id AS scm_user_id
         FROM approvals scm_approval
         JOIN users scm_user ON scm_user.id = scm_approval.approver_id
        WHERE scm_approval.request_id = $1
          AND scm_approval.approval_level = $2
          AND scm_approval.status = 'Pending'
          AND scm_approval.is_active = FALSE
          AND UPPER(scm_user.role) = 'SCM'
        ORDER BY scm_approval.id DESC
        LIMIT 1`,
      [approval.request_id, approval.approval_level],
    );
    const routedHodContext =
      (user_role || "").toUpperCase() === "HOD"
        ? routedHodRes.rows[0] || null
        : null;

    const routeDomain = await resolveRouteDomain({
      client,
      departmentId: request.department_id,
      explicitDomain: request.request_domain,
      requestType: request.request_type,
    });

    let effectiveEstimatedCost = Number(request.estimated_cost) || 0;

    if (sanitizedEstimatedCost !== null) {
      effectiveEstimatedCost = sanitizedEstimatedCost;

      await client.query(
        `UPDATE requests
            SET estimated_cost = $1,
                updated_at = NOW()
          WHERE id = $2`,
        [sanitizedEstimatedCost, approval.request_id],
      );

      await client.query(
        `INSERT INTO request_logs (request_id, action, actor_id, comments)
         VALUES ($1, 'Estimated Cost Updated', $2, $3)`,
        [
          approval.request_id,
          approver_id,
          `SCM set estimated cost to ${sanitizedEstimatedCost}`,
        ],
      );

      request.estimated_cost = sanitizedEstimatedCost;
    }

    const routeDefinitions = await fetchApprovalRoutes({
      client,
      requestType: request.request_type,
      departmentType: routeDomain,
      amount: effectiveEstimatedCost,
    });

    const notificationsToCreate = [];
    const notificationKeySet = new Set();
    const enqueueNotification = ({
      userId,
      title,
      message,
      link,
      metadata,
    }) => {
      if (userId == null) {
        return;
      }
      const parsedId = Number(userId);
      if (!Number.isInteger(parsedId)) {
        return;
      }

      const trimmedMessage = typeof message === "string" ? message.trim() : "";
      if (!trimmedMessage) {
        return;
      }

      const trimmedTitle = typeof title === "string" ? title.trim() : null;
      const normalizedLink = typeof link === "string" ? link.trim() : null;
      const key = `${parsedId}|${trimmedTitle || ""}|${trimmedMessage}|${normalizedLink || ""}`;

      if (notificationKeySet.has(key)) {
        return;
      }

      notificationKeySet.add(key);
      notificationsToCreate.push({
        userId: parsedId,
        title: trimmedTitle,
        message: trimmedMessage,
        link: normalizedLink,
        metadata,
      });
    };

    const initiatingTechnicianId =
      Number(request.initiated_by_technician_id) || null;
    let technicianEmail = null;
    if (request.request_type === "Maintenance" && initiatingTechnicianId) {
      const techRes = await client.query(
        `SELECT email FROM users WHERE id = $1`,
        [initiatingTechnicianId],
      );
      technicianEmail = techRes.rows[0]?.email || null;
    }

    // Refresh after the request lock: a concurrent decision may have committed.
    const current = (
      await client.query(
        "SELECT * FROM approvals WHERE id=$1 AND request_id=$2 FOR UPDATE",
        [approvalId, request.id],
      )
    ).rows[0];
    if (
      !current ||
      !["Pending", "On Hold"].includes(current.status) ||
      !current.is_active ||
      current.approver_id !== approver_id
    )
      return rollbackWithError(
        client,
        res,
        next,
        409,
        "Approval changed; reload before deciding",
      );
    Object.assign(approval, current);
    const queueEmail = (to, subject, message) =>
      require("../services/workflowNotificationService").email(client, {
        requestId: approval.request_id,
        to,
        subject,
        message,
        operationKey: `decision:${approval.id}:${status}`,
      });
    const flushNotices = async () => {
      for (const n of notificationsToCreate)
        await require("../services/workflowNotificationService").notice(
          client,
          {
            ...n,
            requestId: approval.request_id,
            operationKey: `decision:${approval.id}:${status}`,
          },
        );
    };
    const recordDecision = () =>
      require("../services/auditService").writeAuditEvent({
        client,
        entityType: "approval",
        entityId: approval.id,
        requestId: approval.request_id,
        instituteId: request.institute_id,
        actorUserId: approver_id,
        action: "APPROVAL_DECIDED",
        beforeData: { status: approval.status, is_active: approval.is_active },
        afterData: { status, is_active: false },
        reason: comments,
        operationKey: `approval-decision:${approval.id}:${status}`,
      });
    // 3. HOD Role Validation
    if (
      user_role === "HOD" &&
      req.user.department_id !== request.department_id &&
      !routedHodContext
    ) {
      return rollbackWithError(
        client,
        res,
        next,
        403,
        "Only the HOD of the same department can approve this request",
      );
    }

    // 4. Validate Role Against Approval Route
    const routeForLevel = routeDefinitions.find(
      (route) => route.approval_level === approval.approval_level,
    );
    const expectedRole = routeForLevel?.role || null;
    if (
      expectedRole &&
      expectedRole.trim().toUpperCase() !== (user_role || "").toUpperCase() &&
      !routedHodContext
    ) {
      return rollbackWithError(
        client,
        res,
        next,
        403,
        `Only users with role '${expectedRole}' can approve at this level.`,
      );
    }

    // 5. Ensure Previous Approvals Are Completed
    if (approval.approval_level > 1) {
      const prevRes = await client.query(
        `SELECT id FROM approvals WHERE request_id = $1 AND approval_level < $2 AND status != 'Approved'`,
        [approval.request_id, approval.approval_level],
      );
      if (prevRes.rows.length > 0) {
        return rollbackWithError(
          client,
          res,
          next,
          403,
          "Previous level approvals are still pending.",
        );
      }
    }

    // 6. Update Approval Decision
    const shouldMarkUrgent = (() => {
      if (is_urgent === undefined || is_urgent === null) return false;
      if (typeof is_urgent === "boolean") return is_urgent;
      if (typeof is_urgent === "number") return is_urgent !== 0;
      if (typeof is_urgent === "string") {
        const normalized = is_urgent.trim().toLowerCase();
        if (normalized === "") return false;
        return ["true", "1", "yes", "y", "on", "urgent"].includes(normalized);
      }
      return false;
    })();

    await client.query(
      `UPDATE approvals
      SET status = $1,
          comments = $2,
          approved_at = NOW(),
          is_active = FALSE,
          is_urgent = CASE WHEN $4 THEN TRUE ELSE is_urgent END
          WHERE id = $3`,
      [status, comments || null, approvalId, shouldMarkUrgent],
    );

    const wasAlreadyUrgent = request.is_urgent === true;

    if (shouldMarkUrgent && !wasAlreadyUrgent) {
      await client.query(
        `UPDATE requests
            SET is_urgent = TRUE,
                updated_at = NOW()
          WHERE id = $1`,
        [approval.request_id],
      );

      await client.query(
        `INSERT INTO request_logs (request_id, action, actor_id, comments)
         VALUES ($1, 'Marked as Urgent', $2, 'Request flagged as urgent by approver')`,
        [approval.request_id, approver_id],
      );

      request.is_urgent = true;
    }

    if (status === "Approved")
      await require("../services/procurementPriority/departmentPriorityCoverageService").recordDepartmentHodApproval(
        {
          client,
          request: { ...request, id: approval.request_id },
          approvalId,
          actor: req.user,
        },
      );

    // 7. Insert Audit Logs
    await client.query(
      `
      INSERT INTO request_logs (request_id, action, actor_id, comments)
      VALUES ($1, $2, $3, $4)
    `,
      [
        approval.request_id,
        `Approval ${status}`,
        approver_id,
        comments || null,
      ],
    );

    await client.query(
      `INSERT INTO approval_logs (approval_id, request_id, approver_id, action, comments)
      VALUES ($1, $2, $3, $4, $5)`,
      [approvalId, approval.request_id, approver_id, status, comments || null],
    );

    // Warehouse Managers can divert in-stock items to warehouse fulfillment while
    // rejecting them from the purchase workflow. When every requested item was
    // diverted, their decision is the terminal step regardless of whether the
    // request-level decision is Approve or Reject.
    let closedAsAvailableInStock = false;
    if (
      (user_role || "").toUpperCase() === "WAREHOUSEMANAGER" &&
      request.request_type !== "Warehouse Supply"
    ) {
      const inStockItemsRes = await client.query(
        `SELECT
           COUNT(*) AS total,
           COUNT(*) FILTER (
             WHERE ri.approval_status = 'Rejected'
               AND EXISTS (
                 SELECT 1
                   FROM public.warehouse_supply_items wsi
                  WHERE wsi.requested_item_id = ri.id
               )
           ) AS available_in_stock
         FROM public.requested_items ri
         WHERE ri.request_id = $1`,
        [approval.request_id],
      );
      const inStockSummary = inStockItemsRes.rows[0] || {};
      const totalItems = Number(inStockSummary.total || 0);
      closedAsAvailableInStock =
        totalItems > 0 &&
        Number(inStockSummary.available_in_stock || 0) === totalItems;

      if (closedAsAvailableInStock) {
        await client.query(
          `UPDATE approvals
              SET is_active = FALSE,
                  updated_at = NOW()
            WHERE request_id = $1
              AND id <> $2
              AND status IN ('Pending', 'On Hold')`,
          [approval.request_id, approvalId],
        );

        await client.query(
          `INSERT INTO request_logs (request_id, action, actor_id, comments)
           VALUES ($1, 'Request closed - Available in Stock', $2, $3)`,
          [
            approval.request_id,
            approver_id,
            "All requested items were rejected from purchasing and diverted to warehouse fulfillment",
          ],
        );
      }
    }

    if (isEditApproval) {
      const editRes = await client.query(
        `SELECT id, payload
           FROM request_edit_approvals
          WHERE approval_id = $1
            AND status = 'Pending'
          FOR UPDATE`,
        [approvalId],
      );

      const pendingEdit = editRes.rows[0] || null;
      if (!pendingEdit) {
        return rollbackWithError(
          client,
          res,
          next,
          404,
          "Pending edit request not found",
        );
      }

      if (status === "Approved") {
        const payload = pendingEdit.payload || {};
        const editedItems = Array.isArray(payload.items) ? payload.items : [];
        const editedEstimatedCost = Number(payload.estimated_cost) || 0;

        await client.query(
          `UPDATE requests
              SET justification = $1,
                  estimated_cost = $2,
                  updated_at = NOW(),
                  temporary_requester_name = $3,
                  project_id = $4,
                  supply_warehouse_id = $5,
                  department_id = $6,
                  section_id = $7
            WHERE id = $8`,
          [
            payload.justification || null,
            editedEstimatedCost,
            payload.temporary_requester_name || null,
            payload.project_id || null,
            payload.supply_warehouse_id || null,
            payload.department_id || request.department_id || null,
            payload.section_id || null,
            approval.request_id,
          ],
        );

        if (request.request_type === "Warehouse Supply") {
          await client.query(
            `DELETE FROM warehouse_supply_items WHERE request_id = $1`,
            [approval.request_id],
          );

          for (const item of editedItems) {
            await client.query(
              `INSERT INTO warehouse_supply_items (request_id, item_name, quantity)
                 VALUES ($1, $2, $3)`,
              [approval.request_id, item.item_name, item.quantity],
            );
          }
        } else {
          await applyRequestedItemEdits(
            client,
            approval.request_id,
            editedItems,
            req.user,
          );
        }

        await client.query(
          `UPDATE request_edit_approvals
              SET status = 'Approved',
                  decided_at = NOW()
            WHERE id = $1`,
          [pendingEdit.id],
        );

        await client.query(
          `INSERT INTO request_logs (request_id, action, actor_id, comments)
           VALUES ($1, 'Edit Approval Approved', $2, $3)`,
          [
            approval.request_id,
            approver_id,
            comments || "SCM approved the submitted edit",
          ],
        );
      } else {
        await client.query(
          `UPDATE request_edit_approvals
              SET status = 'Rejected',
                  decided_at = NOW()
            WHERE id = $1`,
          [pendingEdit.id],
        );

        await client.query(
          `INSERT INTO request_logs (request_id, action, actor_id, comments)
           VALUES ($1, 'Edit Approval Rejected', $2, $3)`,
          [
            approval.request_id,
            approver_id,
            comments || "SCM rejected the submitted edit",
          ],
        );
      }

      if (notificationsToCreate.length > 0) {
        await flushNotices();
      }

      await recordDecision();
      await client.query("COMMIT");

      return res.json({
        message: `✅ Edit approval ${status.toLowerCase()} successfully`,
        updatedRequestStatus: request.status || "Submitted",
        editApproval: true,
      });
    }

    if (request.request_type === "Maintenance" && initiatingTechnicianId) {
      const technicianNotification = buildMaintenanceApprovalNotification({
        requestId: approval.request_id,
        role: user_role,
        level: approval.approval_level,
        status,
      });
      enqueueNotification({
        userId: initiatingTechnicianId,
        title: technicianNotification.title,
        message: technicianNotification.message,
        link: `/requests/${approval.request_id}`,
        metadata: {
          requestId: approval.request_id,
          requestType: request.request_type,
          action: technicianNotification.action,
          approvalRole: technicianNotification.approvalLabel,
          level: approval.approval_level,
          approvalId,
          approverId: approver_id,
        },
      });
    }

    if (routedHodContext && !closedAsAvailableInStock) {
      if (status === "Approved") {
        const resumedScmRes = await client.query(
          `UPDATE approvals
              SET is_active = TRUE,
                  updated_at = NOW()
            WHERE id = $1
              AND status = 'Pending'
            RETURNING id, approver_id`,
          [routedHodContext.scm_approval_id],
        );

        if (resumedScmRes.rowCount > 0) {
          const resumedScm = resumedScmRes.rows[0];
          await client.query(
            `INSERT INTO request_logs (request_id, action, actor_id, comments)
             VALUES ($1, 'SCM approval resumed', $2, $3)`,
            [
              approval.request_id,
              approver_id,
              "Routed HOD approved the request; SCM can now continue the review",
            ],
          );

          await client.query(
            `INSERT INTO approval_logs (approval_id, request_id, approver_id, action, comments)
             VALUES ($1, $2, $3, 'Resumed', $4)`,
            [
              resumedScm.id,
              approval.request_id,
              approver_id,
              "Routed HOD approved the request; SCM approval is active again",
            ],
          );

          enqueueNotification({
            userId: resumedScm.approver_id,
            title: "HOD review complete",
            message: `The routed HOD approved request ${approval.request_id}. Your SCM approval step is active again.`,
            link: `/requests/${approval.request_id}`,
            metadata: {
              requestId: approval.request_id,
              requestType: request.request_type,
              action: "scm_approval_resumed",
            },
          });
        }
      } else if (status === "Rejected") {
        await client.query(
          `UPDATE approvals
              SET is_active = FALSE,
                  updated_at = NOW()
            WHERE request_id = $1
              AND id <> $2
              AND status = 'Pending'`,
          [approval.request_id, approvalId],
        );

        await client.query(
          `INSERT INTO request_logs (request_id, action, actor_id, comments)
           VALUES ($1, 'Routed HOD rejected request', $2, $3)`,
          [
            approval.request_id,
            approver_id,
            "Approval cycle stopped because the routed HOD rejected the request",
          ],
        );
      }
    }

    let rankingGate = null;
    let continuationResult = null;
    // 8. Activate Next Approval Step (only when approved)
    if (status === "Approved" && !closedAsAvailableInStock) {
      const sameLevelPendingRes = await client.query(
        `SELECT COUNT(*) AS pending_count
           FROM approvals
          WHERE request_id = $1
            AND approval_level = $2
            AND status = 'Pending'`,
        [approval.request_id, approval.approval_level],
      );

      const pendingAtCurrentLevel = Number(
        sameLevelPendingRes.rows?.[0]?.pending_count || 0,
      );

      if (
        (user_role || "").toUpperCase() === "HOD" &&
        String(req.user.department_id) === String(request.department_id)
      ) {
        rankingGate = await hodRankingGate.findGate({
          client,
          request: { ...request, id: approval.request_id },
          approvalLevel: approval.approval_level,
          actorId: approver_id,
          force: true,
        });
        if (rankingGate)
          await hodRankingGate.auditGate({
            client,
            request: { ...request, id: approval.request_id },
            approval,
            actorId: approver_id,
            gate: rankingGate,
          });
      }
      // Priority placement follows the recorded approval. A closed browser or
      // failed queue load must not leave the clinical approval route stranded.
      if (pendingAtCurrentLevel === 0) {
        continuationResult = await continueApprovalWorkflowAfterLevel({
          client,
          request: { ...request, id: approval.request_id },
          approval,
          actorId: approver_id,
          routeDefinitions,
          routeDomain,
          technicianEmail,
          enqueueNotification,
        });
      }
    }

    // 9. Check Final Request Status
    const statusesRes = await client.query(
      `SELECT status FROM approvals WHERE request_id = $1`,
      [approval.request_id],
    );
    const statuses = statusesRes.rows.map((row) => row.status);

    let newStatus = null;
    if (closedAsAvailableInStock) newStatus = REQUEST_STATUS.AVAILABLE_IN_STOCK;
    else if (statuses.includes("Rejected")) newStatus = "Rejected";
    else if (continuationResult?.requestStatus === "Approved")
      newStatus = "Approved";

    let itemSummary = null;
    const itemSummaryTable =
      request.request_type === "Warehouse Supply"
        ? "warehouse_supply_items"
        : "requested_items";

    const summaryRes = await client.query(
      `SELECT
         COUNT(*) FILTER (WHERE approval_status = 'Approved') AS approved,
         COUNT(*) FILTER (WHERE approval_status = 'Rejected') AS rejected,
         COUNT(*) FILTER (
           WHERE approval_status IS NULL OR approval_status = 'Pending'
         ) AS pending
       FROM public.${itemSummaryTable}
       WHERE request_id = $1`,
      [approval.request_id],
    );

    if (summaryRes.rowCount > 0) {
      const summaryRow = summaryRes.rows[0];
      itemSummary = {
        approved: Number(summaryRow.approved || 0),
        rejected: Number(summaryRow.rejected || 0),
        pending: Number(summaryRow.pending || 0),
      };
    }

    if (newStatus && continuationResult?.requestStatus !== newStatus) {
      await client.query(
        `
        UPDATE requests SET status = $1, updated_at = NOW()
        WHERE id = $2
      `,
        [newStatus, approval.request_id],
      );

      await client.query(
        `
        INSERT INTO request_logs (request_id, action, actor_id, comments)
        VALUES ($1, $2, $3, NULL)
      `,
        [approval.request_id, `Request marked ${newStatus}`, approver_id],
      );

      const statusLower = newStatus.toLowerCase();
      const requesterMessage = closedAsAvailableInStock
        ? `Your ${request.request_type} request (ID: ${approval.request_id}) was closed because all items are available in warehouse stock.`
        : `Your ${request.request_type} request (ID: ${approval.request_id}) has been ${statusLower}.`;

      enqueueNotification({
        userId: request.requester_id,
        title: `Request ${approval.request_id} ${statusLower}`,
        message: requesterMessage,
        link: `/requests/${approval.request_id}`,
        metadata: {
          requestId: approval.request_id,
          requestType: request.request_type,
          action: closedAsAvailableInStock
            ? "request_available_in_stock"
            : newStatus === "Approved"
              ? "request_approved"
              : "request_rejected",
        },
      });

      if (newStatus === "Approved") {
        const autoAssignment = await applyAutoAssignmentForApprovedRequest(
          client,
          {
            ...request,
            id: approval.request_id,
          },
          approver_id,
        );

        if (autoAssignment?.assigned_request) {
          request.assigned_to = autoAssignment.assigned_request.assigned_to;
        }
      }

      if (request.requester_email) {
        await queueEmail(
          request.requester_email,
          `Your purchase request ${approval.request_id} has been ${newStatus}`,
          `${requesterMessage}\nLog in to view the full details.`,
        );
      }

      if (newStatus === "Approved") {
        if (
          request.request_type === "Maintenance" &&
          request.initiated_by_technician_id &&
          technicianEmail
        ) {
          enqueueNotification({
            userId: request.initiated_by_technician_id,
            title: `Maintenance request ${approval.request_id} approved`,
            message: `The maintenance request you initiated (ID: ${approval.request_id}) has been approved.`,
            link: `/requests/${approval.request_id}`,
            metadata: {
              requestId: approval.request_id,
              requestType: request.request_type,
              action: "maintenance_approved",
            },
          });

          await queueEmail(
            technicianEmail,
            `Maintenance request ${approval.request_id} approved`,
            `The maintenance request you initiated (ID: ${approval.request_id}) has received final approval.\nYou can follow up with the requesting department for fulfillment.`,
          );
        }

        const { rows: scmRows } = await client.query(
          `SELECT id, email
             FROM users
            WHERE role = 'SCM'
              AND is_active = true
              AND ($1::INT IS NULL OR department_id = $1) AND institute_id=$2`,
          [request.department_id || null, request.institute_id],
        );

        const scmEmails = scmRows.map((row) => row.email).filter(Boolean);
        if (scmEmails.length > 0) {
          await queueEmail(
            scmEmails,
            `Request ${approval.request_id} fully approved`,
            `All approvals for ${request.request_type} request ${approval.request_id} are complete.\nYou can proceed with procurement activities.`,
          );
        }

        scmRows
          .filter((row) => Number.isInteger(row.id))
          .forEach((row) => {
            enqueueNotification({
              userId: row.id,
              title: `Request ${approval.request_id} fully approved`,
              message: `All approvals for ${request.request_type} request ${approval.request_id} are complete and ready for assignment.`,
              link: `/requests/${approval.request_id}`,
              metadata: {
                requestId: approval.request_id,
                requestType: request.request_type,
                action: "request_ready_for_assignment",
              },
            });
          });
      }
    }

    if (notificationsToCreate.length > 0) {
      await flushNotices();
    }

    await recordDecision();
    await client.query("COMMIT");

    res.json({
      message: rankingGate
        ? "Approval recorded; place this request in the department priority list"
        : `✅ Approval ${status.toLowerCase()} successfully`,
      updatedRequestStatus: newStatus || "Pending",
      itemApprovalSummary: itemSummary,
      workflowState: rankingGate?.state || null,
      rankingGate,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("❌ Approval decision failed:", err);
    next(err);
  } finally {
    client.release();
  }
};

// 🔘 Allow approver to place an approval on hold or resume it
const setApprovalHoldStatus = async (req, res, next) => {
  const { id } = req.params;
  const { on_hold: onHoldFlag, status: statusInput, comments } = req.body;

  if (!/^\d+$/.test(id)) {
    return next(createHttpError(400, "Invalid approval ID"));
  }

  const approverId = req.user?.id ?? null;
  if (!Number.isInteger(approverId)) {
    return next(
      createHttpError(403, "Unable to identify the current approver"),
    );
  }

  const normalizedStatus =
    typeof statusInput === "string" ? statusInput.trim().toLowerCase() : null;

  let targetStatus = null;
  if (typeof onHoldFlag === "boolean") {
    targetStatus = onHoldFlag ? "On Hold" : "Pending";
  } else if (normalizedStatus === "on hold" || normalizedStatus === "hold") {
    targetStatus = "On Hold";
  } else if (normalizedStatus === "pending" || normalizedStatus === "resume") {
    targetStatus = "Pending";
  }

  if (!targetStatus) {
    return next(
      createHttpError(
        400,
        'Provide on_hold flag or status field with "On Hold" or "Pending" to update hold state',
      ),
    );
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const { rows } = await client.query(
      `SELECT id, request_id, approver_id, status, is_active
         FROM approvals
        WHERE id = $1
        FOR UPDATE`,
      [Number(id)],
    );

    const approval = rows[0];

    if (!approval) {
      return rollbackWithError(client, res, next, 404, "Approval not found");
    }

    if (approval.approver_id !== approverId) {
      return rollbackWithError(
        client,
        res,
        next,
        403,
        "You are not authorized to update this approval.",
      );
    }

    if (!approval.is_active) {
      return rollbackWithError(
        client,
        res,
        next,
        403,
        "This approval is not active for your action.",
      );
    }

    if (["Approved", "Rejected"].includes(approval.status)) {
      return rollbackWithError(
        client,
        res,
        next,
        403,
        "Completed approvals cannot be placed on hold or resumed.",
      );
    }

    if (approval.status === targetStatus) {
      await client.query("ROLLBACK");
      return res.json({
        message:
          targetStatus === "On Hold"
            ? "Approval is already on hold."
            : "Approval is already pending.",
        status: targetStatus,
      });
    }

    await client.query(
      `UPDATE approvals
          SET status = $1,
              comments = CASE WHEN $2::TEXT IS NOT NULL THEN $2 ELSE comments END,
              approved_at = NULL,
              updated_at = NOW(),
              is_active = TRUE
        WHERE id = $3`,
      [targetStatus, comments || null, approval.id],
    );

    const actionLabel =
      targetStatus === "On Hold"
        ? "Approval placed on hold"
        : "Approval resumed";
    const approvalActionLabel =
      targetStatus === "On Hold" ? "On Hold" : "Resumed";

    await client.query(
      `INSERT INTO request_logs (request_id, action, actor_id, comments)
       VALUES ($1, $2, $3, $4)`,
      [approval.request_id, actionLabel, approverId, comments || null],
    );

    await client.query(
      `INSERT INTO approval_logs (approval_id, request_id, approver_id, action, comments)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        approval.id,
        approval.request_id,
        approverId,
        approvalActionLabel,
        comments || null,
      ],
    );

    await client.query("COMMIT");

    res.json({
      message:
        targetStatus === "On Hold"
          ? "Approval placed on hold"
          : "Approval resumed for review",
      status: targetStatus,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("❌ Failed to update approval hold status:", err);
    next(err);
  } finally {
    client.release();
  }
};

const buildItemApprovalComments = ({
  existingComments,
  incomingComments,
  existingApprovedBy,
  currentApproverId,
}) => {
  const normalizedIncoming = String(incomingComments ?? "").trim();
  const normalizedExisting = String(existingComments ?? "").trim();

  if (!normalizedIncoming) {
    return normalizedExisting || null;
  }

  const existingApprover =
    existingApprovedBy != null ? String(existingApprovedBy) : null;
  const currentApprover =
    currentApproverId != null ? String(currentApproverId) : null;

  if (
    !normalizedExisting ||
    !existingApprover ||
    existingApprover === currentApprover
  ) {
    return normalizedIncoming;
  }

  return `${normalizedExisting}

Approver ${currentApprover || "current"}: ${normalizedIncoming}`;
};

// 🔘 Allow approvers to record decisions for individual items before final approval
const updateApprovalItems = async (req, res, next) => {
  const { id } = req.params;
  if (!/^\d+$/.test(id)) {
    return next(createHttpError(400, "Invalid approval ID"));
  }

  const items = Array.isArray(req.body.items) ? req.body.items : null;
  if (!items || items.length === 0) {
    return next(createHttpError(400, "At least one item decision is required"));
  }

  const rawApproverId = req.user?.id;
  const approverId = rawApproverId ?? null;
  const approverIdAsString =
    rawApproverId != null ? String(rawApproverId) : null;

  let approverIdAsInteger = null;
  if (typeof rawApproverId === "number" && Number.isInteger(rawApproverId)) {
    approverIdAsInteger = rawApproverId;
  } else if (typeof rawApproverId === "string" && /^\d+$/.test(rawApproverId)) {
    approverIdAsInteger = Number.parseInt(rawApproverId, 10);
  }
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const approvalRes = await client.query(
      `SELECT id, request_id, approver_id, status, is_active
         FROM approvals
         WHERE id = $1
         FOR UPDATE`,
      [Number(id)],
    );

    const approval = approvalRes.rows[0];
    if (!approval) {
      await client.query("ROLLBACK");
      return next(createHttpError(404, "Approval not found"));
    }

    const approvalApproverId =
      approval.approver_id != null ? String(approval.approver_id) : null;

    if ((approvalApproverId ?? "") !== (approverIdAsString ?? "")) {
      await client.query("ROLLBACK");
      return next(
        createHttpError(
          403,
          "You are not authorized to update items for this approval",
        ),
      );
    }

    if (!approval.is_active || approval.status !== "Pending") {
      await client.query("ROLLBACK");
      return next(
        createHttpError(
          403,
          "Only active pending approvals can update item decisions",
        ),
      );
    }

    const requestRes = await client.query(
      `SELECT request_type, estimated_cost FROM requests WHERE id = $1`,
      [approval.request_id],
    );

    if (requestRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return next(createHttpError(404, "Associated request not found"));
    }

    const requestType = requestRes.rows[0].request_type;
    const isWarehouseSupply = requestType === "Warehouse Supply";
    const requestEstimatedCost = Number(
      requestRes.rows[0]?.estimated_cost || 0,
    );

    if (isWarehouseSupply) {
      await ensureWarehouseSupplyApprovalColumns(client);
    } else {
      await ensureRequestedItemApprovalColumns(client);

      // A Warehouse Manager can convert purchase lines in this endpoint. The
      // destination table may still be on the legacy schema even though the
      // source is a regular purchase request, so prepare it before any item
      // updates are attempted. Otherwise the later requested_item_id insert
      // fails and rolls the entire item-decision transaction back with a 500.
      if (items.some((item) => Boolean(item?.convert_to_warehouse_supply))) {
        await ensureWarehouseSupplyApprovalColumns(client);
      }
    }

    const targetTable = isWarehouseSupply
      ? "warehouse_supply_items"
      : "requested_items";

    const statusMap = {
      approved: "Approved",
      rejected: "Rejected",
      pending: "Pending",
    };

    const updatedItems = [];
    const convertedWarehouseSupplyItems = [];
    const quantityChanges = [];
    const summaryAdjustments = { Approved: 0, Rejected: 0, Pending: 0 };
    const lockedItems = [];
    const seenItemIds = new Set();

    const approvedByColumnTypeRaw = await getColumnType(
      "public",
      targetTable,
      "approved_by",
      client,
    );

    const approvedByColumnType = approvedByColumnTypeRaw
      ? approvedByColumnTypeRaw.toLowerCase()
      : null;

    const approvedByPrefersString =
      approvedByColumnType &&
      ["uuid", "text", "varchar", "character varying"].includes(
        approvedByColumnType,
      );

    const approvedByPrefersInteger =
      approvedByColumnType &&
      ["integer", "int4", "bigint", "int8", "smallint", "int2"].includes(
        approvedByColumnType,
      );

    const resolvedApproverValue = approvedByPrefersString
      ? (approverIdAsString ?? null)
      : approvedByPrefersInteger
        ? (approverIdAsInteger ?? null)
        : (approverIdAsInteger ?? approverIdAsString ?? null);

    const approvedByParameterCast = (() => {
      if (!approvedByColumnType) return "::INTEGER";
      if (["uuid"].includes(approvedByColumnType)) return "::UUID";
      if (
        ["text", "varchar", "character varying"].includes(approvedByColumnType)
      )
        return "::TEXT";
      if (["bigint", "int8"].includes(approvedByColumnType)) return "::BIGINT";
      if (["smallint", "int2"].includes(approvedByColumnType))
        return "::SMALLINT";
      return "::INTEGER";
    })();

    for (const itemDecision of items) {
      const rawItemId = itemDecision?.item_id ?? itemDecision?.id;
      if (!/^\d+$/.test(String(rawItemId || ""))) {
        await client.query("ROLLBACK");
        return next(
          createHttpError(400, "Each item must include a valid numeric id"),
        );
      }

      const itemId = Number(rawItemId);
      if (seenItemIds.has(itemId)) {
        continue;
      }
      seenItemIds.add(itemId);

      const normalizedStatus = String(itemDecision.status || "")
        .trim()
        .toLowerCase();
      const convertToWarehouseSupply = Boolean(
        itemDecision.convert_to_warehouse_supply,
      );
      const finalStatus = convertToWarehouseSupply
        ? "Rejected"
        : statusMap[normalizedStatus];

      if (!finalStatus) {
        await client.query("ROLLBACK");
        return next(createHttpError(400, "Invalid item status supplied"));
      }

      const itemRes = await client.query(
        isWarehouseSupply
          ? `SELECT id, item_name, quantity, approval_status, approval_comments, approved_by, NULL::numeric AS unit_cost, NULL::numeric AS total_cost
               FROM public.warehouse_supply_items
              WHERE id = $1 AND request_id = $2
              FOR UPDATE`
          : `SELECT id, item_name, quantity, unit_cost, total_cost, approval_status, approval_comments, approved_by
               FROM public.requested_items
              WHERE id = $1 AND request_id = $2
              FOR UPDATE`,
        [itemId, approval.request_id],
      );

      if (itemRes.rowCount === 0) {
        await client.query("ROLLBACK");
        return next(
          createHttpError(
            404,
            `Requested item ${itemId} not found for this request`,
          ),
        );
      }

      const existingItem = itemRes.rows[0];
      const existingApprovedBy = existingItem.approved_by;
      const existingApprovedByNormalized =
        existingApprovedBy != null ? String(existingApprovedBy) : null;
      const resolvedApproverValueNormalized =
        resolvedApproverValue != null ? String(resolvedApproverValue) : null;

      const isLockedRejected =
        existingItem.approval_status === "Rejected" &&
        existingApprovedByNormalized != null &&
        existingApprovedByNormalized !==
          (resolvedApproverValueNormalized ?? "");

      if (isLockedRejected) {
        lockedItems.push({
          id: existingItem.id,
          approval_status: existingItem.approval_status,
        });
        continue;
      }

      const rawQuantity = itemDecision.quantity;
      let parsedQuantity = null;
      let quantityChanged = false;
      const previousQuantity = Number(existingItem.quantity);
      const existingStatus = existingItem.approval_status || "Pending";

      if (
        rawQuantity !== undefined &&
        rawQuantity !== null &&
        rawQuantity !== ""
      ) {
        const numericQuantity = Number(rawQuantity);
        if (!Number.isFinite(numericQuantity) || numericQuantity <= 0) {
          await client.query("ROLLBACK");
          return next(
            createHttpError(400, "Quantity must be a positive number"),
          );
        }

        if (!Number.isInteger(numericQuantity)) {
          await client.query("ROLLBACK");
          return next(createHttpError(400, "Quantity must be a whole number"));
        }

        parsedQuantity = numericQuantity;
        quantityChanged = parsedQuantity !== Number(existingItem.quantity);
      }

      const isFinalDecision =
        finalStatus === "Approved" || finalStatus === "Rejected";
      const statusChanged = finalStatus !== existingStatus;

      if (quantityChanged) {
        // Quantity may be integer while unit_cost is numeric. Cast both uses of
        // the shared parameter so PostgreSQL does not infer conflicting types.
        const quantityUpdateRes = await client.query(
          isWarehouseSupply
            ? `UPDATE public.warehouse_supply_items
                 SET quantity = $1,
                     updated_at = NOW()
               WHERE id = $2 AND request_id = $3
               RETURNING quantity`
            : `UPDATE public.requested_items
                 SET quantity = $1::numeric,
                     total_cost = CASE WHEN unit_cost IS NOT NULL THEN unit_cost * $1::numeric ELSE NULL END
               WHERE id = $2 AND request_id = $3
               RETURNING quantity, unit_cost, total_cost`,
          [parsedQuantity, itemId, approval.request_id],
        );

        const updatedRow = quantityUpdateRes.rows[0];
        existingItem.quantity = updatedRow?.quantity ?? parsedQuantity;
        if (!isWarehouseSupply) {
          existingItem.unit_cost =
            updatedRow?.unit_cost ?? existingItem.unit_cost;
          existingItem.total_cost =
            updatedRow?.total_cost ?? existingItem.total_cost;
        }

        quantityChanges.push({
          id: existingItem.id,
          item_name: existingItem.item_name,
          previous_quantity: previousQuantity,
          updated_quantity: parsedQuantity,
        });
      }

      const approvedByValue = isFinalDecision ? resolvedApproverValue : null;

      if (convertToWarehouseSupply) {
        if (isWarehouseSupply) {
          await client.query("ROLLBACK");
          return next(
            createHttpError(
              400,
              "Warehouse supply items cannot be converted again",
            ),
          );
        }
        if ((req.user?.role || "").toUpperCase() !== "WAREHOUSEMANAGER") {
          await client.query("ROLLBACK");
          return next(
            createHttpError(
              403,
              "Only Warehouse Managers can convert purchase items to warehouse supply requests",
            ),
          );
        }
        if (!Number.isInteger(req.user?.warehouse_id)) {
          await client.query("ROLLBACK");
          return next(
            createHttpError(
              400,
              "Your user account must be linked to a warehouse to convert items",
            ),
          );
        }
        convertedWarehouseSupplyItems.push({
          item_id: itemId,
          item_name: existingItem.item_name,
          quantity: parsedQuantity ?? existingItem.quantity,
        });
      }

      const nextApprovalComments = buildItemApprovalComments({
        existingComments: existingItem.approval_comments,
        incomingComments: convertToWarehouseSupply
          ? itemDecision.comments ||
            "Converted to warehouse supply request because stock is available."
          : itemDecision.comments,
        existingApprovedBy: existingItem.approved_by,
        currentApproverId: resolvedApproverValue,
      });

      const updateRes = await client.query(
        isWarehouseSupply
          ? `UPDATE public.warehouse_supply_items
               SET approval_status = $1,
                   approval_comments = $2,
                   approved_by = $3${approvedByParameterCast},
                   approved_at = CASE WHEN $3${approvedByParameterCast} IS NOT NULL THEN NOW() ELSE NULL END,
                   updated_at = NOW()
             WHERE id = $4 AND request_id = $5
             RETURNING id, item_name, approval_status, approval_comments, approved_at, approved_by, quantity, NULL::numeric AS total_cost, NULL::numeric AS unit_cost`
          : `UPDATE public.requested_items
               SET approval_status = $1,
                   approval_comments = $2,
                   approved_by = $3${approvedByParameterCast},
                   approved_at = CASE WHEN $3${approvedByParameterCast} IS NOT NULL THEN NOW() ELSE NULL END
             WHERE id = $4 AND request_id = $5
             RETURNING id, item_name, approval_status, approval_comments, approved_at, approved_by, quantity, total_cost, unit_cost`,
        [
          finalStatus,
          nextApprovalComments,
          approvedByValue,
          itemId,
          approval.request_id,
        ],
      );

      const updated = updateRes.rows[0];
      updatedItems.push({
        id: updated.id,
        item_name: updated.item_name,
        approval_status: updated.approval_status,
        approval_comments: updated.approval_comments,
        approved_at: updated.approved_at,
        approved_by: updated.approved_by,
        quantity: updated.quantity,
        total_cost: updated.total_cost,
        unit_cost: updated.unit_cost,
        converted_to_warehouse_supply: convertToWarehouseSupply,
      });

      if (statusChanged) {
        summaryAdjustments[finalStatus] += 1;
      }
    }

    let warehouseSupplyRequestId = null;
    if (convertedWarehouseSupplyItems.length > 0) {
      const originalReqRes = await client.query(
        `SELECT requester_id, department_id, institute_id, section_id, project_id, request_domain, justification
           FROM requests WHERE id = $1`,
        [approval.request_id],
      );
      const originalReq = originalReqRes.rows[0];
      const wsReqRes = await client.query(
        `INSERT INTO requests (
            request_type, requester_id, department_id, institute_id, section_id, justification,
            estimated_cost, request_domain, status, project_id, supply_warehouse_id, assigned_to
         ) VALUES ('Warehouse Supply', $1, $2, $3, $4, $5, 0, $6, 'Approved', $7, $8, $9)
         RETURNING id`,
        [
          originalReq.requester_id,
          originalReq.department_id,
          originalReq.institute_id,
          originalReq.section_id,
          `Converted from Purchase Request #${approval.request_id}: ${originalReq.justification || "items available in warehouse stock"}`,
          originalReq.request_domain || "operational",
          originalReq.project_id,
          req.user.warehouse_id,
          req.user.id,
        ],
      );
      warehouseSupplyRequestId = wsReqRes.rows[0].id;

      for (const convertedItem of convertedWarehouseSupplyItems) {
        await client.query(
          `INSERT INTO warehouse_supply_items (request_id, requested_item_id, item_name, quantity, approval_status, approved_by, approved_at)
           VALUES ($1, $2, $3, $4, 'Approved', $5, NOW())`,
          [
            warehouseSupplyRequestId,
            convertedItem.item_id,
            convertedItem.item_name,
            convertedItem.quantity,
            resolvedApproverValue,
          ],
        );
      }

      await client.query(
        `INSERT INTO request_logs (request_id, action, actor_id, comments)
         VALUES ($1, 'Converted to Warehouse Supply', $2, $3),
                ($4, 'Created from Purchase Request', $2, $5)`,
        [
          approval.request_id,
          approverId,
          `${convertedWarehouseSupplyItems.length} item(s) converted to Warehouse Supply Request #${warehouseSupplyRequestId}`,
          warehouseSupplyRequestId,
          `Created from Purchase Request #${approval.request_id} and assigned to ${req.user.name || "the converting Warehouse Manager"}`,
        ],
      );
    }

    const summaryRes = await client.query(
      `SELECT
         COUNT(*) FILTER (WHERE approval_status = 'Approved') AS approved,
         COUNT(*) FILTER (WHERE approval_status = 'Rejected') AS rejected,
         COUNT(*) FILTER (
           WHERE approval_status IS NULL OR approval_status = 'Pending'
         ) AS pending
       FROM public.${targetTable}
       WHERE request_id = $1`,
      [approval.request_id],
    );

    const summaryRow = summaryRes.rows[0] || {};
    const summary = {
      approved: Number(summaryRow.approved || 0),
      rejected: Number(summaryRow.rejected || 0),
      pending: Number(summaryRow.pending || 0),
    };

    // Saving the item decisions is the action that diverts stock to warehouse
    // fulfillment. Do not require a second request-level approval click after
    // every item has been diverted: that click can be missed, allowing the next
    // approval level to continue a purchase that the warehouse can fulfill.
    let updatedRequestStatus = null;
    if (convertedWarehouseSupplyItems.length > 0) {
      const inStockItemsRes = await client.query(
        `SELECT
           COUNT(*) AS total,
           COUNT(*) FILTER (
             WHERE ri.approval_status = 'Rejected'
               AND EXISTS (
                 SELECT 1
                   FROM public.warehouse_supply_items wsi
                  WHERE wsi.requested_item_id = ri.id
               )
           ) AS available_in_stock
         FROM public.requested_items ri
         WHERE ri.request_id = $1`,
        [approval.request_id],
      );
      const inStockSummary = inStockItemsRes.rows[0] || {};
      const totalItems = Number(inStockSummary.total || 0);
      const allItemsAvailableInStock =
        totalItems > 0 &&
        Number(inStockSummary.available_in_stock || 0) === totalItems;

      if (allItemsAvailableInStock) {
        updatedRequestStatus = REQUEST_STATUS.AVAILABLE_IN_STOCK;

        await client.query(
          `UPDATE approvals
              SET status = 'Approved',
                  comments = COALESCE(comments, 'All items available in warehouse stock'),
                  approved_at = NOW(),
                  is_active = FALSE,
                  updated_at = NOW()
            WHERE id = $1`,
          [approval.id],
        );
        await client.query(
          `UPDATE approvals
              SET is_active = FALSE,
                  updated_at = NOW()
            WHERE request_id = $1
              AND id <> $2
              AND status IN ('Pending', 'On Hold')`,
          [approval.request_id, approval.id],
        );
        await client.query(
          `UPDATE requests
              SET status = $1,
                  updated_at = NOW()
            WHERE id = $2`,
          [updatedRequestStatus, approval.request_id],
        );
        await client.query(
          `INSERT INTO request_logs (request_id, action, actor_id, comments)
           VALUES ($1, 'Request closed - Available in Stock', $2, $3)`,
          [
            approval.request_id,
            approverId,
            "All requested items were diverted to warehouse fulfillment when item decisions were saved",
          ],
        );
      }
    }

    const commentFragments = [];
    if (summaryAdjustments.Approved > 0) {
      commentFragments.push(`${summaryAdjustments.Approved} item(s) approved`);
    }
    if (summaryAdjustments.Rejected > 0) {
      commentFragments.push(`${summaryAdjustments.Rejected} item(s) rejected`);
    }
    if (summaryAdjustments.Pending > 0) {
      commentFragments.push(
        `${summaryAdjustments.Pending} item(s) set to pending`,
      );
    }

    if (quantityChanges.length > 0) {
      commentFragments.push(
        `${quantityChanges.length} item(s) quantity adjusted: ${quantityChanges
          .map(
            (change) =>
              `${change.item_name || "Item"} (#${change.id}): ${change.previous_quantity} → ${change.updated_quantity}`,
          )
          .join("; ")}`,
      );
    }

    const commentText = commentFragments.join(", ");

    if (commentText) {
      await client.query(
        `INSERT INTO public.request_logs (request_id, action, actor_id, comments)
         VALUES ($1, 'Item approvals updated', $2, $3)`,
        [approval.request_id, approverId, commentText],
      );

      await client.query(
        `INSERT INTO public.approval_logs (approval_id, request_id, approver_id, action, comments)
         VALUES ($1, $2, $3, 'Items Reviewed', $4)`,
        [approval.id, approval.request_id, approverId, commentText],
      );
    }

    let updatedEstimatedCost = requestEstimatedCost;

    if (!isWarehouseSupply) {
      const estimatedCostRes = await client.query(
        `SELECT COALESCE(SUM(quantity * unit_cost), 0) AS total
           FROM public.requested_items
          WHERE request_id = $1`,
        [approval.request_id],
      );

      updatedEstimatedCost = Number(estimatedCostRes.rows[0]?.total || 0);

      await client.query(
        `UPDATE requests
            SET estimated_cost = $1,
                updated_at = NOW()
          WHERE id = $2`,
        [updatedEstimatedCost, approval.request_id],
      );
    }

    await client.query("COMMIT");

    res.json({
      message: "✅ Item decisions recorded successfully",
      updatedItems,
      summary,
      lockedItems,
      updatedEstimatedCost,
      warehouseSupplyRequestId,
      updatedRequestStatus,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("❌ Failed to update item approvals:", err);
    next(err);
  } finally {
    client.release();
  }
};

// 🔘 View Approval Progress
const getApprovalDetailsForRequest = async (req, res, next) => {
  const { request_id } = req.params;

  if (!/^\d+$/.test(String(request_id))) {
    return next(createHttpError(400, "Invalid request id"));
  }

  try {
    const result = await pool.query(
      `
      SELECT
        a.id,
        a.approval_level,
        ${displayStatusSql('a')} AS status,
        a.is_superseded,
        a.comments,
        a.approved_at,
        COALESCE(
          u.name,
          CASE
            WHEN a.approver_id IS NULL AND a.status = 'Approved' THEN 'Auto-approved'
            ELSE NULL
          END
        ) AS approver_name,
        COALESCE(
          u.role,
          CASE
            WHEN a.approver_id IS NULL AND a.status = 'Approved' THEN 'System'
            ELSE NULL
          END
        ) AS role
      FROM approvals a
      LEFT JOIN users u ON a.approver_id = u.id
      WHERE a.request_id = $1
      ORDER BY COALESCE(a.is_superseded, FALSE), a.approval_level ASC, a.id ASC
    `,
      [request_id],
    );

    res.json(result.rows);
  } catch (err) {
    console.error("❌ Failed to retrieve approval summary:", err);
    next(createHttpError(500, "Failed to retrieve approval summary"));
  }
};

// 🔘 Approval Summary (for dashboard stats)
const getApprovalSummary = async (req, res, next) => {
  const { year, month, department_id, role } = req.query;
  const conditions = [];
  const values = [];

  if (year) {
    conditions.push(`EXTRACT(YEAR FROM r.created_at) = $${values.length + 1}`);
    values.push(year);
  }
  if (month) {
    conditions.push(`EXTRACT(MONTH FROM r.created_at) = $${values.length + 1}`);
    values.push(month);
  }
  if (department_id) {
    conditions.push(`r.department_id = $${values.length + 1}`);
    values.push(department_id);
  }
  if (role) {
    conditions.push(`u.role = $${values.length + 1}`);
    values.push(role);
  }

  let query = `
    SELECT
      COUNT(*) AS total_requests,
      COUNT(*) FILTER (WHERE r.status = 'Approved') AS approved,
      COUNT(*) FILTER (WHERE r.status = 'Rejected') AS rejected,
      COUNT(*) FILTER (WHERE r.status = 'Submitted') AS pending
    FROM requests r
    JOIN users u ON r.requester_id = u.id
  `;

  if (conditions.length > 0) {
    query += " WHERE " + conditions.join(" AND ");
  }

  try {
    const result = await pool.query(query, values);
    res.json(result.rows[0]);
  } catch (err) {
    next(createHttpError(500, "Failed to fetch approval summary"));
  }
};

// 🔔 Send an on-demand email reminder to the current active approver for a request
const notifyCurrentApprovalByEmail = async (req, res, next) => {
  const { request_id: requestIdParam } = req.params;

  if (!/^\d+$/.test(String(requestIdParam || ""))) {
    return next(createHttpError(400, "Invalid request ID"));
  }

  const requestId = Number(requestIdParam);
  const actorId = req.user?.id ?? null;

  if (!Number.isInteger(actorId)) {
    return next(createHttpError(403, "Unable to identify the current user"));
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await ensureApprovalReminderColumn(client);

    const { rows } = await client.query(
      `SELECT
          a.id AS approval_id,
          a.request_id,
          a.approver_id,
          a.approval_level,
          a.status AS approval_status,
          u.email AS approver_email,
          u.name AS approver_name,
          r.request_type,
          r.requester_id,
          r.assigned_to,
          r.status AS request_status, r.institute_id AS request_institute_id
         FROM approvals a
         JOIN requests r ON r.id = a.request_id
         LEFT JOIN users u ON u.id = a.approver_id
        WHERE a.request_id = $1
          AND a.status IN ('Pending', 'On Hold')
          AND a.is_active = TRUE
          AND COALESCE(a.is_superseded, FALSE) = FALSE
        ORDER BY a.approval_level ASC, a.id ASC
        LIMIT 1
        FOR UPDATE OF a`,
      [requestId],
    );

    const currentApproval = rows[0];
    if (!currentApproval) {
      await client.query("ROLLBACK");
      return next(
        createHttpError(
          404,
          "No active pending approval found for this request",
        ),
      );
    }

    if (
      String(req.user?.role || "")
        .trim()
        .toUpperCase() !== "SCM"
    ) {
      await client.query("ROLLBACK");
      return next(
        createHttpError(403, "Only SCM users can remind the current approver"),
      );
    }

    const actor = (
      await client.query(
        "SELECT institute_id,is_active FROM users WHERE id=$1 FOR SHARE",
        [actorId],
      )
    ).rows[0];
    if (
      !actor?.is_active ||
      actor.institute_id == null ||
      Number(actor.institute_id) !==
        Number(currentApproval.request_institute_id)
    ) {
      throw createHttpError(
        403,
        "Reminder actor is outside the request institute",
      );
    }

    if (!currentApproval.approver_email) {
      await client.query("ROLLBACK");
      return next(
        createHttpError(
          400,
          "The current approver does not have an email address",
        ),
      );
    }

    const operationKey = `reminder:${currentApproval.approval_id}:${Math.floor(Date.now() / 300000)}`;
    await require("../services/workflowNotificationService").email(client, {
      requestId: currentApproval.request_id,
      userId: currentApproval.approver_id,
      subject: `Reminder: request ${currentApproval.request_id} is waiting for your approval`,
      message: "Please log in to review the request and take action.",
      approvalId: currentApproval.approval_id,
      operationKey,
    });
    await client.query(
      `UPDATE approvals
          SET reminder_sent_at = NOW(),
              updated_at = NOW()
        WHERE id = $1`,
      [currentApproval.approval_id],
    );

    await client.query(
      `INSERT INTO request_logs (request_id, action, actor_id, comments)
       VALUES ($1, 'Approval reminder queued', $2, $3)`,
      [
        currentApproval.request_id,
        actorId,
        `Reminder queued for approval level ${currentApproval.approval_level}`,
      ],
    );

    await client.query(
      `INSERT INTO approval_logs (approval_id, request_id, approver_id, action, comments)
       VALUES ($1, $2, $3, 'Reminder Queued', $4)`,
      [
        currentApproval.approval_id,
        currentApproval.request_id,
        actorId,
        `Email reminder queued for the authorized current approver`,
      ],
    );

    await require("../services/auditService").writeAuditEvent({
      client,
      entityType: "approval",
      entityId: currentApproval.approval_id,
      requestId: currentApproval.request_id,
      actorUserId: actorId,
      action: "APPROVAL_REMINDER_QUEUED",
      afterData: { delivery_status: "queued" },
      operationKey,
    });
    await client.query("COMMIT");

    res.json({
      message: "Approval reminder queued for delivery",
      delivery_status: "queued",
      request_id: currentApproval.request_id,
      approval_id: currentApproval.approval_id,
      approver_id: currentApproval.approver_id,
      approval_level: currentApproval.approval_level,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("❌ Failed to send current approval reminder:", err);
    next(err);
  } finally {
    client.release();
  }
};

const handleEmailApprovalAction = async (req, res, next) => {
  try {
    const token = req.query?.token || req.body?.token;
    const tokenPayload = verifyApprovalActionToken(token);
    if (!tokenPayload) {
      return next(
        createHttpError(400, "Invalid or expired email approval token"),
      );
    }

    const { rows } = await pool.query(
      `SELECT u.id, u.role, u.department_id
         FROM approvals a
         JOIN users u ON u.id = a.approver_id
        WHERE a.id = $1 AND a.approver_id = $2`,
      [tokenPayload.approvalId, tokenPayload.approverId],
    );

    const approver = rows[0];
    if (!approver) {
      return next(
        createHttpError(404, "Approval or approver not found for token"),
      );
    }

    req.params = { ...(req.params || {}), id: String(tokenPayload.approvalId) };
    req.body = {
      ...(req.body || {}),
      status: tokenPayload.action,
      comments: "Decision captured from email action link.",
    };
    req.user = {
      id: approver.id,
      role: approver.role,
      department_id: approver.department_id,
      hasPermission: () => false,
    };

    return handleApprovalDecision(req, res, next);
  } catch (error) {
    return next(error);
  }
};

module.exports = {
  handleApprovalDecision,
  handleEmailApprovalAction,
  notifyCurrentApprovalByEmail,
  getApprovalSummary,
  getApprovalDetailsForRequest,
  setApprovalHoldStatus,
  updateApprovalItems,
};
