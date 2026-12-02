"use strict";
const express = require("express"),
  request = require("supertest");
const mockDirectory = jest.fn(),
  mockGet = jest.fn(),
  mockUpdate = jest.fn();
jest.mock("../config/db", () => ({ query: jest.fn() }));
jest.mock("../middleware/authMiddleware", () => ({
  authenticateUser: (req, res, next) => {
    if (req.headers.authorization !== "Bearer synthetic-owner-test")
      return res.sendStatus(401);
    req.user = { id: 7 };
    next();
  },
}));
jest.mock("../services/ownerAdministrationService", () => ({
  createService: () => ({
    directory: mockDirectory,
    get: mockGet,
    update: mockUpdate,
  }),
}));
jest.mock("../services/permissionDelegationService", () => ({
  createService: () => ({}),
}));
jest.mock("../services/accessModelService", () => ({
  createService: () => ({}),
}));
const app = express();
app.use(express.json());
app.use("/permissions", require("../routes/permissions"));
app.use((e, req, res, next) =>
  res.status(e.statusCode || 500).json({ code: e.code }),
);
beforeEach(() => jest.clearAllMocks());
test("owner routes require authentication", async () => {
  await request(app).get("/permissions/owner-administration").expect(401);
  expect(mockDirectory).not.toHaveBeenCalled();
});
test("write binds authenticated actor rather than body identity", async () => {
  mockUpdate.mockResolvedValue({ changed: true });
  const body = { actorId: 999 };
  await request(app)
    .put("/permissions/owner-administration/users/42/direct-grants")
    .set("Authorization", "Bearer synthetic-owner-test")
    .send(body)
    .expect(200);
  expect(mockUpdate).toHaveBeenCalledWith(7, "42", body);
});
test("ordinary managers receive owner-service denial with no alternate route bypass", async () => {
  mockGet.mockRejectedValue(
    Object.assign(Error("Owner required"), {
      statusCode: 403,
      code: "OWNER_ADMINISTRATION_REQUIRED",
    }),
  );
  await request(app)
    .get("/permissions/owner-administration/users/42")
    .set("Authorization", "Bearer synthetic-owner-test")
    .expect(403, { code: "OWNER_ADMINISTRATION_REQUIRED" });
});
