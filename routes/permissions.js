const express = require("express");
const router = express.Router();
const { authenticateUser } = require("../middleware/authMiddleware");
const {
  listPermissions,
  getUserPermissions,
  updateUserPermissions,
} = require("../controllers/permissionsController");

router.use(authenticateUser);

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
router.get("/", listPermissions);
router.get("/users/:userId", getUserPermissions);
router.put("/users/:userId", updateUserPermissions);

module.exports = router;
