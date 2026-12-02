const express = require("express");
const router = express.Router();
const { authenticateUser } = require("../middleware/authMiddleware");
const {
  listPermissions,
  getUserPermissions,
  updateUserPermissions,
} = require("../controllers/permissionsController");

router.use(authenticateUser);

const ownerAdministration =
  require("../services/ownerAdministrationService").createService();
router.get("/owner-administration", async (req, res, next) => {
  try {
    res.json(await ownerAdministration.directory(req.user.id));
  } catch (e) {
    next(e);
  }
});
router.get("/owner-administration/users/:userId", async (req, res, next) => {
  try {
    res.json(await ownerAdministration.get(req.user.id, req.params.userId));
  } catch (e) {
    next(e);
  }
});
router.put(
  "/owner-administration/users/:userId/direct-grants",
  async (req, res, next) => {
    try {
      res.json(
        await ownerAdministration.update(
          req.user.id,
          req.params.userId,
          req.body,
        ),
      );
    } catch (e) {
      next(e);
    }
  },
);

const delegations =
  require("../services/permissionDelegationService").createService();
router.get("/administration", async (req, res, next) => {
  try {
    res.json(await delegations.get(req.user.id));
  } catch (e) {
    next(e);
  }
});
router.put("/administration/:userId", async (req, res, next) => {
  try {
    res.json(
      await delegations.update(req.user.id, req.params.userId, req.body),
    );
  } catch (e) {
    next(e);
  }
});
// New clients use a distinct write route: rolling back to a legacy backend must
// return404, never interpret a v2 body as an empty legacy permission array.
router.put("/users/:userId/direct-grants", updateUserPermissions);
const accessModel = require("../services/accessModelService").createService();
router.get("/access-model", async (req, res, next) => {
  try {
    res.json(await accessModel.directory(req.user.id));
  } catch (e) {
    next(e);
  }
});
router.get("/access-model/users/:userId", async (req, res, next) => {
  try {
    res.json(await accessModel.get(req.user.id, req.params.userId));
  } catch (e) {
    next(e);
  }
});
router.put("/access-model/users/:userId/profile", async (req, res, next) => {
  try {
    res.json(
      await accessModel.updateProfile(req.user.id, req.params.userId, req.body),
    );
  } catch (e) {
    next(e);
  }
});
router.post("/access-model/users/:userId/proposals", async (req, res, next) => {
  try {
    res.json(
      await accessModel.propose(req.user.id, req.params.userId, req.body),
    );
  } catch (e) {
    next(e);
  }
});
router.post(
  "/access-model/users/:userId/proposals/:proposalId/revoke",
  async (req, res, next) => {
    try {
      res.json(
        await accessModel.revoke(
          req.user.id,
          req.params.userId,
          req.params.proposalId,
          req.body,
        ),
      );
    } catch (e) {
      next(e);
    }
  },
);
router.get("/", listPermissions);
router.get("/users/:userId", getUserPermissions);
router.put("/users/:userId", updateUserPermissions);

module.exports = router;
