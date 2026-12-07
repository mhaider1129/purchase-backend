"use strict";
const assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");
async function run(client, url) {
  require("./disposableDatabase").disposableDatabaseUrl(url);
  const { Pool } = require("pg"),
    pool = new Pool({ connectionString: url });
  const { createService } = require("../services/ownerAdministrationService");
  const service = createService({ database: pool });
  const one = async (sql, params = []) =>
    (await client.query(sql, params)).rows[0];
  const make = async (institute = 801) =>
    (
      await one(
        "INSERT INTO users(name,email,password,role,institute_id,is_active) VALUES('Owner console fixture','owner-'||gen_random_uuid()||'@invalid.test','synthetic-unused','Owner console fixture',$1,true) RETURNING id",
        [institute],
      )
    ).id;
  const owner = await make(),
    staff = await make(),
    otherOwner = await make(),
    foreign = await make(802),
    manager = await make();
  await client.query(
    "INSERT INTO user_permissions SELECT x,id FROM unnest($1::int[]) x CROSS JOIN permissions WHERE code='permissions.manage'",
    [[owner, otherOwner, manager]],
  );
  await client.query(
    "INSERT INTO wici_access.owners(user_id,institute_id) SELECT x,801 FROM unnest($1::int[]) x",
    [[owner, otherOwner]],
  );
  await client.query(
    "INSERT INTO wici_access.owner_grants(user_id,permission_code) VALUES($1,'requests.view-all'),($2,'requests.view-all')",
    [owner, otherOwner],
  );
  const template = fs.readFileSync(
    path.join(
      __dirname,
      "../sql/operator-configuration/owner-access-administration.sql",
    ),
    "utf8",
  );
  const patch = (id) =>
    template
      .replace(
        "reviewed_user_id integer := NULL",
        "reviewed_user_id integer := " + id,
      )
      .replace(
        "reviewed_institute_id integer := NULL",
        "reviewed_institute_id integer := 801",
      )
      .replace(
        "operator_reason text := ''",
        "operator_reason text := 'Reviewed synthetic owner opt-in only'",
      );
  let passed = 0;
  const test = async (name, fn) => {
    await fn();
    passed++;
    console.log("PASS owner administration " + name);
  };
  const body = (v, codes) => ({
    contract_version: 2,
    expected_version: v.version,
    direct_permissions: codes,
    reason: "Reviewed synthetic access changes",
  });
  try {
    await test("unconfigured owners and ordinary managers cannot enter the owner console", async () => {
      assert.equal((await service.directory(owner)).configured, false);
      await assert.rejects(
        () => service.get(owner, staff),
        (e) => e.code === "OWNER_ADMINISTRATION_REQUIRED",
      );
      await assert.rejects(
        () => client.query(patch(manager)),
        /ACTIVE_EXPLICIT_INSTITUTE_OWNER_REQUIRED/,
      );
      await client.query("ROLLBACK");
    });
    await test("blank parameters fail without changing public permission definitions", async () => {
      await assert.rejects(
        () => client.query(template),
        /REVIEWED_OWNER_ADMINISTRATION_PARAMETERS_REQUIRED/,
      );
      await client.query("ROLLBACK");
    });
    await test("reviewed opt-in is additive, audited with actual DB operator, and repeatable", async () => {
      await client.query(patch(owner));
      const before = await one(
        "SELECT count(*) n FROM audit_logs WHERE action='OWNER_ADMINISTRATION_ENABLED' AND target_id=$1",
        [owner],
      );
      await client.query(patch(owner));
      assert.equal(
        (
          await one(
            "SELECT count(*) n FROM audit_logs WHERE action='OWNER_ADMINISTRATION_ENABLED' AND target_id=$1",
            [owner],
          )
        ).n,
        before.n,
      );
      const log = await one(
        "SELECT actor_id,details FROM audit_logs WHERE action='OWNER_ADMINISTRATION_ENABLED' AND target_id=$1 ORDER BY id DESC LIMIT 1",
        [owner],
      );
      assert.equal(log.actor_id, null);
      assert.equal(JSON.parse(log.details).metadata.userActionClaimed, false);
      assert.equal((await service.directory(owner)).configured, true);
    });
    await test("owner can grant and revoke business access beyond the finite delegated editor", async () => {
      let v = await service.get(owner, staff);
      assert.equal(v.can_edit, true);
      v = await service.update(
        owner,
        staff,
        body(v, ["warehouse.manage-supply"]),
      );
      assert(v.direct_permissions.includes("warehouse.manage-supply"));
      v = await service.update(owner, staff, body(v, []));
      assert.deepEqual(v.direct_permissions, []);
    });
    await test("protected grants require exact per-person critical confirmation", async () => {
      const v = await service.get(owner, staff),
        b = body(v, ["finance.verify"]);
      await assert.rejects(
        () => service.update(owner, staff, b),
        (e) => e.code === "CRITICAL_ACCESS_CONFIRMATION_REQUIRED",
      );
      const after = await service.update(owner, staff, {
        ...b,
        critical_confirmation: v.critical_confirmation,
      });
      assert(after.permissions.includes("finance.verify"));
    });
    await test("owner can edit reviewed self grants while owner authority stays protected", async () => {
      await client.query(fs.readFileSync(path.join(
        __dirname, "../sql/operator-configuration/legacy-item-master-permission.sql",
      ), "utf8"));
      let v = await service.get(owner, owner);
      assert.equal(v.can_edit, true);
      assert.equal(v.self_edit, true);
      const grants = [...v.direct_permissions, "item-master.legacy-maintain"];
      await assert.rejects(
        () => service.update(owner, owner, body(v, grants)),
        e => e.code === "CRITICAL_ACCESS_CONFIRMATION_REQUIRED",
      );
      v = await service.update(owner, owner, {
        ...body(v, grants), critical_confirmation: v.critical_confirmation,
      });
      assert(v.direct_permissions.includes("item-master.legacy-maintain"));
      await assert.rejects(
        () => service.update(owner, owner, {
          ...body(v, v.direct_permissions.filter(code => code !== "permissions.owner-administer")),
          critical_confirmation: v.critical_confirmation,
        }),
        e => e.code === "GRANT_OUTSIDE_DELEGATION",
      );
    });
    await test("other owners, foreign targets and owner capability are protected", async () => {
      const other = await service.get(owner, otherOwner);
      assert.equal(other.can_edit, false);
      await assert.rejects(
        () => service.update(owner, otherOwner, body(other, [])),
        e => e.code === "OWNER_ACCOUNT_PROTECTED",
      );
      await assert.rejects(
        () => service.get(owner, foreign),
        (e) => e.code === "USER_NOT_FOUND",
      );
      const v = await service.get(owner, staff);
      await assert.rejects(
        () =>
          service.update(owner, staff, {
            ...body(v, [
              ...v.direct_permissions,
              "permissions.owner-administer",
            ]),
            critical_confirmation: v.critical_confirmation,
          }),
        (e) => e.code === "GRANT_OUTSIDE_DELEGATION",
      );
    });
    await test("audit failure atomically rolls back direct grants", async () => {
      const broken = createService({
          database: pool,
          audit: async () => {
            throw Error("Synthetic audit failure");
          },
        }),
        v = await broken.get(owner, staff);
      await assert.rejects(
        () =>
          broken.update(
            owner,
            staff,
            body(v, [...v.direct_permissions, "warehouse.manage-supply"]),
          ),
        /Synthetic audit failure/,
      );
      assert.deepEqual(
        (await service.get(owner, staff)).direct_permissions,
        v.direct_permissions,
      );
    });
    await test("concurrent stale owner saves serialize and only one commits", async () => {
      const v = await service.get(owner, staff);
      const results = await Promise.allSettled([
        service.update(
          owner,
          staff,
          body(v, [...v.direct_permissions, "warehouse.manage-supply"]),
        ),
        service.update(
          owner,
          staff,
          body(v, [...v.direct_permissions, "stock-requests.create"]),
        ),
      ]);
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
      assert.equal(
        results.find((r) => r.status === "rejected").reason.code,
        "STALE_ACCESS_VERSION",
      );
    });
    await test("owner identity guard denies deactivation or reassignment", async () => {
      await assert.rejects(
        () => require("../utils/protectAccessOwner")(client, owner),
        (e) => e.code === "OWNER_IDENTITY_PROTECTED",
      );
      await require("../utils/protectAccessOwner")(client, staff);
    });
    await test("revocation of the direct opt-in immediately removes owner console authority", async () => {
      await client.query(
        "DELETE FROM user_permissions WHERE user_id=$1 AND permission_id=(SELECT id FROM permissions WHERE code='permissions.owner-administer')",
        [owner],
      );
      assert.equal((await service.directory(owner)).configured, false);
      await assert.rejects(
        () => service.get(owner, staff),
        (e) => e.code === "OWNER_ADMINISTRATION_REQUIRED",
      );
    });
    console.log("Owner administration PostgreSQL scenarios passed: " + passed);
  } finally {
    await pool.end();
  }
}
module.exports = { run };
