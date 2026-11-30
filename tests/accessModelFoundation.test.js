"use strict";
jest.mock("../config/db", () => ({ connect: jest.fn() }));
const { createService } = require("../services/accessModelService");
const good = {
  expected_version: "a".repeat(64),
  reason: "Reviewed model metadata change",
};
test.each([
  { job_title: "Doctor", profession: "Physician", ...good, role: "Admin" },
  { job_title: "x".repeat(121), profession: "Pharmacist", ...good },
  { job_title: "Doctor", profession: "Physician", ...good, reason: " " },
])(
  "personnel body rejects unknown authority fields and malformed metadata %#",
  async (body) => {
    const pool = { connect: jest.fn() };
    await expect(
      createService({ pool }).updateProfile(1, 2, body),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(pool.connect).not.toHaveBeenCalled();
  },
);
test.each([
  {
    role_id: 1,
    scope: { type: "institute", id: 2 },
    valid_from: "2026-11-30T00:00:00.000Z",
    valid_until: "2027-01-01T00:00:00.000Z",
    ...good,
  },
  {
    role_id: 1,
    scope: { type: "department", id: 2, warehouse_id: 3 },
    valid_from: "2026-11-30T00:00:00.000Z",
    valid_until: "2027-01-01T00:00:00.000Z",
    ...good,
  },
  {
    role_id: 1,
    scope: { type: "institute" },
    valid_from: "2026-11-30",
    valid_until: "infinity",
    ...good,
  },
  {
    role_id: 1,
    scope: { type: "all" },
    valid_from: "2026-11-30T00:00:00.000Z",
    valid_until: "2027-01-01T00:00:00.000Z",
    ...good,
  },
])(
  "ambiguous scope and validity cannot reach a transaction %#",
  async (body) => {
    const pool = { connect: jest.fn() };
    await expect(
      createService({ pool }).propose(1, 2, body),
    ).rejects.toMatchObject({ statusCode: 400 });
    expect(pool.connect).not.toHaveBeenCalled();
  },
);
test("new SQL is manual configuration, preserves73manual recovery and never enters automatic planning", () => {
  const i = require("../scripts/lib/databaseRelease/inventory").inventory();
  const patches = i.artifacts.filter((r) =>
    r.path.includes("operator-configuration/access-model-"),
  );
  expect(patches).toHaveLength(2);
  expect(
    patches.every(
      (r) =>
        r.classification === "manual_configuration_migration" &&
        r.id === null &&
        r.execution_evidence === "UNVERIFIED",
    ),
  ).toBe(true);
  const {
    selectMigrations,
  } = require("../scripts/lib/databaseRelease/planner");
  expect(
    selectMigrations(i).some((r) => patches.some((p) => p.path === r.path)),
  ).toBe(false);
  for (const p of patches)
    expect(() =>
      selectMigrations(i, [require("path").basename(p.path, ".sql")]),
    ).toThrow("FROZEN_REPLAY_DISABLED");
  expect(i.artifacts.find((r) => r.id === "073").classification).toBe(
    "manual_recovery_migration",
  );
  expect(i.highest_manual_number).toBe(73);
});
