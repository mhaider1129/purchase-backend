"use strict";
jest.mock("../config/db", () => ({ connect: jest.fn() }));
jest.mock("../repositories/permissionDelegationRepository", () => ({
  state: jest.fn(),
}));
const delegation = require("../repositories/permissionDelegationRepository");
const { createService } = require("../services/ownerAdministrationService");
const catalog = [
  "requests.view-all",
  "item-master.legacy-maintain",
  "warehouse.manage-supply",
  "finance.verify",
  "permissions.manage",
  "permissions.owner-administer",
  "requests.cross-institute",
].map((code, i) => ({ id: i + 1, code }));
function fixture(options = {}) {
  const users = [
    { id: 1, role: "SCM", institute_id: 1, is_active: true },
    { id: 2, role: "Staff", institute_id: 1, is_active: true },
    { id: 3, role: "SCM", institute_id: 1, is_active: true },
    { id: 4, role: "Staff", institute_id: 1, is_active: false },
    { id: 5, role: "admin", institute_id: 1, is_active: true },
    { id: 6, role: "Staff", institute_id: 2, is_active: true },
  ];
  const direct = new Map([
    [1, ["permissions.manage", "permissions.owner-administer"]],
    [2, ["requests.view-all"]],
  ]);
  let proof = options.proof !== false,
    snapshot;
  const client = {
    release: jest.fn(),
    query: jest.fn(async (sql, args = []) => {
      if (sql === "BEGIN") snapshot = structuredClone(direct);
      if (sql === "ROLLBACK") {
        direct.clear();
        for (const [k, v] of snapshot) direct.set(k, v);
      }
      if (sql.startsWith("SELECT id,role,institute_id,is_active FROM users"))
        return { rows: users.filter((u) => args[0].includes(u.id)) };
      if (sql.startsWith("SELECT id,institute_id,is_active FROM public.users"))
        return { rows: users.filter((u) => u.id === args[0]) };
      if (sql.includes("AS present")) return { rows: [{ present: proof }] };
      if (sql.startsWith("SELECT id,code FROM permissions"))
        return { rows: catalog };
      if (sql.startsWith("SELECT p.code FROM user_permissions"))
        return { rows: (direct.get(args[0]) || []).map((code) => ({ code })) };
      if (sql.startsWith("SELECT p.code,r.id"))
        return {
          rows: options.inherited
            ? [
                {
                  code: "warehouse.manage-supply",
                  role_id: 9,
                  role_name: "Staff",
                },
              ]
            : [],
        };
      if (sql.startsWith("DELETE FROM user_permissions"))
        direct.set(
          args[0],
          (direct.get(args[0]) || []).filter((c) => !args[1].includes(c)),
        );
      if (sql.startsWith("INSERT INTO user_permissions"))
        direct.set(args[0], [
          ...new Set([...(direct.get(args[0]) || []), ...args[1]]),
        ]);
      return { rows: [] };
    }),
  };
  const state = {
    owners: [
      { user_id: 1, eligible: true },
      { user_id: 3, eligible: true },
    ],
    policy: {
      schemaVersion: 1,
      administrators: [
        {
          userId: 1,
          instituteId: 1,
          grantablePermissions: ["requests.view-all"],
        },
      ],
    },
    version: "reviewed",
  };
  delegation.state.mockImplementation(async () =>
    options.state === null ? null : state,
  );
  const permissions = jest.fn(async (id) => ({
    found: true,
    permissions: [
      ...(direct.get(id) || []),
      ...(options.inherited && id === 2 ? ["warehouse.manage-supply"] : []),
    ],
    dataScopes: id === 2 && options.complex ? { department_ids: [1] } : {},
  }));
  const audit = jest.fn(async () => {
    if (options.auditFailure) throw Error("Synthetic audit failure");
  });
  return {
    service: createService({
      database: { connect: async () => client },
      permissions,
      audit,
    }),
    client,
    direct,
    audit,
    state,
    loseProof: () => {
      proof = false;
    },
  };
}
const body = (v, extra = {}) => ({
  contract_version: 2,
  expected_version: v.version,
  reason: "Reviewed owner access change",
  direct_permissions: [...v.direct_permissions, "warehouse.manage-supply"],
  ...extra,
});
beforeEach(() => jest.clearAllMocks());
test("owner can administer business grants beyond the prior delegation", async () => {
  const f = fixture(),
    v = await f.service.get(1, 2);
  expect(v.can_edit).toBe(true);
  expect((await f.service.update(1, 2, body(v))).direct_permissions).toContain(
    "warehouse.manage-supply",
  );
  expect(f.audit).toHaveBeenCalledWith(
    expect.objectContaining({
      action: "OWNER_DIRECT_PERMISSIONS_CHANGED",
      actorUserId: 1,
    }),
  );
});
test.each([{ proof: false }, { state: null }])(
  "both direct SQL opt-in and explicit ownership are required %#",
  async (options) => {
    await expect(fixture(options).service.get(1, 2)).rejects.toMatchObject({
      code: "OWNER_ADMINISTRATION_REQUIRED",
    });
  },
);
test.each([
  [3, "OWNER_ACCOUNT_PROTECTED"],
  [4, "INACTIVE_TARGET"],
  [5, "PROTECTED_ADMINISTRATOR"],
])("target %s stays protected", async (target, code) => {
  const f = fixture(),
    v = await f.service.get(1, target);
  expect(v.can_edit).toBe(false);
  expect(v.read_only_reason).toBe(code);
  await expect(f.service.update(1, target, body(v))).rejects.toMatchObject({
    code,
  });
});
test("owners may manage reviewed self grants with confirmation and cannot change authority", async () => {
  const f = fixture();
  const view = await f.service.get(1, 1);
  expect(view).toMatchObject({
    can_edit: true,
    self_edit: true,
    editable_permissions: ["requests.view-all", "item-master.legacy-maintain"],
  });
  const desired = [...view.direct_permissions, "item-master.legacy-maintain"];
  await expect(f.service.update(1, 1, body(view, { direct_permissions: desired })))
    .rejects.toMatchObject({ code: "CRITICAL_ACCESS_CONFIRMATION_REQUIRED" });

  for (const direct_permissions of [
    [...desired, "finance.verify"],
    [...desired, "warehouse.manage-supply"],
    desired.filter(code => code !== "permissions.owner-administer"),
    desired.filter(code => code !== "permissions.manage"),
  ]) {
    await expect(f.service.update(1, 1, body(view, {
      direct_permissions, critical_confirmation: view.critical_confirmation,
    }))).rejects.toMatchObject({ code: "GRANT_OUTSIDE_DELEGATION" });
  }

  const after = await f.service.update(1, 1, body(view, {
    direct_permissions: desired, critical_confirmation: view.critical_confirmation,
  }));
  expect(after.direct_permissions).toContain("item-master.legacy-maintain");
  expect(f.audit).toHaveBeenCalledWith(expect.objectContaining({
    actorUserId: 1, entityId: 1, metadata: expect.objectContaining({ selfEdit: true }),
  }));
});
test("foreign and complex-scoped targets fail closed", async () => {
  const f = fixture({ complex: true });
  await expect(f.service.get(1, 6)).rejects.toMatchObject({
    code: "USER_NOT_FOUND",
  });
  expect((await f.service.get(1, 2)).read_only_reason).toBe(
    "SCOPED_TARGET_REQUIRES_REVIEW",
  );
});
test("critical changes require exact target confirmation", async () => {
  const f = fixture(),
    v = await f.service.get(1, 2),
    b = body(v, {
      direct_permissions: [...v.direct_permissions, "finance.verify"],
    });
  for (const confirmation of [undefined, "CHANGE ACCESS FOR USER 99"])
    await expect(
      f.service.update(1, 2, { ...b, critical_confirmation: confirmation }),
    ).rejects.toMatchObject({ code: "CRITICAL_ACCESS_CONFIRMATION_REQUIRED" });
  await f.service.update(1, 2, {
    ...b,
    critical_confirmation: v.critical_confirmation,
  });
  expect(f.audit.mock.calls[0][0].metadata.criticalChange).toBe(true);
});
test.each(["permissions.owner-administer", "requests.cross-institute"])(
  "owner cannot grant bootstrap or foreign access: %s",
  async (code) => {
    const f = fixture(),
      v = await f.service.get(1, 2);
    await expect(
      f.service.update(
        1,
        2,
        body(v, {
          direct_permissions: [...v.direct_permissions, code],
          critical_confirmation: v.critical_confirmation,
        }),
      ),
    ).rejects.toMatchObject({ code: "GRANT_OUTSIDE_DELEGATION" });
  },
);
test("stale reviews, injected actor and revoked authority fail closed", async () => {
  const f = fixture(),
    v = await f.service.get(1, 2);
  await expect(
    f.service.update(1, 2, body(v, { expected_version: "a".repeat(64) })),
  ).rejects.toMatchObject({ code: "STALE_ACCESS_VERSION" });
  await expect(
    f.service.update(1, 2, body(v, { actorId: 99 })),
  ).rejects.toMatchObject({ code: "DIRECT_GRANT_CONTRACT_REQUIRED" });
  f.loseProof();
  await expect(f.service.update(1, 2, body(v))).rejects.toMatchObject({
    code: "OWNER_ADMINISTRATION_REQUIRED",
  });
});
test("audit failure rolls back; inherited access is not materialized", async () => {
  const f = fixture({ inherited: true, auditFailure: true }),
    v = await f.service.get(1, 2);
  expect(v.direct_permissions).not.toContain("warehouse.manage-supply");
  await expect(f.service.update(1, 2, body(v))).rejects.toThrow(
    "Synthetic audit failure",
  );
  expect(f.direct.get(2)).toEqual(["requests.view-all"]);
  expect(f.client.query).toHaveBeenCalledWith("ROLLBACK");
});
