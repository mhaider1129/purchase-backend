const pool = require('../config/db');
const createHttpError = require('../utils/httpError');
const withTransaction = require('../utils/withTransaction');
const { userHasPermission } = require('../utils/permissionService');
const { writeAuditEvent } = require('./auditService');

const fields = ['name', 'brand', 'category', 'sub_category', 'description'];
const projection = 'id, institute_id, identity_source, generic_item_id, mapping_status, name, brand, category, sub_category, description, unit, updated_at::text AS version';
const scope = '(institute_id = $1 OR institute_id IS NULL)';

function institute(actor) {
  const id = Number(actor?.institute_id);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw createHttpError(403, 'An institute account is required to manage the stock catalog');
  }
  return id;
}

function editRestriction(actor, item) {
  if (item.identity_source === 'normalized') return 'item_hierarchy';
  if (!userHasPermission(actor, 'item-master.legacy-maintain')) return 'permission_required';
  return null;
}

async function list(actor, { q = '', page = '1' } = {}) {
  const instituteId = institute(actor);
  const pageNumber = Number(page);
  if (typeof q !== 'string' || q.length > 200 || typeof page !== 'string' ||
      !Number.isInteger(pageNumber) || pageNumber < 1 || pageNumber > 1000000) {
    throw createHttpError(400, 'Invalid stock catalog search or page');
  }
  const limit = 50;
  const { rows } = await pool.query(
    `SELECT ${projection} FROM public.stock_items
     WHERE ${scope}
       AND strpos(lower(concat_ws(' ', id, name, brand, unit, category, sub_category)), lower($2)) > 0
     ORDER BY lower(name), id LIMIT $3 OFFSET $4`,
    [instituteId, q.trim(), limit + 1, (pageNumber - 1) * limit],
  );
  return {
    items: rows.slice(0, limit).map(item => {
      const edit_restriction = editRestriction(actor, item);
      return { ...item, can_edit: edit_restriction === null, edit_restriction };
    }),
    has_more: rows.length > limit,
  };
}

async function update(actor, value, body) {
  const instituteId = institute(actor);
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0 || id > 2147483647) {
    throw createHttpError(400, 'Invalid stock item ID');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !fields.includes(key) && key !== 'expected_version') ||
      (body.expected_version !== null && (typeof body.expected_version !== 'string' || body.expected_version.length > 80)) ||
      fields.some(field => typeof body[field] !== 'string' || body[field].length > (field === 'description' ? 4000 : 250)) ||
      !body.name.trim()) {
    throw createHttpError(400, 'Provide a name, catalog fields, and the item version');
  }
  const values = fields.map(field => body[field].trim() || null);

  return withTransaction(async client => {
    const { rows: [before] } = await client.query(
      `SELECT ${projection} FROM public.stock_items WHERE ${scope} AND id = $2 FOR UPDATE`,
      [instituteId, id],
    );
    if (!before) throw createHttpError(404, 'Stock item not found');
    const restriction = editRestriction(actor, before);
    if (restriction === 'item_hierarchy') throw createHttpError(403, 'Maintain this governed stock item in Item Hierarchy');
    if (restriction) throw createHttpError(403, 'Permission required: item-master.legacy-maintain');
    if (before.version !== body.expected_version) {
      throw createHttpError(409, 'This stock item changed. Reload the catalog and review it again.');
    }
    if (fields.every((field, index) => before[field] === values[index])) {
      return { ...before, can_edit: true };
    }

    const { rows: [after] } = await client.query(
      `UPDATE public.stock_items
          SET name = $2, brand = $3, category = $4, sub_category = $5, description = $6,
              updated_at = clock_timestamp()
        WHERE id = $1 RETURNING ${projection}`,
      [id, ...values],
    );
    await writeAuditEvent({
      client, entityType: 'stock_item', entityId: id, actorUserId: actor.id,
      instituteId, metadata: { catalogScope: before.institute_id === null ? 'shared' : 'institute' },
      action: 'stock_item.catalog_updated',
      beforeData: before, afterData: after,
    });
    return { ...after, can_edit: true };
  });
}

module.exports = { list, update };
