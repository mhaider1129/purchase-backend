"use strict";
const mockService = {
  directory: jest.fn(),
  get: jest.fn(),
  updateProfile: jest.fn(),
  propose: jest.fn(),
  revoke: jest.fn(),
};
jest.mock("../services/accessModelService", () => ({
  createService: () => mockService,
}));
jest.mock("../services/permissionDelegationService", () => ({
  createService: () => ({ get: jest.fn(), update: jest.fn() }),
}));
jest.mock("../services/permissionAdministrationService", () => ({
  createService: () => ({ get: jest.fn(), update: jest.fn() }),
}));
jest.mock("../middleware/authMiddleware", () => ({
  authenticateUser: (req, res, next) => {
    if (!req.headers["x-fixture-user"])
      return res.status(401).json({ code: "INVALID_TOKEN" });
    req.user = { id: 7 };
    next();
  },
}));
const express = require("express"),
  request = require("supertest");
const app = express();
app.use(express.json());
app.use("/api/permissions", require("../routes/permissions"));
app.use((e, req, res, next) =>
  res.status(e.statusCode || 500).json({ code: e.code }),
);
beforeEach(() => {
  jest.clearAllMocks();
  for (const fn of Object.values(mockService))
    fn.mockResolvedValue({ mode: "PROPOSALS_ONLY_NO_RUNTIME_AUTHORITY" });
});
test("anonymous access is rejected before any model service call", async () => {
  await request(app).get("/api/permissions/access-model").expect(401);
  expect(mockService.directory).not.toHaveBeenCalled();
});
test("all management routes bind the authenticated actor, not a body actor", async () => {
  await request(app)
    .get("/api/permissions/access-model")
    .set("x-fixture-user", "yes")
    .expect(200);
  expect(mockService.directory).toHaveBeenCalledWith(7);
  await request(app)
    .get("/api/permissions/access-model/users/9")
    .set("x-fixture-user", "yes")
    .expect(200);
  expect(mockService.get).toHaveBeenCalledWith(7, "9");
  const body = { actor: 999 };
  await request(app)
    .put("/api/permissions/access-model/users/9/profile")
    .set("x-fixture-user", "yes")
    .send(body)
    .expect(200);
  expect(mockService.updateProfile).toHaveBeenCalledWith(7, "9", body);
  await request(app)
    .post("/api/permissions/access-model/users/9/proposals")
    .set("x-fixture-user", "yes")
    .send(body)
    .expect(200);
  expect(mockService.propose).toHaveBeenCalledWith(7, "9", body);
  await request(app)
    .post("/api/permissions/access-model/users/9/proposals/fixture/revoke")
    .set("x-fixture-user", "yes")
    .send(body)
    .expect(200);
  expect(mockService.revoke).toHaveBeenCalledWith(7, "9", "fixture", body);
});
test("fail-closed owner and schema errors retain status/code", async () => {
  mockService.get.mockRejectedValueOnce(
    Object.assign(new Error("denied"), {
      statusCode: 403,
      code: "ACCESS_MODEL_OWNER_REQUIRED",
    }),
  );
  const r = await request(app)
    .get("/api/permissions/access-model/users/9")
    .set("x-fixture-user", "yes")
    .expect(403);
  expect(r.body.code).toBe("ACCESS_MODEL_OWNER_REQUIRED");
});
