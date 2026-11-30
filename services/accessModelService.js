"use strict";
const poolDefault = require("../config/db");
const transaction = require("../utils/withTransaction");
const metadata = require("../repositories/accessModelRepository");
const delegation = require("../repositories/permissionDelegationRepository");
const { getPermissionsForUserId } = require("../utils/permissionService");
const { protectedCode } = require("./permissionAdministrationService");
const { writeAuditEvent } = require("./auditService");
const { randomUUID } = require("node:crypto");
const fail = (statusCode, code, message) =>
  Object.assign(new Error(message), { statusCode, code });
const id = (value) => {
  if (
    !/^[1-9]\d*$/.test(String(value)) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) > 2147483647
  )
    throw fail(
      400,
      "INVALID_ACCESS_MODEL_ID",
      "A positive integer ID is required",
    );
  return Number(value);
};
const exact = (body, keys) => {
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).some((k) => !keys.includes(k)) ||
    keys.some((k) => !Object.hasOwn(body, k))
  )
    throw fail(
      400,
      "ACCESS_MODEL_BODY_REQUIRED",
      "Explicit reviewed fields are required; unknown fields are rejected",
    );
};
const review = (body) => {
  if (
    typeof body.expected_version !== "string" ||
    !/^[a-f0-9]{64}$/.test(body.expected_version) ||
    typeof body.reason !== "string" ||
    body.reason.trim().length < 10 ||
    body.reason.trim().length > 2000
  )
    throw fail(
      400,
      "ACCESS_MODEL_REVIEW_REQUIRED",
      "A current review version and reason of10–2000characters are required",
    );
};
const text = (value) => {
  if (typeof value !== "string" || value.trim().length > 120)
    throw fail(
      400,
      "INVALID_PERSONNEL_TEXT",
      "Job title and profession must be text of at most120characters",
    );
  return value.trim();
};
const instant = (value) => {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  )
    throw fail(
      400,
      "INVALID_ROLE_VALIDITY",
      "Explicit finite UTC timestamps are required",
    );
  return value;
};
function createService({
  pool = poolDefault,
  audit = writeAuditEvent,
  clock = () => new Date(),
} = {}) {
  async function authority(db, actorId) {
    const actor = (
      await db.query(
        "SELECT id,name,role,institute_id,is_active FROM public.users WHERE id=$1",
        [id(actorId)],
      )
    ).rows[0];
    if (
      !actor?.is_active ||
      !actor.institute_id ||
      !(await getPermissionsForUserId(actor.id, db)).permissions.includes(
        "permissions.manage",
      )
    )
      throw fail(
        403,
        "ACCESS_MODEL_DENIED",
        "An active institute permission manager is required",
      );
    const state = await delegation.state(db, actor.institute_id),
      owner = state?.owners.find(
        (o) =>
          o.user_id === actor.id && o.eligible && o.grantablePermissions.length,
      );
    return { actor, state, owner };
  }
  async function catalogue(db, a) {
    return (
      await db.query(`SELECT r.id,r.name,rc.code,COALESCE(array_agg(DISTINCT p.code ORDER BY p.code) FILTER(WHERE p.code IS NOT NULL),'{}'::text[]) AS permissions
   FROM public.roles r LEFT JOIN wici_access_model.role_codes rc ON rc.role_id=r.id LEFT JOIN public.role_permissions rp ON rp.role_id=r.id LEFT JOIN public.permissions p ON p.id=rp.permission_id GROUP BY r.id,r.name,rc.code ORDER BY r.id`)
    ).rows.map((r) => ({
      ...r,
      grants_digest: metadata.hash({
        role_id: r.id,
        code: r.code,
        permissions: r.permissions,
      }),
      blocked_reason: !r.code
        ? "STABLE_CODE_REQUIRED"
        : String(r.name).trim().toLowerCase() === "admin" ||
            !r.permissions.length ||
            r.permissions.some(
              (c) =>
                protectedCode(c) || !a.owner.grantablePermissions.includes(c),
            )
          ? "OUTSIDE_REVIEWED_ENVELOPE"
          : null,
    }));
  }
  async function directory(db, actorId) {
    const a = await authority(db, actorId),
      installed = await metadata.ready(db);
    const base = {
      installed,
      mode: "PROPOSALS_ONLY_NO_RUNTIME_AUTHORITY",
      can_edit: !!a.owner && installed,
      user_id: a.actor.id,
      institute_id: a.actor.institute_id,
      schema_patch: "sql/operator-configuration/access-model-foundation.sql",
      role_code_patch: "sql/operator-configuration/access-model-role-codes.sql",
      users: [],
      roles: [],
      departments: [],
      warehouses: [],
    };
    if (!base.can_edit) return base;
    const [users, departments, warehouses] = await Promise.all([
      db.query(
        "SELECT id,name,role,is_active FROM public.users WHERE institute_id=$1 ORDER BY name,id LIMIT 500",
        [a.actor.institute_id],
      ),
      db.query(
        "SELECT id,name FROM public.departments WHERE institute_id=$1 ORDER BY name,id",
        [a.actor.institute_id],
      ),
      db.query(
        "SELECT id,name FROM public.warehouses WHERE institute_id=$1 AND is_active IS DISTINCT FROM false ORDER BY name,id",
        [a.actor.institute_id],
      ),
    ]);
    return {
      ...base,
      users: users.rows,
      roles: await catalogue(db, a),
      departments: departments.rows,
      warehouses: warehouses.rows,
    };
  }
  async function view(db, actorId, targetId) {
    const a = await authority(db, actorId);
    if (!a.owner)
      throw fail(
        403,
        "ACCESS_MODEL_OWNER_REQUIRED",
        "Only an explicitly bootstrapped institute owner may prepare access changes",
      );
    if (!(await metadata.ready(db)))
      throw fail(
        503,
        "ACCESS_MODEL_SCHEMA_REQUIRED",
        "Review the manual access-model schema patch",
      );
    const user = (
      await db.query(
        "SELECT id,name,role,institute_id,is_active FROM public.users WHERE id=$1 AND institute_id=$2",
        [id(targetId), a.actor.institute_id],
      )
    ).rows[0];
    if (!user) throw fail(404, "USER_NOT_FOUND", "User not found");
    const profile =
      (
        await db.query(
          "SELECT * FROM wici_access_model.personnel_profiles WHERE user_id=$1 AND institute_id=$2",
          [user.id, user.institute_id],
        )
      ).rows[0] || null;
    const roles = await catalogue(db, a),
      live = await getPermissionsForUserId(user.id, db);
    const direct = (
      await db.query(
        "SELECT p.code FROM public.user_permissions up JOIN public.permissions p ON p.id=up.permission_id WHERE up.user_id=$1 ORDER BY p.code",
        [user.id],
      )
    ).rows.map((r) => r.code);
    const proposals = (
      await db.query(
        "SELECT * FROM wici_access_model.role_proposals WHERE user_id=$1 AND institute_id=$2 ORDER BY created_at,id",
        [user.id, user.institute_id],
      )
    ).rows;
    const departments = new Set(
      (
        await db.query(
          "SELECT id FROM public.departments WHERE institute_id=$1",
          [user.institute_id],
        )
      ).rows.map((r) => r.id),
    );
    const warehouses = new Set(
      (
        await db.query(
          "SELECT id FROM public.warehouses WHERE institute_id=$1 AND is_active IS DISTINCT FROM false",
          [user.institute_id],
        )
      ).rows.map((r) => r.id),
    );
    const now = clock().getTime();
    const projected = proposals.map((p) => {
      const role = roles.find((r) => r.id === p.role_id),
        creator = a.state.owners.find(
          (o) => o.user_id === p.created_by && o.eligible,
        );
      const assessment =
        p.status === "REVOKED"
          ? "REVOKED"
          : !user.is_active
            ? "USER_INACTIVE"
            : (p.department_id !== null && !departments.has(p.department_id)) ||
                (p.warehouse_id !== null && !warehouses.has(p.warehouse_id))
              ? "SCOPE_CHANGED_REVIEW_REQUIRED"
              : !role ||
                  p.grants_digest !== role.grants_digest ||
                  JSON.stringify(p.permission_codes) !==
                    JSON.stringify(role.permissions)
                ? "ROLE_CHANGED_REVIEW_REQUIRED"
                : !creator ||
                    p.permission_codes.some(
                      (c) =>
                        !creator.grantablePermissions.includes(c) ||
                        protectedCode(c),
                    )
                  ? "CREATOR_AUTHORITY_CHANGED"
                  : new Date(p.valid_until).getTime() <= now
                    ? "EXPIRED"
                    : new Date(p.valid_from).getTime() > now
                      ? "FUTURE"
                      : "READY_FOR_SHADOW_REVIEW";
      return {
        ...p,
        role_name: role?.name,
        role_code: role?.code,
        assessment,
        runtime_effect: "NONE",
      };
    });
    const organizationAvailable = (
      await db.query(
        "SELECT to_regclass('public.organization_positions') IS NOT NULL AND to_regclass('public.organization_units') IS NOT NULL AS present",
      )
    ).rows[0]?.present;
    const positions = organizationAvailable
      ? (
          await db.query(
            `SELECT op.id,op.position_name,op.position_type,ou.name AS unit_name FROM public.organization_positions op JOIN public.organization_units ou ON ou.id=op.organization_unit_id
   WHERE op.user_id=$1 AND ou.institute_id=$2 AND op.is_active AND ou.is_active AND op.effective_from<=CURRENT_DATE AND (op.effective_to IS NULL OR op.effective_to>=CURRENT_DATE) ORDER BY op.id`,
            [user.id, user.institute_id],
          )
        ).rows
      : [];
    const protectedTarget =
      user.id === a.actor.id ||
      String(user.role).trim().toLowerCase() === "admin" ||
      live.permissions.includes("permissions.manage") ||
      a.state.owners.some((o) => o.user_id === user.id);
    const version = metadata.hash({
      actor: a.actor,
      policy: a.state.version,
      user,
      profile,
      roles,
      proposals: projected,
      direct,
      live,
    });
    return {
      mode: "PROPOSALS_ONLY_NO_RUNTIME_AUTHORITY",
      user,
      profile,
      proposals: projected,
      roles,
      positions_available: organizationAvailable,
      positions,
      live_access: {
        legacy_role: user.role,
        direct_permissions: direct,
        effective_permissions: live.permissions,
        data_scopes: live.dataScopes,
      },
      can_propose: !protectedTarget && !!user.is_active,
      can_revoke: user.id !== a.actor.id,
      version,
    };
  }
  async function locked(db, actorId, targetId) {
    const a = await authority(db, actorId);
    if (!a.owner)
      throw fail(
        403,
        "ACCESS_MODEL_OWNER_REQUIRED",
        "Explicit institute ownership is required",
      );
    await db.query(
      "SELECT pg_advisory_xact_lock(hashtextextended('permission-administration:v1',0))",
    );
    await db.query(
      "SELECT id FROM public.users WHERE id=ANY($1::int[]) AND institute_id=$2 ORDER BY id FOR UPDATE",
      [[id(actorId), id(targetId)], a.actor.institute_id],
    );
    await db.query("SELECT id FROM public.roles ORDER BY id FOR SHARE");
    await db.query(
      "SELECT role_id,permission_id FROM public.role_permissions ORDER BY role_id,permission_id FOR SHARE",
    );
    return view(db, actorId, targetId);
  }
  const stale = (v, body) => {
    if (v.version !== body.expected_version)
      throw fail(
        409,
        "STALE_ACCESS_MODEL_REVIEW",
        "Access metadata changed; refresh and review again",
      );
  };
  async function event(
    db,
    actorId,
    targetId,
    action,
    reason,
    before,
    after,
    institute,
  ) {
    await audit({
      client: db,
      entityType: "user",
      entityId: Number(targetId),
      action,
      actorUserId: Number(actorId),
      targetType: "user",
      targetId: Number(targetId),
      instituteId: institute,
      description: reason.trim(),
      reason: reason.trim(),
      beforeData: before,
      afterData: after,
      metadata: {
        mode: "PROPOSALS_ONLY_NO_RUNTIME_AUTHORITY",
        liveAuthorizationChanged: false,
      },
    });
  }
  async function updateProfile(actorId, targetId, body) {
    exact(body, ["job_title", "profession", "expected_version", "reason"]);
    review(body);
    const title = text(body.job_title),
      profession = text(body.profession);
    return transaction(
      async (db) => {
        const before = await locked(db, actorId, targetId);
        stale(before, body);
        if (
          (before.profile?.job_title || "") === title &&
          (before.profile?.profession || "") === profession
        )
          return { ...before, changed: false };
        const after = (
          await db.query(
            `INSERT INTO wici_access_model.personnel_profiles(user_id,institute_id,job_title,profession,updated_by) VALUES($1,$2,$3,$4,$5)
    ON CONFLICT(user_id) DO UPDATE SET job_title=EXCLUDED.job_title,profession=EXCLUDED.profession,revision=wici_access_model.personnel_profiles.revision+1,updated_by=EXCLUDED.updated_by,updated_at=now() RETURNING *`,
            [
              id(targetId),
              before.user.institute_id,
              title,
              profession,
              id(actorId),
            ],
          )
        ).rows[0];
        await event(
          db,
          actorId,
          targetId,
          "PERSONNEL_PROFILE_UPDATED",
          body.reason,
          before.profile,
          after,
          before.user.institute_id,
        );
        return { ...(await view(db, actorId, targetId)), changed: true };
      },
      { pool },
    );
  }
  async function propose(actorId, targetId, body) {
    exact(body, [
      "role_id",
      "scope",
      "valid_from",
      "valid_until",
      "expected_version",
      "reason",
    ]);
    review(body);
    const roleId = id(body.role_id);
    if (
      !body.scope ||
      !["institute", "department", "warehouse"].includes(body.scope.type)
    )
      throw fail(
        400,
        "INVALID_ROLE_SCOPE",
        "An explicit institute, department or warehouse scope is required",
      );
    exact(
      body.scope,
      body.scope.type === "institute" ? ["type"] : ["type", "id"],
    );
    const scopeId = body.scope.type === "institute" ? null : id(body.scope.id),
      from = instant(body.valid_from),
      until = instant(body.valid_until);
    if (
      Date.parse(until) <= Date.parse(from) ||
      Date.parse(until) <= clock().getTime()
    )
      throw fail(
        400,
        "INVALID_ROLE_VALIDITY",
        "Validity must end in the future and after its start",
      );
    return transaction(
      async (db) => {
        const v = await locked(db, actorId, targetId);
        stale(v, body);
        if (!v.can_propose)
          throw fail(
            403,
            "PROTECTED_ROLE_TARGET",
            "Self, inactive and access-administrator accounts cannot receive role proposals through this path",
          );
        const role = v.roles.find((r) => r.id === roleId);
        if (!role || role.blocked_reason)
          throw fail(
            403,
            "ROLE_OUTSIDE_REVIEWED_ENVELOPE",
            "Role is unmapped, empty, protected or exceeds the owner envelope",
          );
        const dept = body.scope.type === "department" ? scopeId : null,
          warehouse = body.scope.type === "warehouse" ? scopeId : null;
        if (
          dept &&
          !(
            await db.query(
              "SELECT id FROM public.departments WHERE id=$1 AND institute_id=$2",
              [dept, v.user.institute_id],
            )
          ).rowCount
        )
          throw fail(404, "SCOPE_NOT_FOUND", "Scope not found");
        if (
          warehouse &&
          !(
            await db.query(
              "SELECT id FROM public.warehouses WHERE id=$1 AND institute_id=$2 AND is_active IS DISTINCT FROM false",
              [warehouse, v.user.institute_id],
            )
          ).rowCount
        )
          throw fail(404, "SCOPE_NOT_FOUND", "Scope not found");
        if (
          (
            await db.query(
              `SELECT id FROM wici_access_model.role_proposals WHERE user_id=$1 AND institute_id=$2 AND role_id=$3 AND department_id IS NOT DISTINCT FROM $4::int AND warehouse_id IS NOT DISTINCT FROM $5::int AND status='PROPOSED' AND tstzrange(valid_from,valid_until,'[)') && tstzrange($6::timestamptz,$7::timestamptz,'[)')`,
              [
                id(targetId),
                v.user.institute_id,
                roleId,
                dept,
                warehouse,
                from,
                until,
              ],
            )
          ).rowCount
        )
          throw fail(
            409,
            "ROLE_PROPOSAL_OVERLAP",
            "Overlapping role proposal exists for this exact scope",
          );
        const proposal = (
          await db.query(
            `INSERT INTO wici_access_model.role_proposals(id,user_id,institute_id,role_id,department_id,warehouse_id,valid_from,valid_until,permission_codes,grants_digest,created_by,reason)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
            [
              randomUUID(),
              id(targetId),
              v.user.institute_id,
              roleId,
              dept,
              warehouse,
              from,
              until,
              role.permissions,
              role.grants_digest,
              id(actorId),
              body.reason.trim(),
            ],
          )
        ).rows[0];
        await event(
          db,
          actorId,
          targetId,
          "ACCESS_ROLE_PROPOSED",
          body.reason,
          null,
          proposal,
          v.user.institute_id,
        );
        return { ...(await view(db, actorId, targetId)), changed: true };
      },
      { pool },
    );
  }
  async function revoke(actorId, targetId, proposalId, body) {
    exact(body, ["expected_version", "reason"]);
    review(body);
    if (
      typeof proposalId !== "string" ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
        proposalId,
      )
    )
      throw fail(400, "INVALID_PROPOSAL_ID", "A proposal ID is required");
    return transaction(
      async (db) => {
        const v = await locked(db, actorId, targetId);
        stale(v, body);
        if (!v.can_revoke)
          throw fail(
            403,
            "PROTECTED_ROLE_TARGET",
            "Self proposals require independent review",
          );
        const p = v.proposals.find((p) => p.id === proposalId);
        if (!p) throw fail(404, "PROPOSAL_NOT_FOUND", "Proposal not found");
        if (p.status === "REVOKED") return { ...v, changed: false };
        const after = (
          await db.query(
            "UPDATE wici_access_model.role_proposals SET status='REVOKED',revoked_by=$1,revoked_at=now(),revocation_reason=$2 WHERE id=$3 AND user_id=$4 AND institute_id=$5 RETURNING *",
            [
              id(actorId),
              body.reason.trim(),
              proposalId,
              id(targetId),
              v.user.institute_id,
            ],
          )
        ).rows[0];
        await event(
          db,
          actorId,
          targetId,
          "ACCESS_ROLE_PROPOSAL_REVOKED",
          body.reason,
          p,
          after,
          v.user.institute_id,
        );
        return { ...(await view(db, actorId, targetId)), changed: true };
      },
      { pool },
    );
  }
  return {
    directory: (actorId) =>
      transaction((db) => directory(db, actorId), { pool }),
    get: (actorId, targetId) =>
      transaction((db) => view(db, actorId, targetId), { pool }),
    updateProfile,
    propose,
    revoke,
  };
}
module.exports = { createService };
