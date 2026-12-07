"use strict";
const crypto = require("node:crypto");
const pool = require("../config/db");
const withTransaction = require("../utils/withTransaction");
const { getPermissionsForUserId } = require("../utils/permissionService");
const { writeAuditEvent } = require("./auditService");
const defaultPolicy = require("../config/permissionAdministrationPolicy.json");
const fail = (statusCode, code, message) =>
  Object.assign(new Error(message), { statusCode, code });
const digest = (value) =>
  crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const protectedCode = (code) =>
  /^(?:permissions\.|roles\.|users\.|organization\.|finance\.|approval-authority\.|approval-policy\.|approvals\.(?:override|self-approve)|requests\.cross-|procure-to-pay\.(?:payments|vouchers)\.)/.test(
    code,
  );
const positiveId = (value) => {
  if (
    !/^[1-9]\d*$/.test(String(value)) ||
    !Number.isSafeInteger(Number(value)) ||
    Number(value) > 2147483647
  )
    throw fail(400, "INVALID_USER_ID", "A positive user ID is required");
  return Number(value);
};
const sorted = (values) => [...new Set(values)].sort();
function validatePolicy(policy) {
  if (
    !policy ||
    policy.schemaVersion !== 1 ||
    !Array.isArray(policy.administrators) ||
    Object.keys(policy).some(
      (k) => !["schemaVersion", "administrators"].includes(k),
    )
  )
    throw fail(
      503,
      "ADMINISTRATION_POLICY_INVALID",
      "Permission administration policy requires review",
    );
  const seen = new Set();
  for (const a of policy.administrators) {
    if (
      !a ||
      Object.keys(a).some(
        (k) => !["userId", "instituteId", "grantablePermissions"].includes(k),
      ) ||
      !Array.isArray(a.grantablePermissions) ||
      !a.grantablePermissions.length
    )
      throw fail(
        503,
        "ADMINISTRATION_POLICY_INVALID",
        "Permission administration policy requires review",
      );
    if (typeof a.userId !== "number" || typeof a.instituteId !== "number")
      throw fail(
        503,
        "ADMINISTRATION_POLICY_INVALID",
        "Administrator identities must be integers",
      );
    try {
      positiveId(a.userId);
      positiveId(a.instituteId);
    } catch {
      throw fail(
        503,
        "ADMINISTRATION_POLICY_INVALID",
        "Administrator identities require review",
      );
    }
    if (
      seen.has(a.userId) ||
      a.grantablePermissions.some(
        (p) =>
          typeof p !== "string" ||
          !/^[a-z0-9][a-z0-9.-]*$/.test(p) ||
          protectedCode(p),
      ) ||
      sorted(a.grantablePermissions).length !== a.grantablePermissions.length
    )
      throw fail(
        503,
        "ADMINISTRATION_POLICY_INVALID",
        "Permission administration policy contains invalid or protected delegation",
      );
    seen.add(a.userId);
  }
  return policy;
}
function createService({
  database = pool,
  policy = null,
  permissions = getPermissionsForUserId,
  audit = writeAuditEvent,
  ownerMode = false,
} = {}) {
  async function context(client, actorId, targetId, write = false) {
    actorId = positiveId(actorId);
    targetId = positiveId(targetId);
    // Every permission write shares this lock. User rows also serialize existing
    // user-management writers; role rows protect name changes during inheritance.
    if (write)
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('permission-administration:v1',0))",
      );
    const users = (
      await client.query(
        `SELECT id,role,institute_id,is_active FROM users WHERE id=ANY($1::int[]) ORDER BY id ${write ? "FOR UPDATE" : "FOR SHARE"}`,
        [sorted([actorId, targetId])],
      )
    ).rows;
    const actor = users.find((u) => Number(u.id) === actorId),
      target = users.find((u) => Number(u.id) === targetId);
    if (!actor?.is_active || !actor.institute_id)
      throw fail(
        403,
        "ADMINISTRATION_DENIED",
        "An active institute administrator is required",
      );
    await client.query(
      "SELECT id FROM roles WHERE lower(btrim(name))=ANY($1::text[]) ORDER BY id FOR SHARE",
      [
        [actor.role, target?.role || ""].map((r) =>
          String(r).trim().toLowerCase(),
        ),
      ],
    );
    await client.query(
      "SELECT permission_id FROM user_permissions WHERE user_id=ANY($1::int[]) ORDER BY user_id,permission_id FOR SHARE",
      [sorted([actorId, targetId])],
    );
    await client.query(
      "SELECT rp.role_id,rp.permission_id FROM role_permissions rp JOIN roles r ON r.id=rp.role_id WHERE lower(btrim(r.name))=ANY($1::text[]) ORDER BY rp.role_id,rp.permission_id FOR SHARE OF rp",
      [
        [actor.role, target?.role || ""].map((r) =>
          String(r).trim().toLowerCase(),
        ),
      ],
    );
    const actorGrants = await permissions(actorId, client);
    if (
      !actorGrants?.found ||
      !actorGrants.permissions?.includes("permissions.manage")
    )
      throw fail(
        403,
        "ADMINISTRATION_DENIED",
        "Permission required: permissions.manage",
      );
    if (!target || Number(target.institute_id) !== Number(actor.institute_id))
      throw fail(404, "USER_NOT_FOUND", "User not found");
    const catalog = (
      await client.query(
        "SELECT id,code FROM permissions ORDER BY code FOR SHARE",
      )
    ).rows;
    const direct = (
      await client.query(
        "SELECT p.code FROM user_permissions up JOIN permissions p ON p.id=up.permission_id WHERE up.user_id=$1 ORDER BY p.code",
        [targetId],
      )
    ).rows.map((p) => p.code);
    const inherited = (
      await client.query(
        "SELECT p.code,r.id AS role_id,r.name AS role_name FROM roles r JOIN role_permissions rp ON rp.role_id=r.id JOIN permissions p ON p.id=rp.permission_id WHERE lower(btrim(r.name))=lower(btrim($1)) ORDER BY p.code,r.id",
        [target.role],
      )
    ).rows;
    const effective = await permissions(targetId, client);
    const stored = policy
      ? null
      : await require("../repositories/permissionDelegationRepository").state(
          client,
          actor.institute_id,
        );
    const configured = validatePolicy(
      policy || stored?.policy || defaultPolicy,
    );
    const delegation = configured.administrators.find(
      (a) =>
        a.userId === actorId && a.instituteId === Number(actor.institute_id),
    );
    // Owner authority requires BOTH explicit institute ownership and a direct,
    // SQL-reviewed capability. Implicit admin/role inheritance never qualifies.
    let ownerAuthority = false;
    if (ownerMode) {
      const directOwnerCapability = (
        await client.query(
          "SELECT EXISTS(SELECT 1 FROM public.user_permissions up JOIN public.permissions p ON p.id=up.permission_id WHERE up.user_id=$1 AND p.code='permissions.owner-administer') AS present",
          [actorId],
        )
      ).rows[0]?.present;
      ownerAuthority = !!(
        directOwnerCapability &&
        stored?.owners.some((o) => o.user_id === actorId && o.eligible)
      );
      if (!ownerAuthority)
        throw fail(
          403,
          "OWNER_ADMINISTRATION_REQUIRED",
          "Explicit institute ownership and manually configured owner administration are required",
        );
    }
    const ownerTarget = !!stored?.owners.some((o) => o.user_id === targetId);
    const ownerEditable = catalog
      .map((c) => c.code)
      .filter(
        (c) =>
          c !== "permissions.owner-administer" &&
          !c.startsWith("requests.cross-"),
      );
    const privileged =
      String(target.role).trim().toLowerCase() === "admin" ||
      effective.permissions.includes("permissions.manage") ||
      configured.administrators.some((a) => a.userId === targetId);
    // Phase1 cannot safely attach a new capability to the legacy flattened
    // cross-scope union. Complex or foreign scopes require a separate review.
    const scopeEntries = Object.entries(effective.dataScopes || {}).filter(
      ([, v]) => !Array.isArray(v) || v.length,
    );
    const boundedScopes = scopeEntries.every(
      ([key, values]) =>
        key === "institute_ids" &&
        Array.isArray(values) &&
        values.every((v) => String(v) === String(target.institute_id)),
    );
    const selfEdit = ownerMode && actorId === targetId;
    const selfEditable = ownerEditable.filter(code =>
      !protectedCode(code) &&
      (code === "item-master.legacy-maintain" || delegation?.grantablePermissions.includes(code)),
    );
    const editableOwnerCodes = selfEdit ? selfEditable : ownerEditable;
    const canEdit = !!(
      (ownerMode ? ownerAuthority : delegation) &&
      (selfEdit ? selfEditable.length > 0 : actorId !== targetId) &&
      target.is_active &&
      (ownerMode
        ? (selfEdit || !ownerTarget) && String(target.role).trim().toLowerCase() !== "admin"
        : !privileged) &&
      boundedScopes
    );
    if (
      delegation?.grantablePermissions.some(
        (p) => !catalog.some((c) => c.code === p),
      )
    )
      throw fail(
        503,
        "ADMINISTRATION_POLICY_INVALID",
        "Delegation references an unknown permission",
      );
    const inheritedCodes = sorted(inherited.map((r) => r.code));
    const implicit =
      String(target.role).trim().toLowerCase() === "admin"
        ? sorted(
            effective.permissions.filter(
              (p) => !direct.includes(p) && !inheritedCodes.includes(p),
            ),
          )
        : [];
    const view = {
      user_id: targetId,
      contract_version: 2,
      permissions: sorted(effective.permissions),
      direct_permissions: sorted(direct),
      inherited_permissions: inheritedCodes,
      implicit_permissions: implicit,
      data_scopes: effective.dataScopes || {},
      sources: inherited,
      can_edit: canEdit,
      editable_permissions: canEdit
        ? ownerMode
          ? editableOwnerCodes
          : delegation.grantablePermissions
        : [],
      ...(ownerMode
        ? {
            administration_mode: "INSTITUTE_OWNER",
            self_edit: selfEdit,
            critical_permissions: selfEdit ? selfEditable : ownerEditable.filter(protectedCode),
            critical_confirmation: `CHANGE ACCESS FOR USER ${targetId}`,
          }
        : {}),
      read_only_reason: canEdit
        ? null
        : actorId === targetId && !ownerMode
          ? "SELF_EDIT_PROHIBITED"
          : ownerMode && ownerTarget && !selfEdit
            ? "OWNER_ACCOUNT_PROTECTED"
            : (
                  ownerMode
                    ? String(target.role).trim().toLowerCase() === "admin"
                    : privileged
                )
              ? "PROTECTED_ADMINISTRATOR"
              : !target.is_active
                ? "INACTIVE_TARGET"
                : !boundedScopes
                  ? "SCOPED_TARGET_REQUIRES_REVIEW"
                  : "ADMINISTRATOR_NOT_CONFIGURED",
    };
    view.version = digest({
      target,
      actor,
      actorGrants,
      ownerMode,
      view,
      catalog,
      policy: configured,
      policyRevision: stored?.version || null,
    });
    return { actor, target, view, catalog, policy: configured };
  }
  async function get(actorId, targetId) {
    return withTransaction(
      async (c) => (await context(c, actorId, targetId)).view,
      { pool: database },
    );
  }
  async function update(actorId, targetId, body) {
    if (
      !body ||
      body.contract_version !== 2 ||
      Object.keys(body).some(
        (k) =>
          ![
            "contract_version",
            "direct_permissions",
            "expected_version",
            "reason",
            ...(ownerMode ? ["critical_confirmation"] : []),
          ].includes(k),
      ) ||
      !Array.isArray(body.direct_permissions) ||
      body.direct_permissions.some(
        (p) => typeof p !== "string" || !p || p.trim() !== p,
      ) ||
      sorted(body.direct_permissions).length !==
        body.direct_permissions.length ||
      !/^[a-f0-9]{64}$/.test(body.expected_version || "")
    )
      throw fail(
        400,
        "DIRECT_GRANT_CONTRACT_REQUIRED",
        "Refresh Management and submit explicit direct permissions with the current version",
      );
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (reason.length < 10 || reason.length > 2000)
      throw fail(
        400,
        "ACCESS_CHANGE_REASON_REQUIRED",
        "A reason of 10 to 2000 characters is required",
      );
    return withTransaction(
      async (client) => {
        const {
          actor,
          target,
          view,
          catalog,
          policy: activePolicy,
        } = await context(client, actorId, targetId, true);
        if (!view.can_edit)
          throw fail(
            403,
            view.read_only_reason,
            "This account cannot be edited through permission administration",
          );
        if (view.version !== body.expected_version)
          throw fail(
            409,
            "STALE_ACCESS_VERSION",
            "Access changed. Refresh and review before saving",
          );
        const desired = sorted(body.direct_permissions);
        if (desired.some((p) => !catalog.some((c) => c.code === p)))
          throw fail(400, "UNKNOWN_PERMISSION", "Unknown permission code");
        const changes = sorted([
          ...view.direct_permissions.filter((p) => !desired.includes(p)),
          ...desired.filter((p) => !view.direct_permissions.includes(p)),
        ]);
        if (
          changes.some(
            (p) =>
              (!ownerMode && protectedCode(p)) ||
              !view.editable_permissions.includes(p),
          )
        )
          throw fail(
            403,
            "GRANT_OUTSIDE_DELEGATION",
            "The requested change is outside your grantable permissions",
          );
        if (
          ownerMode &&
          changes.some(code => view.critical_permissions.includes(code)) &&
          body.critical_confirmation !== view.critical_confirmation
        )
          throw fail(
            400,
            "CRITICAL_ACCESS_CONFIRMATION_REQUIRED",
            "Review critical permissions and type the exact target confirmation before saving",
          );
        if (!changes.length) return { ...view, changed: false };
        // Direct grants only. Preserve unrelated grants; never materialize inherited
        // or implicit administrator grants from the effective-access display.
        await client.query(
          "DELETE FROM user_permissions WHERE user_id=$1 AND permission_id IN (SELECT id FROM permissions WHERE code=ANY($2::text[]))",
          [
            target.id,
            view.direct_permissions.filter((p) => !desired.includes(p)),
          ],
        );
        await client.query(
          "INSERT INTO user_permissions(user_id,permission_id) SELECT $1,id FROM permissions WHERE code=ANY($2::text[]) ON CONFLICT DO NOTHING",
          [
            target.id,
            desired.filter((p) => !view.direct_permissions.includes(p)),
          ],
        );
        const after = (await context(client, actor.id, target.id)).view;
        await audit({
          client,
          entityType: "user",
          entityId: target.id,
          action: ownerMode
            ? "OWNER_DIRECT_PERMISSIONS_CHANGED"
            : "USER_DIRECT_PERMISSIONS_CHANGED",
          actorUserId: actor.id,
          instituteId: actor.institute_id,
          reason,
          beforeData: view,
          afterData: after,
          metadata: {
            contractVersion: 2,
            changedPermissions: changes,
            administrationMode: ownerMode ? "INSTITUTE_OWNER" : "DELEGATED",
            criticalChange: changes.some(code => view.critical_permissions?.includes(code) || protectedCode(code)),
            selfEdit: actor.id === target.id,
            policySha256: digest(activePolicy),
          },
        });
        return { ...after, changed: true };
      },
      { pool: database },
    );
  }
  return { get, update };
}
module.exports = { createService, validatePolicy, protectedCode };
