"use strict";
const assert = require("node:assert/strict");
async function run(client, url) {
  require("./disposableDatabase").disposableDatabaseUrl(url);
  const { Pool } = require("pg"),
    database = new Pool({ connectionString: url });
  const {
    createService,
  } = require("../services/permissionAdministrationService");
  const one = async (sql, p = []) => (await client.query(sql, p)).rows[0];
  let count = 0;
  const test = async (name, fn) => {
    await fn();
    count++;
    console.log("PASS permission administration " + name);
  };
  const actor = Number(
      (
        await one(
          "INSERT INTO users(name,email,password,role,institute_id,is_active) VALUES('Delegated access reviewer','permission-admin-'||gen_random_uuid()||'@invalid.test','synthetic-unused-password','Access reviewer fixture',801,true) RETURNING id",
        )
      ).id,
    ),
    code = "requests.view-all",
    other = "stock-requests.create";
  const role = await one(
    "INSERT INTO roles(name) VALUES('Permission administration fixture') RETURNING id",
  );
  await client.query(
    "INSERT INTO role_permissions(role_id,permission_id) SELECT $1,id FROM permissions WHERE code=$2",
    [role.id, code],
  );
  await client.query(
    "INSERT INTO user_permissions(user_id,permission_id) SELECT $1,id FROM permissions WHERE code='permissions.manage' ON CONFLICT DO NOTHING",
    [actor],
  );
  const make = async (institute = 801) =>
    one(
      "INSERT INTO users(name,email,password,role,institute_id,department_id,is_active) VALUES('Permission fixture','permission-'||gen_random_uuid()||'@invalid.test','not-a-real-password','Permission administration fixture',$1,NULL,true) RETURNING id",
      [institute],
    );
  const policy = {
    schemaVersion: 1,
    administrators: [
      { userId: actor, instituteId: 801, grantablePermissions: [code, other] },
    ],
  };
  const service = createService({ database, policy });
  const command = (v, direct_permissions = []) => ({
    contract_version: 2,
    expected_version: v.version,
    direct_permissions,
    reason: "Reviewed direct access change for synthetic user",
  });
  const audits = async (id) =>
    Number(
      (
        await one(
          "SELECT count(*) n FROM audit_logs WHERE action='USER_DIRECT_PERMISSIONS_CHANGED' AND target_id=$1",
          [id],
        )
      ).n,
    );
  try {
    await test("effective inheritance is not direct; unchanged save never materializes role grants", async () => {
      const u = await make(),
        v = await service.get(actor, u.id);
      assert(v.permissions.includes(code));
      assert(!v.direct_permissions.includes(code));
      assert(v.inherited_permissions.includes(code));
      assert(v.sources.some((s) => s.role_id === role.id));
      assert.equal(
        (await service.update(actor, u.id, command(v))).changed,
        false,
      );
      assert.equal(await audits(u.id), 0);
      assert.equal(
        (
          await one(
            "SELECT count(*) n FROM user_permissions WHERE user_id=$1",
            [u.id],
          )
        ).n,
        "0",
      );
    });
    await test("direct removal preserves inherited access and records one transactional audit", async () => {
      const u = await make();
      await client.query(
        "INSERT INTO user_permissions(user_id,permission_id) SELECT $1,id FROM permissions WHERE code=$2",
        [u.id, code],
      );
      const after = await service.update(
        actor,
        u.id,
        command(await service.get(actor, u.id)),
      );
      assert(!after.direct_permissions.includes(code));
      assert(after.permissions.includes(code));
      assert.equal(await audits(u.id), 1);
      const a = await one(
        "SELECT details FROM audit_logs WHERE action='USER_DIRECT_PERMISSIONS_CHANGED' AND target_id=$1",
        [u.id],
      );
      const d =
        typeof a.details === "string" ? JSON.parse(a.details) : a.details;
      assert(d.beforeData.direct_permissions.includes(code));
      assert(!d.afterData.direct_permissions.includes(code));
      assert.equal(d.instituteId, 801);
    });
    await test("finite delegation grants access without requiring the operator to execute that capability", async () => {
      assert(
        !(
          await require("../utils/permissionService").getPermissionsForUserId(
            actor,
            client,
          )
        ).permissions.includes(other),
      );
      const u = await make();
      const after = await service.update(
        actor,
        u.id,
        command(await service.get(actor, u.id), [other]),
      );
      assert(after.direct_permissions.includes(other));
      assert.equal(await audits(u.id), 1);
    });
    await test("cross-institute target, ordinary actor, self and administrator targets cannot be edited", async () => {
      const u = await make();
      await assert.rejects(
        () => service.get(actor, 9702),
        (e) => e.statusCode === 404,
      );
      await assert.rejects(
        () => service.get(9704, u.id),
        (e) => e.statusCode === 403,
      );
      await assert.rejects(
        () => service.get(9704, 9702),
        (e) => e.statusCode === 403,
      );
      await assert.rejects(
        () => service.get(9704, 2147483647),
        (e) => e.statusCode === 403,
      );
      const own = await service.get(actor, actor);
      assert.equal(own.can_edit, false);
      await assert.rejects(
        () => service.update(actor, actor, command(own)),
        (e) => e.statusCode === 403,
      );
      await client.query(
        "INSERT INTO user_permissions(user_id,permission_id) SELECT $1,id FROM permissions WHERE code='permissions.manage'",
        [u.id],
      );
      const v = await service.get(actor, u.id);
      assert.equal(v.read_only_reason, "PROTECTED_ADMINISTRATOR");
      await assert.rejects(
        () => service.update(actor, u.id, command(v)),
        (e) => e.statusCode === 403,
      );
    });
    await test("legacy arrays, malformed permissions, unknown codes and protected capabilities fail closed", async () => {
      const u = await make(),
        v = await service.get(actor, u.id);
      await assert.rejects(
        () => service.update(actor, u.id, { permissions: [code] }),
        (e) => e.statusCode === 400,
      );
      await assert.rejects(
        () =>
          service.update(actor, u.id, command(v, ["not-a-real-permission"])),
        { code: "UNKNOWN_PERMISSION" },
      );
      await assert.rejects(
        () =>
          service.update(
            actor,
            u.id,
            command(v, ["finance.override-mismatch"]),
          ),
        { code: "GRANT_OUTSIDE_DELEGATION" },
      );
      await assert.rejects(
        () => service.update(actor, u.id, { ...command(v), reason: "" }),
        { code: "ACCESS_CHANGE_REASON_REQUIRED" },
      );
      assert.equal(await audits(u.id), 0);
    });
    await test("unconfigured administration is read only and does not change existing access", async () => {
      const u = await make(),
        disabled = createService({
          database,
          policy: { schemaVersion: 1, administrators: [] },
        }),
        v = await disabled.get(actor, u.id);
      assert.equal(v.can_edit, false);
      assert(v.permissions.includes(code));
      await assert.rejects(() => disabled.update(actor, u.id, command(v)), {
        code: "ADMINISTRATOR_NOT_CONFIGURED",
      });
    });
    await test("concurrent stale saves have exactly one winner and one audit", async () => {
      const u = await make(),
        v = await service.get(actor, u.id);
      const r = await Promise.allSettled([
        service.update(actor, u.id, command(v, [other])),
        service.update(actor, u.id, command(v, [code])),
      ]);
      assert.equal(r.filter((x) => x.status === "fulfilled").length, 1);
      assert.equal(
        r.find((x) => x.status === "rejected").reason.code,
        "STALE_ACCESS_VERSION",
      );
      assert.equal(await audits(u.id), 1);
    });
    await test("role grant changes invalidate the review token", async () => {
      const u = await make(),
        v = await service.get(actor, u.id);
      await client.query(
        "INSERT INTO role_permissions(role_id,permission_id) SELECT $1,id FROM permissions WHERE code=$2 ON CONFLICT DO NOTHING",
        [role.id, other],
      );
      try {
        await assert.rejects(
          () => service.update(actor, u.id, command(v, [other])),
          { code: "STALE_ACCESS_VERSION" },
        );
      } finally {
        await client.query(
          "DELETE FROM role_permissions WHERE role_id=$1 AND permission_id=(SELECT id FROM permissions WHERE code=$2)",
          [role.id, other],
        );
      }
    });
    await test("failed audit rolls back grants and leaves the prior review valid", async () => {
      const u = await make(),
        v = await service.get(actor, u.id);
      await client.query(
        "CREATE FUNCTION fail_permission_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='USER_DIRECT_PERMISSIONS_CHANGED' THEN RAISE EXCEPTION 'INJECTED_PERMISSION_AUDIT_FAILURE'; END IF; RETURN NEW; END $$; CREATE TRIGGER fail_permission_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION fail_permission_audit()",
      );
      try {
        await assert.rejects(
          () => service.update(actor, u.id, command(v, [other])),
          /INJECTED_PERMISSION_AUDIT_FAILURE/,
        );
      } finally {
        await client.query(
          "DROP TRIGGER fail_permission_audit ON audit_logs; DROP FUNCTION fail_permission_audit()",
        );
      }
      assert.equal((await service.get(actor, u.id)).version, v.version);
      assert.equal(await audits(u.id), 0);
    });
    await test("implicit admin and concurrent administrator removals stay protected", async () => {
      const a = await make(),
        b = await make();
      await client.query("UPDATE users SET role='admin' WHERE id=$1", [a.id]);
      await client.query(
        "INSERT INTO user_permissions(user_id,permission_id) SELECT $1,id FROM permissions WHERE code='permissions.manage'",
        [b.id],
      );
      const av = await service.get(actor, a.id),
        bv = await service.get(actor, b.id);
      assert.equal(av.can_edit, false);
      assert.equal(bv.can_edit, false);
      assert(!av.direct_permissions.includes(code));
      assert(av.permissions.includes(code));
      const attempts = await Promise.allSettled([
        service.update(actor, a.id, command(av)),
        service.update(actor, b.id, command(bv)),
      ]);
      assert(
        attempts.every(
          (x) =>
            x.status === "rejected" &&
            x.reason.code === "PROTECTED_ADMINISTRATOR",
        ),
      );
      assert.equal(await audits(a.id), 0);
      assert.equal(await audits(b.id), 0);
    });
    await test("revoked permission administrator cannot use a pending review", async () => {
      const u = await make(),
        v = await service.get(actor, u.id);
      await client.query(
        "DELETE FROM user_permissions WHERE user_id=$1 AND permission_id=(SELECT id FROM permissions WHERE code='permissions.manage')",
        [actor],
      );
      try {
        await assert.rejects(
          () => service.update(actor, u.id, command(v, [other])),
          { code: "ADMINISTRATION_DENIED" },
        );
      } finally {
        await client.query(
          "INSERT INTO user_permissions(user_id,permission_id) SELECT $1,id FROM permissions WHERE code='permissions.manage'",
          [actor],
        );
      }
    });
    await test("legacy flattened foreign scopes cannot widen new grants", async () => {
      const u = await make();
      const ds = await one(
        "INSERT INTO data_scopes(code,name) VALUES('institute_ids','Synthetic institute scope') ON CONFLICT(code) DO UPDATE SET code=EXCLUDED.code RETURNING id",
      );
      if (!ds) throw new Error("Canonical institute scope definition required");
      await client.query(
        "INSERT INTO user_data_scopes(user_id,data_scope_id,scope_value) VALUES($1,$2,$3)",
        [u.id, ds.id, "802"],
      );
      const v = await service.get(actor, u.id);
      assert.equal(v.can_edit, false);
      assert.equal(v.read_only_reason, "SCOPED_TARGET_REQUIRES_REVIEW");
      await assert.rejects(
        () => service.update(actor, u.id, command(v, [other])),
        { code: "SCOPED_TARGET_REQUIRES_REVIEW" },
      );
    });
    await test("actor revocation and target deactivation invalidate pending writes", async () => {
      const u = await make(),
        v = await service.get(actor, u.id);
      await client.query("UPDATE users SET is_active=false WHERE id=$1", [
        actor,
      ]);
      try {
        await assert.rejects(
          () => service.update(actor, u.id, command(v, [other])),
          (e) => e.statusCode === 403,
        );
      } finally {
        await client.query("UPDATE users SET is_active=true WHERE id=$1", [
          actor,
        ]);
      }
      await client.query("UPDATE users SET is_active=false WHERE id=$1", [
        u.id,
      ]);
      await assert.rejects(
        () => service.update(actor, u.id, command(v, [other])),
        { code: "INACTIVE_TARGET" },
      );
    });
    console.log(
      "Permission administration PostgreSQL scenarios passed: " + count,
    );
  } finally {
    await database.end();
  }
}
module.exports = { run };
