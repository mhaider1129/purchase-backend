jest.mock('../config/db', () => ({
  query: jest.fn(),
}));

jest.mock('../controllers/requests/assignRequestController', () => ({
  ensureRequestedItemAssignmentColumns: jest.fn().mockResolvedValue(),
}));

const pool = require('../config/db');
const { getAssignedRequests } = require('../controllers/requests/fetchRequestsController');

const buildRes = () => {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  return res;
};

describe('fetchRequestsController.getAssignedRequests', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('includes the request department name for assigned request cards', async () => {
    pool.query
      .mockResolvedValueOnce({
        rows: [
          {
            id: 42,
            request_type: 'Non-Stock',
            status: 'Approved',
            department_id: 5,
            department_name: 'Operations',
            estimated_cost: null,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });

    const req = {
      query: {},
      user: {
        id: 7,institute_id:1,
        hasPermission: jest.fn(() => false),
      },
    };
    const res = buildRes();

    await getAssignedRequests(req, res);

    expect(pool.query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('d.name AS department_name'),
      [7,[1],7],
    );
    expect(pool.query.mock.calls[0][0]).toEqual(expect.stringContaining('LEFT JOIN departments d ON r.department_id = d.id'));
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        data: [
          expect.objectContaining({
            id: 42,
            department_id: 5,
            department_name: 'Operations',
          }),
        ],
      }),
    );
  });

  it('keeps only unfinished procurement work in the active assignment scope', async () => {
    pool.query.mockResolvedValueOnce({ rows: [] });
    await getAssignedRequests({
      query: {},
      user: { id: 7, institute_id: 1, hasPermission: () => false },
    }, buildRes());
    const [sql] = pool.query.mock.calls[0];
    expect(sql).toContain('COALESCE(ri.assigned_to, r.assigned_to) = $1');
    expect(sql).toContain("LOWER(TRIM(COALESCE(ri.approval_status, 'approved'))) <> 'rejected'");
    expect(sql).toContain('BOOL_AND(COALESCE(line.finalized, FALSE)) IS TRUE');
    expect(sql).toContain('AND NOT assigned_scope.finalized');
  });
});