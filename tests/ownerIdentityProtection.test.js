"use strict";
jest.mock("../config/db", () => ({ connect: jest.fn(), query: jest.fn() }));
jest.mock("../utils/ensureRequesterSectionAssignments", () =>
  jest.fn().mockResolvedValue(),
);
jest.mock("../utils/permissionService", () => ({ getPermissionsForUserId: jest.fn(async () => ({ permissions: ["users.manage"] })) }));
const pool = require("../config/db"),
  { deactivateUser, assignUser } = require("../controllers/usersController");
function fixture({
  owner = false,
  foreign = false,
  auditFailure = false,
} = {}) {
  const client = {
    release: jest.fn(),
    query: jest.fn(async (sql) => {
      if (sql.includes("SELECT id,role,institute_id,is_active FROM users")) return { rows: [{ id: 1, role: "SCM", institute_id: 1, is_active: true }] };
    if (sql.includes("SELECT id, role, institute_id FROM users")) return { rows: [{ id: 2, role: "Staff", institute_id: foreign ? 2 : 1 }], rowCount: 1 };
    if (sql.includes("SELECT id,institute_id,is_active FROM users"))
        return { rows: [{ id: 1, institute_id: 1, is_active: true }] };
      if (sql.includes("SELECT id,is_active,name,institute_id FROM users"))
        return {
          rows: [
            {
              id: 2,
              name: "Staff",
              institute_id: foreign ? 2 : 1,
              is_active: true,
            },
          ],
        };
      if (sql.includes("to_regclass")) return { rows: [{ present: true }] };
      if (sql.includes("SELECT 1 FROM wici_access.owners"))
        return { rows: owner ? [{ user_id: 2 }] : [] };
      if (sql.includes("INSERT INTO audit_logs") && auditFailure)
        throw Error("Synthetic audit failure");
      return { rows: [] };
    }),
  };
  pool.connect.mockResolvedValue(client);
  return client;
}
const req = () => ({
  params: { id: "2" },
  body: { role_id: 3 },
  user: { id: 1, institute_id: 1, role: "SCM", hasPermission: () => true },
});
beforeEach(() => jest.clearAllMocks());
test("owner deactivation is rejected before any user mutation", async () => {
  const c = fixture({ owner: true }),
    next = jest.fn();
  await deactivateUser(req(), {}, next);
  expect(next).toHaveBeenCalledWith(
    expect.objectContaining({ code: "OWNER_IDENTITY_PROTECTED" }),
  );
  expect(c.query.mock.calls.some(([s]) => s.startsWith("UPDATE users"))).toBe(
    false,
  );
  expect(c.query).toHaveBeenCalledWith("ROLLBACK");
});
test("owner reassignment is rejected before role, section or permission changes", async () => {
  const c = fixture({ owner: true }),
    next = jest.fn();
  await assignUser(req(), {}, next);
  expect(next).toHaveBeenCalledWith(
    expect.objectContaining({ code: "OWNER_IDENTITY_PROTECTED" }),
  );
  expect(c.query.mock.calls.some(([s]) => s.startsWith("UPDATE users"))).toBe(
    false,
  );
});
test("foreign target deactivation is not permitted by users.manage", async () => {
  const c = fixture({ foreign: true }),
    next = jest.fn();
  await deactivateUser(req(), {}, next);
  expect(next).toHaveBeenCalledWith(
    expect.objectContaining({ statusCode: 404 }),
  );
  expect(c.query.mock.calls.some(([s]) => s.startsWith("UPDATE users"))).toBe(
    false,
  );
});
test("audit failure rolls back deactivation rather than silently succeeding", async () => {
  const c = fixture({ auditFailure: true }),
    next = jest.fn();
  await deactivateUser(req(), {}, next);
  expect(next).toHaveBeenCalledWith(
    expect.objectContaining({ statusCode: 500 }),
  );
  expect(c.query).toHaveBeenCalledWith("ROLLBACK");
  expect(c.query).not.toHaveBeenCalledWith("COMMIT");
});
test("ordinary scoped deactivation commits audit before sending success", async () => {
  const c = fixture(),
    res = { status: jest.fn().mockReturnThis(), json: jest.fn() },
    next = jest.fn();
  await deactivateUser(req(), res, next);
  expect(next).not.toHaveBeenCalled();
  expect(c.query).toHaveBeenCalledWith("COMMIT");
  expect(res.json).toHaveBeenCalledWith(
    expect.objectContaining({ success: true }),
  );
});
