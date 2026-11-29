"use strict";
jest.mock("../config/db", () => ({ connect: jest.fn() }));
const {
  validatePolicy,
  protectedCode,
  createService,
} = require("../services/permissionAdministrationService");
const valid = {
  schemaVersion: 1,
  administrators: [
    { userId: 1, instituteId: 1, grantablePermissions: ["requests.view-all"] },
  ],
};
test("unconfigured policy grants no administrative delegation", () =>
  expect(
    validatePolicy({ schemaVersion: 1, administrators: [] }).administrators,
  ).toEqual([]));
test.each([
  "approval-authority.ceo",
  "finance.override-mismatch",
  "permissions.manage",
  "roles.manage",
  "users.manage",
  "organization.manage",
  "approvals.self-approve",
  "requests.cross-institute",
  "procure-to-pay.payments.manage",
])("protected delegation %s is rejected", (code) => {
  expect(protectedCode(code)).toBe(true);
  expect(() =>
    validatePolicy({
      schemaVersion: 1,
      administrators: [
        { ...valid.administrators[0], grantablePermissions: [code] },
      ],
    }),
  ).toThrow();
});
test.each([
  null,
  {},
  { schemaVersion: 2, administrators: [] },
  {
    schemaVersion: 1,
    administrators: [
      {
        userId: "1",
        instituteId: 1,
        grantablePermissions: ["requests.view-all"],
      },
    ],
  },
  {
    schemaVersion: 1,
    administrators: [...valid.administrators, ...valid.administrators],
  },
  {
    schemaVersion: 1,
    administrators: [
      {
        ...valid.administrators[0],
        grantablePermissions: ["requests.view-all", "requests.view-all"],
      },
    ],
  },
])("invalid policy fails closed %#", (policy) =>
  expect(() => validatePolicy(policy)).toThrow(),
);
test("valid finite delegation is accepted", () =>
  expect(validatePolicy(valid)).toEqual(valid));
test.each([
  { permissions: ["requests.view-all"] },
  { contract_version: 2, direct_permissions: null },
  {
    contract_version: 2,
    direct_permissions: ["x", "x"],
    expected_version: "a".repeat(64),
    reason: "Review grants",
  },
])("old or malformed client cannot mutate %#", async (body) => {
  const database = { connect: jest.fn() };
  await expect(
    createService({ database }).update(1, 2, body),
  ).rejects.toMatchObject({ code: "DIRECT_GRANT_CONTRACT_REQUIRED" });
  expect(database.connect).not.toHaveBeenCalled();
});
