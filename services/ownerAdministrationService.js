"use strict";
const databaseDefault = require("../config/db");
const withTransaction = require("../utils/withTransaction");
const delegation = require("../repositories/permissionDelegationRepository");
const { getPermissionsForUserId } = require("../utils/permissionService");
const {
  createService: directService,
} = require("./permissionAdministrationService");
const OWNER_CODE = "permissions.owner-administer";
function createService({
  database = databaseDefault,
  permissions = getPermissionsForUserId,
  audit,
} = {}) {
  const direct = directService({
    database,
    permissions,
    audit,
    ownerMode: true,
  });
  async function directory(actorId) {
    return withTransaction(
      async (db) => {
        const actor = (
          await db.query(
            "SELECT id,institute_id,is_active FROM public.users WHERE id=$1 FOR SHARE",
            [actorId],
          )
        ).rows[0];
        const live =
          actor?.is_active &&
          actor.institute_id &&
          (await permissions(actorId, db));
        if (!live?.found || !live.permissions.includes("permissions.manage"))
          throw Object.assign(
            new Error("An active permission manager is required"),
            { statusCode: 403, code: "OWNER_ADMINISTRATION_DENIED" },
          );
        const state = await delegation.state(db, actor.institute_id);
        const proof = (
          await db.query(
            "SELECT EXISTS(SELECT 1 FROM public.user_permissions up JOIN public.permissions p ON p.id=up.permission_id WHERE up.user_id=$1 AND p.code=$2) AS present",
            [actorId, OWNER_CODE],
          )
        ).rows[0]?.present;
        const configured = !!(
          proof &&
          state?.owners.some((o) => o.user_id === actorId && o.eligible)
        );
        return {
          configured,
          user_id: actorId,
          institute_id: actor.institute_id,
          mode: "INSTITUTE_OWNER_DIRECT_GRANTS_ONLY",
          setup_patch:
            "sql/operator-configuration/owner-access-administration.sql",
          users: configured
            ? (
                await db.query(
                  "SELECT id,name,role,is_active FROM public.users WHERE institute_id=$1 ORDER BY name,id",
                  [actor.institute_id],
                )
              ).rows
            : [],
          permissions: configured
            ? (
                await db.query(
                  "SELECT id,code,name,description FROM public.permissions ORDER BY code",
                )
              ).rows
            : [],
        };
      },
      { pool: database },
    );
  }
  return { directory, get: direct.get, update: direct.update };
}
module.exports = { createService, OWNER_CODE };
