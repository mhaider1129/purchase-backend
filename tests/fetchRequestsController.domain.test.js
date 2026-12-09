jest.mock('../config/db', () => ({
  query: jest.fn(),
}));

jest.mock('../controllers/requests/assignRequestController', () => ({
  ensureRequestedItemAssignmentColumns: jest.fn().mockResolvedValue(),
}));

const pool = require('../config/db');
const { getAllRequests } = require('../controllers/requests/fetchRequestsController');

const buildRes = () => {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

describe('fetchRequestsController.getAllRequests filters', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ count: '0' }] });
  });

  it.each(['operational', 'medical'])('filters requests by the %s domain', async (requestDomain) => {
    const req = {
      query: { request_domain: requestDomain },
      user: { id:1,institute_id:1,permissions:['requests.view-all'] },
    };
    const res = buildRes();

    await getAllRequests(req, res);

    expect(pool.query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('LOWER(TRIM(r.request_domain)) = $2'),
      [[1],requestDomain, 10, 0],
    );
    expect(pool.query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('LOWER(TRIM(r.request_domain)) = $2'),
      [[1],requestDomain],
    );
    expect(res.json).toHaveBeenCalledWith({ data: [], total: 0, page: 1, limit: 10 });
  });

  it('excludes fully procured requests from urgent priority before pagination', async () => {
    const req = { query: { page: '2' }, user: { id: 1, institute_id: 1, permissions: ['requests.view-all'] } };
    await getAllRequests(req, buildRes());
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/ORDER BY CASE\s+WHEN r\.is_urgent = TRUE[\s\S]*NOT IN \('completed', 'fully procured', 'fully_procured'[\s\S]*END DESC, r\.created_at DESC\s+LIMIT/);
    expect(params).toEqual([[1], 10, 10]);
  });

  it('returns counts by effective status for the full filtered result set', async () => {
    pool.query.mockReset()
      .mockResolvedValueOnce({ rows: [{ id: 12 }] })
      .mockResolvedValueOnce({ rows: [
        { status: 'approved', count: '9', urgent: '3' },
        { status: 'rejected', count: '2', urgent: '0' },
      ] });
    const res = buildRes();
    await getAllRequests({
      query: { page: '2', department_id: '7', include_status_summary: 'true' },
      user: { id: 1, institute_id: 1, permissions: ['requests.view-all'] },
    }, res);

    const [summarySql, summaryParams] = pool.query.mock.calls[1];
    expect(summarySql).toContain('GROUP BY status');
    expect(summarySql).toContain('r.department_id = $2');
    expect(summarySql).not.toContain('OFFSET');
    expect(summaryParams).toEqual([[1], '7']);
    expect(res.json).toHaveBeenCalledWith({
      data: [{ id: 12 }], total: 11, page: 2, limit: 10,
      status_summary: [
        { status: 'approved', count: 9, urgent: 3 },
        { status: 'rejected', count: 2, urgent: 0 },
      ],
    });
  });

  it('ignores unsupported domain values', async () => {
    const req = {
      query: { request_domain: 'financial' },
      user: { id:1,institute_id:1,permissions:['requests.view-all'] },
    };
    const res = buildRes();

    await getAllRequests(req, res);

    expect(pool.query.mock.calls[0][0]).not.toContain('LOWER(TRIM(r.request_domain))');
    expect(pool.query.mock.calls[0][1]).toEqual([[1],10, 0]);
  });

  it('filters the current step by the terminal Available in Stock status', async () => {
    const req = {
      query: { current_step: 'Available in Stock' },
      user: { id:1,institute_id:1,permissions:['requests.view-all'] },
    };
    const res = buildRes();

    await getAllRequests(req, res);

    expect(pool.query.mock.calls[0][0]).toContain(
      `${require('../services/requestFulfillmentSql').effectiveRequestStatusSql('r')}`,
    );
    expect(pool.query.mock.calls[0][0]).not.toContain('step_user.role =');
    expect(pool.query.mock.calls[0][1]).toEqual([[1],10, 0]);
  });

  it('falls back to the initiating technician for maintenance requests without a requester', async () => {
    const req = {
      query: { search: 'Technician Name' },
      user: { id:1,institute_id:1,permissions:['requests.view-all'] },
    };
    const res = buildRes();

    await getAllRequests(req, res);

    const requestsQuery = pool.query.mock.calls[0][0];
    const countQuery = pool.query.mock.calls[1][0];

    expect(requestsQuery).toContain(
      "CASE WHEN r.request_type = 'Maintenance' THEN initiating_technician.name END",
    );
    expect(requestsQuery).toContain(
      'LEFT JOIN users initiating_technician ON r.initiated_by_technician_id = initiating_technician.id',
    );
    expect(countQuery).toContain(
      'LEFT JOIN users initiating_technician ON r.initiated_by_technician_id = initiating_technician.id',
    );
    expect(pool.query.mock.calls[0][1]).toEqual([[1],'%technician name%', 10, 0]);
    expect(res.json).toHaveBeenCalledWith({ data: [], total: 0, page: 1, limit: 10 });
  });
});