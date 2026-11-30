"use strict";
const express = require("express"),
  request = require("supertest");
const mockGet = jest.fn(),
  mockUpdate = jest.fn();
jest.mock("../services/permissionDelegationService", () => ({
  createService: () => ({ get: mockGet, update: mockUpdate }),
}));
jest.mock("../controllers/permissionsController", () => ({
  listPermissions: (req, res) => res.json([]),
  getUserPermissions: (req, res) => res.json({}),
  updateUserPermissions: (req, res) => res.json({ updated: true }),
}));
jest.mock("../middleware/authMiddleware", () => ({
  authenticateUser: (req, res, next) => {
    if (!req.get("x-synthetic-user"))
      return res.status(401).json({ message: "Authentication required" });
    req.user = { id: Number(req.get("x-synthetic-user")) };
    next();
  },
}));
const app = express();
app.use(express.json());
app.use("/permissions", require("../routes/permissions"));
app.use((e, req, res, next) =>
  res.status(e.statusCode || 500).json({ message: e.message }),
);
beforeEach(() => jest.clearAllMocks());
test("unauthenticated configuration requests never reach the authority service", async () => {
  await request(app).get("/permissions/administration").expect(401);
  expect(mockGet).not.toHaveBeenCalled();
});
test("HTTP configuration uses authenticated actor, route target and service errors", async () => {
  const body = { actorId: 99, is_owner: true };
  mockUpdate.mockRejectedValue(
    Object.assign(new Error("Invalid delegation fields"), { statusCode: 400 }),
  );
  await request(app)
    .put("/permissions/administration/2")
    .set("x-synthetic-user", "7")
    .send(body)
    .expect(400);
  expect(mockUpdate).toHaveBeenCalledWith(7, "2", body);
});
test("new direct-grant route cannot invoke a legacy empty-array writer after rollback", async () => {
  const legacy = express(),
    writer = jest.fn((req, res) => res.json({}));
  legacy.use(express.json());
  legacy.put("/permissions/users/:userId", writer);
  await request(legacy)
    .put("/permissions/users/2/direct-grants")
    .send({ contract_version: 2, direct_permissions: [] })
    .expect(404);
  expect(writer).not.toHaveBeenCalled();
  await request(app)
    .put("/permissions/users/2/direct-grants")
    .set("x-synthetic-user", "7")
    .send({})
    .expect(200);
});
