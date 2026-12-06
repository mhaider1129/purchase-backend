jest.mock('../policies/requestPolicy', () => ({ assertCanTransition: jest.fn().mockResolvedValue(true) }));
jest.mock('../services/requestLifecycleService', () => ({ resetForReclassification: jest.fn().mockResolvedValue({ after: 'Submitted' }), transition: jest.fn(async ({toStatus}) => ({after: toStatus})) }));
jest.mock('../controllers/utils/approvalRoutes', () => ({
  fetchApprovalRoutes: jest.fn().mockResolvedValue([{ id: 9, approval_level: 1, approver_id: 42, role: 'HOD' }]),
  resolveRouteDomain: jest.fn().mockResolvedValue('medical'),
}));
jest.mock('../services/auditService', () => ({ writeAuditEvent: jest.fn().mockResolvedValue({}) }));
jest.mock('../services/notificationOutboxService', () => ({ enqueueNotification: jest.fn().mockResolvedValue({ created: true }) }));
jest.mock('../services/approvalEngine', () => ({
  supersedeWorkflow: jest.fn().mockResolvedValue({ approvals: [] }),
  createSteps: jest.fn(async ({ routeSnapshot }) => ({ routeSnapshotId: routeSnapshot.snapshotId })),
}));

const crypto = require('crypto');
const { reclassifyRequest, matchApprovedSteps } = require('../services/requestReclassificationService');
const approvalEngine = require('../services/approvalEngine');
const lifecycle = require('../services/requestLifecycleService');
const outbox = require('../services/notificationOutboxService');

describe('request reclassification snapshot identity', () => {
  beforeEach(() => jest.clearAllMocks());
  const request = {
    id: 17, request_type: 'Non-Stock', request_domain: 'medical', status: 'Returned', requester_id: 5,
    institute_id: 1, department_id: 2, section_id: 3, estimated_cost: 5000, approval_route_snapshot: null,
  };

  const clientForVersion = version => ({
    query: jest.fn(async sql => {
      if (sql.includes('SELECT * FROM requests')) return { rows: [{ ...request }] };
      if (sql.includes('COALESCE(MAX(approval_route_version)')) return { rows: [{ version }] };
      return { rows: [], rowCount: 1 };
    }),
  });

  test('uses existing approval and completes a replacement route with no remaining steps', async () => {
    const actor = { id: 8 };
    const previous = { id: 74, status: 'Approved', approver_id: 42, approval_level: 2, route_snapshot_id: 'old' };
    const client = clientForVersion(2);
    client.query.mockImplementation(async sql => {
      if (sql.includes('SELECT * FROM requests')) return { rows: [{ ...request,
        approval_route_snapshot_id: 'old', approval_route_snapshot: { steps: [{ level: 2, approverId: 42, role: 'HOD' }] } }] };
      if (sql.includes('COALESCE(MAX(approval_route_version)')) return { rows: [{ version: 2 }] };
      return { rows: [], rowCount: 1 };
    });
    approvalEngine.supersedeWorkflow.mockResolvedValueOnce({ approvals: [previous] });
    approvalEngine.createSteps.mockImplementationOnce(async ({ routeSnapshot }) => ({
      routeSnapshotId: routeSnapshot.snapshotId, carried: [{ previousApprovalId: 74, approvalId: 75 }],
    }));

    const result = await reclassifyRequest({ requestId: 17, targetRequestType: 'Stock', actor }, client);
    expect(approvalEngine.createSteps).toHaveBeenLastCalledWith(expect.objectContaining({
      priorApprovals: new Map([['1:42', previous]]),
    }), client);
    expect(lifecycle.transition).toHaveBeenNthCalledWith(1, expect.objectContaining({ toStatus: 'Pending' }), client);
    expect(lifecycle.transition).toHaveBeenNthCalledWith(2, expect.objectContaining({ toStatus: 'Approved' }), client);
    expect(result.status).toBe('Approved');
  });

  test('versioned snapshots keep storage identity and outbox keys consistent', async () => {
    const actor = { id: 8, institute_id: 1, department_id: 2, section_id: 3, permissions: ['requests.reclassify'] };
    await reclassifyRequest({ requestId: 17, targetRequestType: 'Stock', actor, correlationId: 'route-v1' }, clientForVersion(1));
    await reclassifyRequest({ requestId: 17, targetRequestType: 'Stock', actor, correlationId: 'route-v2' }, clientForVersion(2));

    const first = approvalEngine.createSteps.mock.calls[0][0].routeSnapshot;
    const second = approvalEngine.createSteps.mock.calls[1][0].routeSnapshot;
    expect(first.version).toBe(1);
    expect(second.version).toBe(2);
    expect(first.snapshotId).not.toBe(second.snapshotId);
    expect(outbox.enqueueNotification.mock.calls[0][1].idempotencyKey).not.toBe(outbox.enqueueNotification.mock.calls[1][1].idempotencyKey);

    for (const snapshot of [first, second]) {
      const { snapshotId, ...hashedSnapshot } = snapshot;
      expect(crypto.createHash('sha256').update(stable(hashedSnapshot)).digest('hex')).toBe(snapshotId);
      expect(approvalEngine.createSteps.mock.calls[snapshot.version - 1][0].routeSnapshot.snapshotId).toBe(snapshotId);
    }
  });
});

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
test("carry-forward matches one approved decision per equivalent step", () => {
  const approved = { id: 8, approval_level: 2, approver_id: 42, status: "Approved" };
  const pending = { id: 9, approval_level: 3, approver_id: 51, status: "Pending" };
  const previous = [{ level: 2, approverId: 42, role: "HOD" }, { level: 3, approverId: 51, role: "SCM" }];
  const replacement = [
    { level: 1, approverId: 42, role: "Requester" },
    { level: 2, approverId: 42, role: "HOD", warehouseId: 3 },
    { level: 3, approverId: 51, role: "SCM" },
    { level: 4, approverId: 42, role: "hod" },
    { level: 5, approverId: 42, role: "HOD" },
    { level: 6, approverId: 77, role: "HOD" },
  ];
  expect(matchApprovedSteps([approved, pending], previous, replacement)).toEqual(new Map([["4:42", approved]]));
});
