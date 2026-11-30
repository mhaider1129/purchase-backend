"use strict";
const database = require("../config/db");
const tx = require("../utils/withTransaction");
const repository = require("../repositories/permissionDelegationRepository");
const { getPermissionsForUserId } = require("../utils/permissionService");
const { protectedCode } = require("./permissionAdministrationService");
const { writeAuditEvent } = require("./auditService");
const fail = (statusCode, code, message) =>
  Object.assign(new Error(message), { statusCode, code });
const id = (v) => {
  if (
    !/^[1-9]\d*$/.test(String(v)) ||
    !Number.isSafeInteger(Number(v)) ||
    Number(v) > 2147483647
  )
    throw fail(400, "INVALID_USER_ID", "A positive user ID is required");
  return Number(v);
};
function createService({ pool = database, audit = writeAuditEvent } = {}) {
  async function actor(db, input) {
    const user = (
      await db.query(
        "SELECT id,name,role,institute_id,is_active FROM public.users WHERE id=$1",
        [id(input)],
      )
    ).rows[0];
    if (!user?.is_active || !user.institute_id)
      throw fail(
        403,
        "DELEGATION_DENIED",
        "An active institute permission manager is required",
      );
    const grants = await getPermissionsForUserId(user.id, db);
    if (!grants.permissions.includes("permissions.manage"))
      throw fail(
        403,
        "DELEGATION_DENIED",
        "Permission required: permissions.manage",
      );
    return user;
  }
  async function view(db, input) {
    const user = await actor(db, input),
      state = await repository.state(db, user.institute_id);
    const base = {
      installed: !!state,
      user_id: user.id,
      institute_id: user.institute_id,
      can_configure: false,
      can_administer: !!state?.policy.administrators.some(
        (a) => a.userId === user.id,
      ),
      schema_patch:
        "sql/operator-configuration/permission-administration-schema.sql",
      bootstrap_patch:
        "sql/operator-configuration/permission-administration-bootstrap.sql",
    };
    if (!state)
      return {
        ...base,
        owners: [],
        delegations: [],
        users: [],
        permissions: [],
        version: null,
      };
    const owner = state.owners.find(
      (o) =>
        o.user_id === user.id && o.eligible && o.grantablePermissions.length,
    );
    if (!owner)
      return {
        ...base,
        owners: [],
        delegations: [],
        users: [],
        permissions: [],
        version: null,
      };
    const permissions = (
      await db.query(
        "SELECT code,name,description FROM public.permissions WHERE code=ANY($1::text[]) ORDER BY code",
        [owner.grantablePermissions],
      )
    ).rows;
    const users = (
      await db.query(
        `SELECT u.id,u.name,u.role FROM public.users u WHERE u.institute_id=$1 AND u.is_active AND
   (lower(btrim(u.role))='admin' OR EXISTS(SELECT 1 FROM public.user_permissions up JOIN public.permissions p ON p.id=up.permission_id WHERE up.user_id=u.id AND p.code='permissions.manage') OR EXISTS(SELECT 1 FROM public.roles r JOIN public.role_permissions rp ON rp.role_id=r.id JOIN public.permissions p ON p.id=rp.permission_id WHERE lower(btrim(r.name))=lower(btrim(u.role)) AND p.code='permissions.manage')) ORDER BY u.name,u.id LIMIT 200`,
        [user.institute_id],
      )
    ).rows;
    return {
      ...base,
      can_configure: true,
      owners: state.owners.map((o) => ({
        user_id: o.user_id,
        name: o.name,
        eligible: o.eligible,
        grantable_permissions: o.grantablePermissions,
      })),
      delegations: state.delegations.map((d) => ({
        user_id: d.user_id,
        name: d.name,
        active: d.active,
        eligible: d.eligible,
        revision: String(d.revision),
        grantable_permissions: d.grantablePermissions,
      })),
      users,
      permissions,
      audit: (
        await db.query(
          "SELECT action,actor_id,target_id,created_at,description FROM public.audit_logs WHERE CASE WHEN action IN ('PERMISSION_ADMIN_DELEGATION_CHANGED','PERMISSION_ADMIN_OWNER_BOOTSTRAPPED') THEN details::jsonb->>'instituteId' ELSE NULL END=$1::text ORDER BY id DESC LIMIT 20",
          [user.institute_id],
        )
      ).rows,
      version: repository.hash({ user, state: state.version, permissions }),
    };
  }
  async function get(input) {
    return tx((db) => view(db, input), { pool });
  }
  async function update(input, targetId, body) {
    targetId = id(targetId);
    input = id(input);
    if (
      !body ||
      Object.keys(body).some(
        (k) =>
          ![
            "active",
            "grantable_permissions",
            "expected_version",
            "reason",
          ].includes(k),
      ) ||
      typeof body.active !== "boolean" ||
      !Array.isArray(body.grantable_permissions) ||
      body.grantable_permissions.some(
        (p) => typeof p !== "string" || !p || p.trim() !== p,
      ) ||
      new Set(body.grantable_permissions).size !==
        body.grantable_permissions.length ||
      typeof body.expected_version !== "string" ||
      !/^[a-f0-9]{64}$/.test(body.expected_version)
    )
      throw fail(
        400,
        "INVALID_DELEGATION",
        "Explicit delegation state, finite permissions and current review version are required",
      );
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (reason.length < 10 || reason.length > 2000)
      throw fail(
        400,
        "DELEGATION_REASON_REQUIRED",
        "A reason of 10 to 2000 characters is required",
      );
    if (
      (body.active && !body.grantable_permissions.length) ||
      (!body.active && body.grantable_permissions.length)
    )
      throw fail(
        400,
        "INVALID_DELEGATION",
        "Active delegations require permissions; revoked delegations must have an empty list",
      );
    return tx(
      async (db) => {
        await actor(db, input);
        await db.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('permission-administration:v1',0))",
        );
        await db.query(
          "SELECT id FROM public.users WHERE id=ANY($1::int[]) AND institute_id=(SELECT institute_id FROM public.users WHERE id=$2) ORDER BY id FOR UPDATE",
          [[input, targetId], input],
        );
        await db.query(
          "SELECT r.id FROM public.roles r WHERE lower(btrim(r.name)) IN (SELECT lower(btrim(role)) FROM public.users WHERE id=ANY($1::int[])) ORDER BY r.id FOR SHARE",
          [[input, targetId]],
        );
        const before = await view(db, input);
        if (!before.can_configure)
          throw fail(
            403,
            "OWNER_REQUIRED",
            "Only a manually bootstrapped institute owner may configure delegations",
          );
        if (before.version !== body.expected_version)
          throw fail(
            409,
            "STALE_DELEGATION",
            "Configuration changed. Refresh and review again",
          );
        const target = (
          await db.query(
            "SELECT id,institute_id,is_active FROM public.users WHERE id=$1",
            [targetId],
          )
        ).rows[0];
        if (
          !target ||
          Number(target.institute_id) !== Number(before.institute_id)
        )
          throw fail(404, "USER_NOT_FOUND", "User not found");
        if (
          input === targetId ||
          (
            await db.query(
              "SELECT 1 FROM wici_access.owners WHERE user_id=$1",
              [targetId],
            )
          ).rowCount
        )
          throw fail(
            403,
            "PROTECTED_OWNER",
            "Owners and your own authority cannot be edited here",
          );
        if (
          body.active &&
          (!target.is_active ||
            !(await getPermissionsForUserId(targetId, db)).permissions.includes(
              "permissions.manage",
            ))
        )
          throw fail(
            409,
            "INELIGIBLE_ADMINISTRATOR",
            "An active user with existing permissions.manage is required; no broad permission is granted automatically",
          );
        const codes = [...body.grantable_permissions].sort();
        if (
          codes.some(
            (c) =>
              protectedCode(c) || !before.permissions.some((p) => p.code === c),
          )
        )
          throw fail(
            403,
            "GRANT_OUTSIDE_OWNER_ENVELOPE",
            "Delegation exceeds your reviewed permission envelope",
          );
        const prior = (
          await db.query(
            "SELECT * FROM wici_access.delegations WHERE user_id=$1 FOR UPDATE",
            [targetId],
          )
        ).rows[0];
        const previousCodes = (
          await db.query(
            "SELECT permission_code FROM wici_access.delegation_grants WHERE user_id=$1 ORDER BY permission_code",
            [targetId],
          )
        ).rows.map((g) => g.permission_code);
        if (
          prior &&
          prior.active === body.active &&
          prior.configured_by === input &&
          JSON.stringify(previousCodes) === JSON.stringify(codes)
        )
          return { ...before, changed: false };
        await db.query(
          `INSERT INTO wici_access.delegations(user_id,institute_id,configured_by,active) VALUES($1,$2,$3,$4)
    ON CONFLICT(user_id) DO UPDATE SET configured_by=EXCLUDED.configured_by,active=EXCLUDED.active,revision=wici_access.delegations.revision+1,updated_at=now()`,
          [targetId, before.institute_id, input, body.active],
        );
        await db.query(
          "DELETE FROM wici_access.delegation_grants WHERE user_id=$1",
          [targetId],
        );
        await db.query(
          "INSERT INTO wici_access.delegation_grants(user_id,permission_code) SELECT $1,c FROM unnest($2::text[])c",
          [targetId, codes],
        );
        const after = await view(db, input);
        await audit({
          client: db,
          entityType: "user",
          entityId: targetId,
          action: "PERMISSION_ADMIN_DELEGATION_CHANGED",
          actorUserId: input,
          instituteId: before.institute_id,
          reason,
          beforeData: prior
            ? { ...prior, grantable_permissions: previousCodes }
            : null,
          afterData: after.delegations.find((d) => d.user_id === targetId),
          metadata: {
            businessPermissionsChanged: false,
            rootOwnerChanged: false,
          },
        });
        return { ...after, changed: true };
      },
      { pool },
    );
  }
  return { get, update };
}
module.exports = { createService };
