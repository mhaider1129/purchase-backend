jest.mock('../config/db', () => ({ query: jest.fn(), connect: jest.fn() }));
jest.mock('../services/auditService', () => ({ writeAuditEvent: jest.fn() }));

const pool = require('../config/db');
const { writeAuditEvent } = require('../services/auditService');
const { list, update } = require('../services/stockRequestCatalogService');

const actor = { id: 7, institute_id: 2, role: 'SCM', permissions: ['item-master.view', 'item-master.legacy-maintain'] };
const record = {
  id: 12, institute_id: 2, identity_source: 'legacy_stock_item', name: 'Original',
  brand: null, category: null, sub_category: null, description: null, unit: 'Box', version: '2026-01-01',
};
const patch = {
  name: 'Renamed', brand: '', category: 'Supplies', sub_category: '', description: '', expected_version: record.version,
};

function fixture(before = record) {
  const client = { release: jest.fn(), query: jest.fn(async sql => {
    if (sql.includes('FOR UPDATE')) return { rows: before ? [before] : [] };
    if (sql.includes('UPDATE public.stock_items')) return { rows: [{ ...before, name: patch.name, category: patch.category }] };
    return { rows: [] };
  }) };
  pool.connect.mockResolvedValue(client);
  return client;
}

beforeEach(() => jest.clearAllMocks());

test('lists the existing stock request IDs in scope and exposes editability', async () => {
  pool.query.mockResolvedValue({ rows: [record, { ...record, id: 13, institute_id: null }] });
  const result = await list(actor, { q: 'box', page: '2' });
  expect(pool.query).toHaveBeenCalledWith(expect.stringContaining('institute_id = $1 OR institute_id IS NULL'), [2, 'box', 51, 50]);
  expect(result.items.map(item => [item.id, item.can_edit])).toEqual([[12, true], [13, true]]);
});

test('updates catalog metadata on the same stock item and audits before committing', async () => {
  const client = fixture();
  const result = await update(actor, '12', patch);
  expect(result).toMatchObject({ id: 12, name: 'Renamed', unit: 'Box' });
  expect(client.query).toHaveBeenCalledWith(expect.stringMatching(/UPDATE public\.stock_items\s+SET name/), [12, 'Renamed', null, 'Supplies', null, null]);
  expect(writeAuditEvent).toHaveBeenCalledWith(expect.objectContaining({ client, entityId: 12, beforeData: record, afterData: expect.objectContaining({ name: 'Renamed' }) }));
  expect(client.query).toHaveBeenCalledWith('COMMIT');
});

test.each([
  [null, actor, 404],
  [{ ...record, identity_source: 'normalized' }, actor, 403],
  [{ ...record, institute_id: null }, { ...actor, permissions: ['item-master.view'] }, 403],
  [record, { ...actor, permissions: ['item-master.view'] }, 403],
  [{ ...record, version: 'new version' }, actor, 409],
])('rejects unavailable, governed, unauthorized or stale items %#', async (row, user, statusCode) => {
  const client = fixture(row);
  await expect(update(user, '12', patch)).rejects.toMatchObject({ statusCode });
  expect(client.query).toHaveBeenCalledWith('ROLLBACK');
  expect(client.query).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE public.stock_items'), expect.anything());
});

test('allows a legacy catalog maintainer to edit shared records without the admin role', async () => {
  fixture({ ...record, institute_id: null });
  await expect(update(actor, '12', patch)).resolves.toMatchObject({ name: 'Renamed' });
});

test('rejects inventory quantities and unit changes before connecting', async () => {
  await expect(update(actor, '12', { ...patch, unit: 'Each', available_quantity: 100 })).rejects.toMatchObject({ statusCode: 400 });
  expect(pool.connect).not.toHaveBeenCalled();
});
