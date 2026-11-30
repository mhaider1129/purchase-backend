"use strict";
const assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");
async function run(client, url) {
  require("./disposableDatabase").disposableDatabaseUrl(url);
  const { Pool } = require("pg"),
    pool = new Pool({ connectionString: url });
  const service = require("../services/accessModelService").createService({
    pool,
  });
  const repo = require("../repositories/accessModelRepository");
  const current = require("../utils/permissionService").getPermissionsForUserId;
  const one = async (q, p = []) => (await client.query(q, p)).rows[0];
  const make = async (inst, manager = false) => {
    const u = await one(
      "INSERT INTO users(name,email,password,role,institute_id,is_active) VALUES('Personnel model fixture','model-'||gen_random_uuid()||'@invalid.test','synthetic-unused','Model legacy fixture',$1,true) RETURNING id",
      [inst],
    );
    if (manager)
      await client.query(
        "INSERT INTO user_permissions SELECT $1,id FROM permissions WHERE code='permissions.manage'",
        [u.id],
      );
    return u.id;
  };
  const owner = await make(801, true),
    staff = await make(801),
    foreign = await make(802),
    manager = await make(801, true);
  const beforeLive = async () =>
    JSON.parse(JSON.stringify(await current(staff, client)));
  await client.query(
    "INSERT INTO user_permissions SELECT $1,id FROM permissions WHERE code='stock-requests.create'",
    [staff],
  );
  let passed = 0;
  const test = async (name, fn) => {
    await fn();
    passed++;
    console.log("PASS access model " + name);
  };
  const schema = fs.readFileSync(
    path.join(
      __dirname,
      "../sql/operator-configuration/access-model-foundation.sql",
    ),
    "utf8",
  );
  const roleTemplate = fs.readFileSync(
    path.join(
      __dirname,
      "../sql/operator-configuration/access-model-role-codes.sql",
    ),
    "utf8",
  );
  const register = (roleId, code) =>
    roleTemplate
      .replace(
        "reviewed_role_id integer := NULL",
        "reviewed_role_id integer := " + roleId,
      )
      .replace("stable_code text := ''", "stable_code text := '" + code + "'")
      .replace(
        "operator_reason text := ''",
        "operator_reason text := 'Reviewed synthetic stable role identity'",
      );
  const oldBootstrap = fs
    .readFileSync(
      path.join(
        __dirname,
        "../sql/operator-configuration/permission-administration-bootstrap.sql",
      ),
      "utf8",
    )
    .replace(
      "owner_user_id integer := NULL",
      "owner_user_id integer := " + owner,
    )
    .replace(
      "owner_institute_id integer := NULL",
      "owner_institute_id integer := 801",
    )
    .replace(
      "allowed_codes text[] := ARRAY[]::text[]",
      "allowed_codes text[] := ARRAY['requests.view-all','stock-requests.create','procurement.update-status']::text[]",
    )
    .replace(
      "operator_reason text := ''",
      "operator_reason text := 'Reviewed explicit model fixture owner'",
    );
  const profile = (v, title = "Doctor") => ({
    job_title: title,
    profession: "Physician",
    expected_version: v.version,
    reason: "Reviewed descriptive personnel metadata",
  });
  const baseBody = (
    v,
    roleId,
    scope = { type: "department", id: dept.id },
  ) => ({
    role_id: roleId,
    scope,
    valid_from: new Date(Date.now() - 60000).toISOString(),
    valid_until: new Date(Date.now() + 86400000).toISOString(),
    expected_version: v.version,
    reason: "Reviewed scoped proposed role only",
  });
  let requester, buyer, dept, warehouse, foreignDept, proposalId;
  try {
    await test("uninstalled module is explicit and cannot enable writes", async () => {
      assert.equal(await repo.ready(client), false);
      const d = await service.directory(manager);
      assert.equal(d.installed, false);
      assert.equal(d.can_edit, false);
    });
    const catalog = require("../scripts/lib/databaseRelease/catalog"),
      before = await catalog.snapshot(client);
    await test("private additive schema leaves canonical public catalog unchanged", async () => {
      await client.query(schema);
      assert.equal(await repo.ready(client), true);
      assert.deepEqual(
        catalog.compare(before, await catalog.snapshot(client)),
        [],
      );
    });
    await client.query(oldBootstrap);
    requester = await one(
      "INSERT INTO roles(name) VALUES('Model requester '||gen_random_uuid()) RETURNING id",
    );
    buyer = await one(
      "INSERT INTO roles(name) VALUES('Model buyer '||gen_random_uuid()) RETURNING id",
    );
    await client.query(
      "INSERT INTO role_permissions SELECT $1,id FROM permissions WHERE code='stock-requests.create'",
      [requester.id],
    );
    await client.query(
      "INSERT INTO role_permissions SELECT $1,id FROM permissions WHERE code IN('requests.view-all','procurement.update-status')",
      [buyer.id],
    );
    dept = await one(
      "INSERT INTO departments(name,type,institute_id) VALUES('Model department','Medical',801) RETURNING id",
    );
    foreignDept = await one(
      "INSERT INTO departments(name,type,institute_id) VALUES('Foreign model department','Medical',802) RETURNING id",
    );
    warehouse = await one(
      "INSERT INTO warehouses(name,type,institute_id,department_id,is_active) VALUES('Model warehouse','general',801,$1,true) RETURNING id",
      [dept.id],
    );
    await test("stable identities need explicit reviewed parameters; registration cannot overwrite", async () => {
      try {
        await assert.rejects(
          () => client.query(roleTemplate),
          /REVIEWED_ROLE_CODE_PARAMETERS_REQUIRED/,
        );
      } finally {
        await client.query("ROLLBACK");
      }
      await client.query(register(requester.id, "model-requester"));
      await client.query(register(buyer.id, "model-buyer"));
      try {
        await assert.rejects(
          () => client.query(register(requester.id, "model-requester")),
          /ROLE_CODE_ALREADY_REGISTERED/,
        );
      } finally {
        await client.query("ROLLBACK");
      }
    });
    await test("ordinary permission managers cannot inspect or configure personnel ownership", async () => {
      const d = await service.directory(manager);
      assert.equal(d.can_edit, false);
      assert.deepEqual(d.users, []);
      await assert.rejects(() => service.get(manager, staff), {
        statusCode: 403,
      });
    });
    await test("foreign targets and scopes cannot be used", async () => {
      await assert.rejects(() => service.get(owner, foreign), {
        statusCode: 404,
      });
      const v = await service.get(owner, staff);
      await assert.rejects(
        () =>
          service.propose(
            owner,
            staff,
            baseBody(v, requester.id, {
              type: "department",
              id: foreignDept.id,
            }),
          ),
        { code: "SCOPE_NOT_FOUND" },
      );
    });
    await test("profile edits and no-ops never change legacy role or effective grants", async () => {
      const live = await beforeLive();
      const v = await service.get(owner, staff);
      const saved = await service.updateProfile(owner, staff, profile(v));
      assert.equal(saved.profile.job_title, "Doctor");
      assert.equal(saved.user.role, "Model legacy fixture");
      assert.deepEqual(await beforeLive(), live);
      const count = Number(
        (
          await one(
            "SELECT count(*) n FROM audit_logs WHERE action='PERSONNEL_PROFILE_UPDATED' AND target_id=$1",
            [staff],
          )
        ).n,
      );
      assert.equal(
        (await service.updateProfile(owner, staff, profile(saved))).changed,
        false,
      );
      assert.equal(
        Number(
          (
            await one(
              "SELECT count(*) n FROM audit_logs WHERE action='PERSONNEL_PROFILE_UPDATED' AND target_id=$1",
              [staff],
            )
          ).n,
        ),
        count,
      );
      const audit = await one(
        "SELECT actor_id FROM audit_logs WHERE action='PERSONNEL_PROFILE_UPDATED' AND target_id=$1 ORDER BY id DESC LIMIT 1",
        [staff],
      );
      assert.equal(audit.actor_id, owner);
    });
    await test("unknown privilege fields, invalid dates and ambiguous scopes are rejected", async () => {
      const v = await service.get(owner, staff);
      await assert.rejects(
        () =>
          service.updateProfile(owner, staff, { ...profile(v), role: "Admin" }),
        { statusCode: 400 },
      );
      await assert.rejects(
        () =>
          service.propose(owner, staff, {
            ...baseBody(v, requester.id),
            valid_until: "infinity",
          }),
        { statusCode: 400 },
      );
      await assert.rejects(
        () =>
          service.propose(
            owner,
            staff,
            baseBody(v, requester.id, {
              type: "department",
              id: dept.id,
              warehouse_id: warehouse.id,
            }),
          ),
        { statusCode: 400 },
      );
    });
    await test("several role proposals retain independent tuple scopes and no live authority", async () => {
      const live = await beforeLive();
      let v = await service.get(owner, staff);
      v = await service.propose(owner, staff, baseBody(v, requester.id));
      proposalId = v.proposals[0].id;
      v = await service.propose(
        owner,
        staff,
        baseBody(v, buyer.id, { type: "warehouse", id: warehouse.id }),
      );
      assert.equal(v.proposals.length, 2);
      assert(
        v.proposals.every(
          (p) =>
            p.status === "PROPOSED" &&
            p.runtime_effect === "NONE" &&
            p.assessment === "READY_FOR_SHADOW_REVIEW",
        ),
      );
      assert(
        v.proposals.some(
          (p) => p.department_id === dept.id && p.warehouse_id === null,
        ),
      );
      assert(
        v.proposals.some(
          (p) => p.warehouse_id === warehouse.id && p.department_id === null,
        ),
      );
      assert.deepEqual(await beforeLive(), live);
      assert.equal(
        (await one("SELECT role FROM users WHERE id=$1", [staff])).role,
        "Model legacy fixture",
      );
    });
    await test("stale, overlapping, self and protected targets cannot receive proposals", async () => {
      const v = await service.get(owner, staff),
        body = baseBody(v, requester.id);
      await assert.rejects(() => service.propose(owner, staff, body), {
        code: "ROLE_PROPOSAL_OVERLAP",
      });
      await assert.rejects(
        () =>
          service.propose(owner, staff, {
            ...body,
            expected_version: "0".repeat(64),
          }),
        { code: "STALE_ACCESS_MODEL_REVIEW" },
      );
      await assert.rejects(
        async () =>
          service.propose(
            owner,
            owner,
            baseBody(await service.get(owner, owner), requester.id),
          ),
        { statusCode: 403 },
      );
      await assert.rejects(
        async () =>
          service.propose(
            owner,
            manager,
            baseBody(await service.get(owner, manager), requester.id),
          ),
        { statusCode: 403 },
      );
    });
    await test("role grant changes invalidate a proposal instead of broadening it", async () => {
      await client.query(
        "INSERT INTO role_permissions SELECT $1,id FROM permissions WHERE code='requests.view-all'",
        [requester.id],
      );
      try {
        assert.equal(
          (await service.get(owner, staff)).proposals.find(
            (p) => p.id === proposalId,
          ).assessment,
          "ROLE_CHANGED_REVIEW_REQUIRED",
        );
      } finally {
        await client.query(
          "DELETE FROM role_permissions WHERE role_id=$1 AND permission_id IN(SELECT id FROM permissions WHERE code='requests.view-all')",
          [requester.id],
        );
      }
    });
    await test("protected role capabilities cannot be proposed within an ordinary envelope", async () => {
      await client.query(
        "INSERT INTO role_permissions SELECT $1,id FROM permissions WHERE code='permissions.manage'",
        [requester.id],
      );
      try {
        const v = await service.get(owner, staff);
        await assert.rejects(
          () =>
            service.propose(
              owner,
              staff,
              baseBody(v, requester.id, { type: "institute" }),
            ),
          { code: "ROLE_OUTSIDE_REVIEWED_ENVELOPE" },
        );
      } finally {
        await client.query(
          "DELETE FROM role_permissions WHERE role_id=$1 AND permission_id IN(SELECT id FROM permissions WHERE code='permissions.manage')",
          [requester.id],
        );
      }
    });
    await test("audit failure rolls back personnel metadata and proposal revocation", async () => {
      const failing = require("../services/accessModelService").createService({
        pool,
        audit: async () => {
          throw new Error("synthetic audit failure");
        },
      });
      let v = await service.get(owner, staff);
      await assert.rejects(
        () => failing.updateProfile(owner, staff, profile(v, "Changed")),
        /synthetic audit failure/,
      );
      assert.equal(
        (await service.get(owner, staff)).profile.job_title,
        "Doctor",
      );
      v = await service.get(owner, staff);
      const proposalCount = v.proposals.length;
      await assert.rejects(
        () =>
          failing.propose(
            owner,
            staff,
            baseBody(v, requester.id, { type: "institute" }),
          ),
        /synthetic audit failure/,
      );
      assert.equal(
        (await service.get(owner, staff)).proposals.length,
        proposalCount,
      );
      v = await service.get(owner, staff);
      await assert.rejects(
        () =>
          failing.revoke(owner, staff, proposalId, {
            expected_version: v.version,
            reason: "Reviewed synthetic revocation",
          }),
        /synthetic audit failure/,
      );
      assert.equal(
        (await service.get(owner, staff)).proposals.find(
          (p) => p.id === proposalId,
        ).status,
        "PROPOSED",
      );
    });
    await test("concurrent reviewed changes serialize and stale writes roll back", async () => {
      const v = await service.get(owner, staff),
        r = await Promise.allSettled([
          service.updateProfile(owner, staff, profile(v, "Consultant")),
          service.updateProfile(owner, staff, profile(v, "Specialist")),
        ]);
      assert.equal(r.filter((x) => x.status === "fulfilled").length, 1);
      assert.equal(
        r.find((x) => x.status === "rejected").reason.code,
        "STALE_ACCESS_MODEL_REVIEW",
      );
    });
    await test("revocation preserves history and every live grant", async () => {
      const live = await beforeLive(),
        v = await service.get(owner, staff),
        saved = await service.revoke(owner, staff, proposalId, {
          expected_version: v.version,
          reason: "Reviewed withdrawal of draft role",
        });
      assert.equal(
        saved.proposals.find((p) => p.id === proposalId).status,
        "REVOKED",
      );
      assert.equal(saved.proposals.length, 2);
      assert.deepEqual(await beforeLive(), live);
    });
    await test("creator deactivation and expiry prevent review-ready assertions", async () => {
      await client.query("UPDATE users SET is_active=false WHERE id=$1", [
        owner,
      ]);
      await assert.rejects(() => service.get(owner, staff), {
        statusCode: 403,
      });
      await client.query("UPDATE users SET is_active=true WHERE id=$1", [
        owner,
      ]);
      const futureService =
        require("../services/accessModelService").createService({
          pool,
          clock: () => new Date(Date.now() + 172800000),
        });
      const v = await futureService.get(owner, staff);
      assert(
        v.proposals
          .filter((p) => p.status === "PROPOSED")
          .every((p) => p.assessment === "EXPIRED"),
      );
    });
    await test("browser and backend role-code mutation are denied; unsafe ACL drift fails closed", async () => {
      await client.query("SET ROLE authenticated");
      try {
        await assert.rejects(
          () =>
            client.query("SELECT * FROM wici_access_model.personnel_profiles"),
          (e) => e.code === "42501",
        );
      } finally {
        await client.query("RESET ROLE");
      }
      await client.query("SET ROLE purchase_backend");
      try {
        await assert.rejects(
          () =>
            client.query(
              "UPDATE wici_access_model.role_codes SET code='unsafe'",
            ),
          (e) => e.code === "42501",
        );
      } finally {
        await client.query("RESET ROLE");
      }
      await client.query(
        "GRANT USAGE ON SCHEMA wici_access_model TO authenticated",
      );
      try {
        await assert.rejects(() => repo.ready(client), {
          code: "ACCESS_MODEL_SCHEMA_REQUIRED",
        });
      } finally {
        await client.query(
          "REVOKE USAGE ON SCHEMA wici_access_model FROM authenticated",
        );
      }
    });
    await test("schema cannot be replayed or accept an ACTIVE proposal state", async () => {
      try {
        await assert.rejects(
          () => client.query(schema),
          /ACCESS_MODEL_ALREADY_EXISTS/,
        );
      } finally {
        await client.query("ROLLBACK");
      }
      await assert.rejects(
        () =>
          client.query(
            "UPDATE wici_access_model.role_proposals SET status='ACTIVE' WHERE id=$1",
            [proposalId],
          ),
        (e) => e.code === "23514" || e.code === "P0001",
      );
      assert.equal(await repo.ready(client), true);
    });
    await test("database scope checks reject cross-institute metadata even outside the API", async () => {
      await assert.rejects(
        () =>
          client.query(
            "UPDATE wici_access_model.personnel_profiles SET institute_id=802 WHERE user_id=$1",
            [staff],
          ),
        /ACCESS_MODEL_USER_INSTITUTE_MISMATCH/,
      );
      assert.equal((await service.get(owner, staff)).user.institute_id, 801);
    });
    await test("RLS, trigger conditions, constraints and delete privilege drift fail closed", async () => {
      for (const [alter, restore] of [
        [
          "ALTER TABLE wici_access_model.personnel_profiles NO FORCE ROW LEVEL SECURITY",
          "ALTER TABLE wici_access_model.personnel_profiles FORCE ROW LEVEL SECURITY",
        ],
        [
          "GRANT TRUNCATE ON wici_access_model.role_proposals TO purchase_backend",
          "REVOKE TRUNCATE ON wici_access_model.role_proposals FROM purchase_backend",
        ],
        [
          "ALTER TABLE wici_access_model.role_proposals ADD CONSTRAINT unreviewed CHECK(true)",
          "ALTER TABLE wici_access_model.role_proposals DROP CONSTRAINT unreviewed",
        ],
        [
          "DROP TRIGGER personnel_scope ON wici_access_model.personnel_profiles; CREATE TRIGGER personnel_scope BEFORE INSERT OR UPDATE ON wici_access_model.personnel_profiles FOR EACH ROW WHEN(false) EXECUTE FUNCTION wici_access_model.check_scope()",
          "DROP TRIGGER personnel_scope ON wici_access_model.personnel_profiles; CREATE TRIGGER personnel_scope BEFORE INSERT OR UPDATE ON wici_access_model.personnel_profiles FOR EACH ROW EXECUTE FUNCTION wici_access_model.check_scope()",
        ],
      ]) {
        await client.query(alter);
        try {
          await assert.rejects(() => repo.ready(client), {
            code: "ACCESS_MODEL_SCHEMA_REQUIRED",
          });
        } finally {
          await client.query(restore);
        }
        assert.equal(await repo.ready(client), true);
      }
    });
    await test("ambiguous legacy role names cannot acquire a stable identity", async () => {
      const r = await one(
        "INSERT INTO roles(name) VALUES('Model collision '||gen_random_uuid()) RETURNING id,name",
      );
      await client.query("INSERT INTO roles(name) VALUES($1)", [
        r.name.toUpperCase(),
      ]);
      try {
        await assert.rejects(
          () => client.query(register(r.id, "model-collision")),
          /AMBIGUOUS_LEGACY_ROLE_NAME/,
        );
      } finally {
        await client.query("ROLLBACK");
      }
      assert.equal(
        (
          await client.query(
            "SELECT 1 FROM wici_access_model.role_codes WHERE role_id=$1",
            [r.id],
          )
        ).rowCount,
        0,
      );
    });
    await test("invalidated scopes cannot remain review-ready and can still be withdrawn", async () => {
      const live = await beforeLive();
      await client.query("UPDATE warehouses SET is_active=false WHERE id=$1", [
        warehouse.id,
      ]);
      try {
        let v = await service.get(owner, staff);
        const p = v.proposals.find(
          (p) => p.warehouse_id === warehouse.id && p.status === "PROPOSED",
        );
        assert.equal(p.assessment, "SCOPE_CHANGED_REVIEW_REQUIRED");
        await assert.rejects(
          () =>
            client.query(
              "UPDATE wici_access_model.role_proposals SET permission_codes=ARRAY['permissions.manage']::text[] WHERE id=$1",
              [p.id],
            ),
          /ROLE_PROPOSAL_IMMUTABLE_USE_REVOCATION/,
        );
        v = await service.revoke(owner, staff, p.id, {
          expected_version: v.version,
          reason: "Withdraw proposal after warehouse deactivation",
        });
        assert.equal(v.proposals.find((x) => x.id === p.id).status, "REVOKED");
        assert.deepEqual(await beforeLive(), live);
      } finally {
        await client.query("UPDATE warehouses SET is_active=true WHERE id=$1", [
          warehouse.id,
        ]);
      }
    });
    console.log(
      "Access model foundation PostgreSQL scenarios passed: " + passed,
    );
  } finally {
    await pool.end();
  }
}
module.exports = { run };
