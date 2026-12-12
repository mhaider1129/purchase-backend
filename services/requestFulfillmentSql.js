"use strict";
// Compatibility status labels are distinct from authoritative fulfillment flags.
const projectionSql = (request = "r") =>
  `public.canonical_procurement_completion(${request}.id,${request}.institute_id,NULL)`;
const itemProjectionSql = (item = "ri", completion) =>
  `(SELECT completion_item FROM jsonb_array_elements(${completion || `public.canonical_procurement_completion(${item}.request_id,(SELECT completion_parent.institute_id FROM requests completion_parent WHERE completion_parent.id=${item}.request_id),${item}.id)`}->'items') completion_item WHERE completion_item->>'requested_item_id'=${item}.id::text LIMIT 1)`;
const stockItemSql = (item = "ri", completion) =>
  `COALESCE((${itemProjectionSql(item, completion)}->>'stock_resolved')::boolean,false)`;
const fulfilledItemSql = (item = "ri") =>
  `COALESCE((${itemProjectionSql(item)}->>'fulfillment_complete')::boolean,false)`;
const stockResolvedRequestSql = (request = "r", completion = projectionSql(request)) =>
  `(${request}.request_type<>'Warehouse Supply' AND COALESCE((${completion}->>'stock_resolved')::boolean,false))`;
// Registered purchasing is a commercial display dimension, not fulfillment.
// Keep persisted lifecycle codes unchanged so canonical approval/receipt rules
// continue to read their established status vocabulary. This corrects historical
// partial labels at read time without a backfill or extra canonical evaluation.
const fullyPurchasedRequestSql = (request = "r") => `(
 ${request}.request_type <> 'Warehouse Supply'
 AND EXISTS (SELECT 1 FROM requested_items purchased_line
   WHERE purchased_line.request_id=${request}.id
   AND lower(trim(COALESCE(purchased_line.approval_status,'approved'))) <> 'rejected'
   AND lower(trim(COALESCE(purchased_line.procurement_status,''))) NOT IN ('canceled','cancelled'))
 AND NOT EXISTS (SELECT 1 FROM requested_items purchased_line
   WHERE purchased_line.request_id=${request}.id
   AND lower(trim(COALESCE(purchased_line.approval_status,'approved'))) <> 'rejected'
   AND lower(trim(COALESCE(purchased_line.procurement_status,''))) NOT IN ('canceled','cancelled')
   AND (purchased_line.quantity IS NULL OR purchased_line.quantity<=0
     OR COALESCE(purchased_line.purchased_quantity,0)<purchased_line.quantity
     OR lower(trim(COALESCE(purchased_line.procurement_status,''))) IN ('not_procured','unable_to_procure')))
)`;
const effectiveRequestStatusSql = (request = "r", completion = projectionSql(request)) => `(CASE
 WHEN lower(trim(${request}.status)) IN ('completed','received','closed','rejected','cancelled','canceled','available in stock','available_in_stock') THEN ${request}.status
 WHEN ${stockResolvedRequestSql(request, completion)} THEN 'Available in Stock'
 WHEN COALESCE((${completion}->>'fulfillment_complete')::boolean,false) THEN 'Completed'
 WHEN lower(trim(${request}.status)) IN ('approved','assigned','in progress','partially procured','partially_procured') AND ${fullyPurchasedRequestSql(request)} THEN 'Fully Procured'
 ELSE ${request}.status END)`;
// Existing operational archive/queue contract. Never use this to authorize fulfillment.
const completedRequestSql = (request = "r") =>
  `lower(trim(${effectiveRequestStatusSql(request)})) IN ('completed','received','available in stock')`;
// Operational closure leaves unfulfilled quantities visible in reporting; it is
// excluded from active work without entering the physical Completed filter.
const inactiveRequestSql = (request = "r") =>
  `lower(trim(${effectiveRequestStatusSql(request)})) IN ('completed','received','available in stock','closed')`;
const fullyFulfilledRequestSql = (request = "r") =>
  `COALESCE((${projectionSql(request)}->>'fulfillment_complete')::boolean,false)`;
// Procurement queues track each assignee's work independently of receiving.
const assignedRequestSql = (request, assignee) => `(
  ${request}.assigned_to = ${assignee}
  OR EXISTS (
    SELECT 1 FROM public.requested_items assigned_ri
    WHERE assigned_ri.request_id = ${request}.id AND assigned_ri.assigned_to = ${assignee}
  )
)`;

const assignedProcurementScopeSql = (request, assignee) => `
  LEFT JOIN LATERAL (
    SELECT
      BOOL_AND(COALESCE(line.finalized, FALSE)) IS TRUE AS finalized,
      COUNT(*) FILTER (WHERE line.finalized)::int AS completed_item_count,
      MAX(line.finalized_at) FILTER (WHERE line.finalized) AS latest_completed_at
    FROM (
      SELECT
        (
          LOWER(TRIM(COALESCE(ri.procurement_status, ''))) IN
            ('purchased', 'completed', 'fully_procured', 'not_procured', 'unable_to_procure', 'canceled', 'cancelled')
          OR (ri.quantity > 0 AND COALESCE(ri.purchased_quantity, 0) >= ri.quantity)
          OR ${stockItemSql('ri')}
        ) AS finalized,
        COALESCE(ri.procurement_updated_at, ri.marked_at) AS finalized_at
      FROM public.requested_items ri
      WHERE ri.request_id = ${request}.id
        AND COALESCE(ri.assigned_to, ${request}.assigned_to) = ${assignee}
        AND LOWER(TRIM(COALESCE(ri.approval_status, 'approved'))) <> 'rejected'
    ) line
  ) assigned_scope ON TRUE`;

const assignedHistoryStatusSql = request =>
  `COALESCE(LOWER(TRIM(${effectiveRequestStatusSql(request)})), '') IN
    ('completed', 'received', 'available in stock', 'available_in_stock', 'in stock', 'in_stock', 'closed')`;
const assignedCancelledStatusSql = request =>
  `COALESCE(LOWER(TRIM(${effectiveRequestStatusSql(request)})), '') IN ('rejected', 'cancelled', 'canceled')`;

module.exports = {
  projectionSql,
  fullyPurchasedRequestSql,
  itemProjectionSql,
  stockItemSql,
  fulfilledItemSql,
  stockResolvedRequestSql,
  effectiveRequestStatusSql,
  completedRequestSql,
  inactiveRequestSql,
  fullyFulfilledRequestSql,

  assignedRequestSql,
  assignedProcurementScopeSql,
  assignedHistoryStatusSql,
  assignedCancelledStatusSql,
};
