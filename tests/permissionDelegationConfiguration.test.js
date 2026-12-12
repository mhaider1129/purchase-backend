"use strict";
jest.mock("../config/db", () => ({ connect: jest.fn() }));
const fs = require("fs"),
  path = require("path");
const { createService } = require("../services/permissionDelegationService");
const {
  protectedCode,
} = require("../services/permissionAdministrationService");
test.each([
  { is_owner: true },
  {
    active: true,
    grantable_permissions: ["x", "x"],
    expected_version: "a".repeat(64),
  },
  {
    active: true,
    grantable_permissions: null,
    expected_version: "a".repeat(64),
  },
])(
  "unknown, ambiguous and malformed configuration cannot enter a transaction %#",
  async (body) => {
    const pool = { connect: jest.fn() };
    await expect(
      createService({ pool }).update(1, 2, body),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(pool.connect).not.toHaveBeenCalled();
  },
);
test("new operator SQL is separate from frozen history and never an automatic migration", () => {
  const { inventory } = require("../scripts/lib/databaseRelease/inventory");
  const i = inventory(),
    patches = i.artifacts.filter((a) =>
      a.path.startsWith("sql/operator-configuration/"),
    );
  expect(patches.map((p) => p.path).sort()).toEqual([
    "sql/operator-configuration/access-model-foundation.sql",
    "sql/operator-configuration/access-model-role-codes.sql",
    "sql/operator-configuration/legacy-item-master-permission.sql",
    "sql/operator-configuration/own-stock-procurement-permission.sql",
    "sql/operator-configuration/owner-access-administration.sql",
    "sql/operator-configuration/permission-administration-bootstrap.sql",
    "sql/operator-configuration/permission-administration-schema.sql",
    "sql/operator-configuration/preapproval-stock-procurement-permission.sql",
    "sql/operator-configuration/surgical-consignment-department-receiving.sql",
  ]);
  expect(
    patches.every((p) => p.classification === "manual_configuration_migration"),
  ).toBe(true);
  expect(i.highest_manual_number).toBe(73);
  // A current-byte in-memory fixture permits testing planner restrictions while
  // the owner reviews the locked inventory registration separately.
  const {
    selectMigrations,
  } = require("../scripts/lib/databaseRelease/planner");
  for (const p of patches)
    expect(() => selectMigrations(i, [path.basename(p.path, ".sql")])).toThrow(
      "FROZEN_REPLAY_DISABLED",
    );
  expect(
    selectMigrations(i).some((a) =>
      a.path.startsWith("sql/operator-configuration/"),
    ),
  ).toBe(false);
  expect(i.artifacts.find((a) => a.id === "073").classification).toBe(
    "manual_recovery_migration",
  );
});
test("bootstrap fails without deliberate parameters and does not infer an account or grant permissions.manage", () => {
  const sql = fs.readFileSync(
    path.join(
      __dirname,
      "../sql/operator-configuration/permission-administration-bootstrap.sql",
    ),
    "utf8",
  );
  expect(sql).toContain("owner_user_id integer := NULL");
  expect(sql).toContain("owner_institute_id integer := NULL");
  expect(sql).toContain("REVIEWED_BOOTSTRAP_PARAMETERS_REQUIRED");
  expect(sql).not.toMatch(/INSERT INTO (?:public\.)?user_permissions/i);
  expect(sql).not.toMatch(/database_release_(?:migrations|attestations)/i);
  expect(protectedCode("permissions.manage")).toBe(true);
});
