"use strict";
jest.mock("../config/db", () => ({ query: jest.fn(), connect: jest.fn() }));
jest.mock("../utils/ensureRequesterSectionAssignments", () =>
  jest.fn().mockResolvedValue(),
);
jest.mock("../utils/permissionService", () => ({
  applyDefaultRolePermissions: jest.fn(),
  getPermissionsForUserId: jest.fn(async () => ({ permissions: ["users.manage"] })),
}));
const pool = require("../config/db"),
  { assignUser } = require("../controllers/usersController");
const defaults =
  require("../utils/permissionService").applyDefaultRolePermissions;
beforeEach(() => {
  jest.clearAllMocks();
  pool.connect.mockImplementation(async () => ({
    query: pool.query,
    release: jest.fn(),
  }));
});
test("changing a legacy role preserves existing direct grants instead of reseeding defaults", async () => {
  pool.query.mockImplementation(async (sql) => {
    if (
      ["BEGIN", "COMMIT", "ROLLBACK"].includes(sql) ||
      sql.includes("pg_advisory_xact_lock") ||
      sql.includes("SELECT id FROM users WHERE id=$1 FOR UPDATE")
    )
      return { rows: [] };
    if (sql.includes("to_regclass('wici_access.owners')"))
      return { rows: [{ present: false }] };
    if (sql.includes("SELECT id,role,institute_id,is_active FROM users")) return { rows: [{ id: 1, role: "SCM", institute_id: 1, is_active: true }] };
    if (sql.includes("SELECT id, role, institute_id FROM users"))
      return {
        rows: [{ id: 7, role: "Old role", institute_id: 1 }],
        rowCount: 1,
      };
    if (sql.includes("SELECT name FROM roles WHERE id"))
      return { rows: [{ name: "New role" }], rowCount: 1 };
    if (sql.includes("UPDATE users")) return { rows: [{ id: 7 }], rowCount: 1 };
    if (sql.includes("DELETE FROM user_section_assignments"))
      return { rows: [], rowCount: 0 };
    throw Error("Unexpected SQL or direct-grant mutation");
  });
  const req = {
      params: { id: "7" },
      body: { role_id: 2 },
      user: { id: 1, role: "SCM", institute_id: 1, hasPermission: () => true },
    },
    res = { json: jest.fn() },
    next = jest.fn();
  await assignUser(req, res, next);
  expect(next).not.toHaveBeenCalled();
  expect(res.json).toHaveBeenCalledWith({ success: true });
  expect(defaults).not.toHaveBeenCalled();
  expect(
    pool.query.mock.calls.some(([sql]) => /user_permissions/.test(sql)),
  ).toBe(false);
});
test("existing permission denial remains before any assignment mutation", async () => {
  const next = jest.fn();
  await assignUser(
    {
      params: { id: "7" },
      body: { role_id: 2 },
      user: { hasPermission: () => false },
    },
    {},
    next,
  );
  expect(next).toHaveBeenCalledWith(
    expect.objectContaining({ statusCode: 403 }),
  );
  expect(pool.query).not.toHaveBeenCalled();
  expect(defaults).not.toHaveBeenCalled();
});
