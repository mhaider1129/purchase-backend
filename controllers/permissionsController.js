const pool = require("../config/db");
const createHttpError = require("../utils/httpError");

const ensureCanManagePermissions = (req) => {
  if (!req.user?.hasPermission?.("permissions.manage")) {
    throw createHttpError(
      403,
      "You do not have permission to manage user permissions",
    );
  }
};

const listPermissions = async (req, res, next) => {
  try {
    ensureCanManagePermissions(req);
  } catch (err) {
    return next(err);
  }

  try {
    const { rows } = await pool.query(
      `SELECT id, code, name, description
         FROM permissions
        ORDER BY code`,
    );
    res.json(rows);
  } catch (err) {
    console.error("❌ Failed to list permissions:", err);
    next(createHttpError(500, "Failed to load permissions"));
  }
};

const administration =
  require("../services/permissionAdministrationService").createService();
const getUserPermissions = async (req, res, next) => {
  try {
    res.json(await administration.get(req.user?.id, req.params.userId));
  } catch (error) {
    next(error);
  }
};
const updateUserPermissions = async (req, res, next) => {
  try {
    res.json(
      await administration.update(req.user?.id, req.params.userId, req.body),
    );
  } catch (error) {
    next(error);
  }
};

module.exports = {
  listPermissions,
  getUserPermissions,
  updateUserPermissions,
};
