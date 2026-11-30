"use strict";
const assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");
async function run(client, url) {
  require("./disposableDatabase").disposableDatabaseUrl(url);
  const { Pool } = require("pg"),
    pool = new Pool({ connectionString: url });
  const repo = require("../repositories/permissionDelegationRepository");
  const service =
    require("../services/permissionDelegationService").createService({ pool });
  const direct =
    require("../services/permissionAdministrationService").createService({
      database: pool,
    });
  const one = async (q, p = []) => (await client.query(q, p)).rows[0];
  let passed = 0;
  const test = async (name, fn) => {
    await fn();
    passed++;
    console.log("PASS delegation configuration " + name);
  };
  const make = async (inst = 801, manager = true) => {
    const u = await one(
      "INSERT INTO users(name,email,password,role,institute_id,is_active) VALUES('Access settings fixture','config-'||gen_random_uuid()||'@invalid.test','synthetic-unused-password','Config fixture',$1,true) RETURNING id",
      [inst],
    );
    if (manager)
      await client.query(
        "INSERT INTO user_permissions(user_id,permission_id) SELECT $1,id FROM permissions WHERE code='permissions.manage'",
        [u.id],
      );
    return u.id;
  };
  const owner = await make(),
    otherOwner = await make(),
    delegate = await make(),
    staff = await make(801, false),
    foreign = await make(802),
    ordinaryManager = await make();
  const schema = fs.readFileSync(
      path.join(
        __dirname,
        "../sql/operator-configuration/permission-administration-schema.sql",
      ),
      "utf8",
    ),
    template = fs.readFileSync(
      path.join(
        __dirname,
        "../sql/operator-configuration/permission-administration-bootstrap.sql",
      ),
      "utf8",
    );
  const bootstrap = (
    u,
    inst = 801,
    codes = ["requests.view-all", "stock-requests.create"],
  ) =>
    template
      .replace("owner_user_id integer := NULL", "owner_user_id integer := " + u)
      .replace(
        "owner_institute_id integer := NULL",
        "owner_institute_id integer := " + inst,
      )
      .replace(
        "allowed_codes text[] := ARRAY[]::text[]",
        "allowed_codes text[] := ARRAY[" +
          codes.map((c) => "'" + c.replace(/'/g, "''") + "'").join(",") +
          "]::text[]",
      )
      .replace(
        "operator_reason text := ''",
        "operator_reason text := 'Reviewed synthetic owner bootstrap'",
      );
  const body = (v) => ({
    active: true,
    grantable_permissions: ["requests.view-all"],
    expected_version: v.version,
    reason: "Reviewed synthetic delegated authority",
  });
  try {
    await test("absent schema shows manual prerequisites without enabling configuration", async () => {
      assert.equal(await repo.ready(client), false);
      const v = await service.get(owner);
      assert.equal(v.installed, false);
      assert.equal(v.can_configure, false);
    });
    const catalog = require("../scripts/lib/databaseRelease/catalog"),
      before = await catalog.snapshot(client);
    await test("additive schema preserves the entire canonical public catalog and denies browser access", async () => {
      await client.query(schema);
      assert.equal(await repo.ready(client), true);
      assert.deepEqual(
        catalog.compare(before, await catalog.snapshot(client)),
        [],
      );
      const v = await service.get(owner);
      assert.equal(v.can_configure, false);
      assert.equal(v.installed, true);
    });
    await test("default bootstrap cannot guess owner IDs or commit partial data", async () => {
      try {
        await assert.rejects(
          () => client.query(template),
          /REVIEWED_BOOTSTRAP_PARAMETERS_REQUIRED/,
        );
      } finally {
        await client.query("ROLLBACK");
      }
      assert.equal(
        (await one("SELECT count(*) n FROM wici_access.owners")).n,
        "0",
      );
    });
    await test("operator bootstrap is explicit, bounded and cannot overwrite an existing owner", async () => {
      await client.query(bootstrap(owner));
      await client.query(bootstrap(otherOwner));
      await client.query(bootstrap(foreign, 802));
      const v = await service.get(owner);
      assert.equal(v.can_configure, true);
      assert.equal(v.permissions.length, 2);
      assert(!v.owners.some((o) => o.user_id === foreign));
      assert.equal(v.audit[0].actor_id, null);
      try {
        await assert.rejects(
          () => client.query(bootstrap(owner)),
          /OWNER_ALREADY_CONFIGURED/,
        );
      } finally {
        await client.query("ROLLBACK");
      }
    });
    await test("an ordinary permission manager cannot configure delegation and cannot see the owner directory", async () => {
      const v = await service.get(ordinaryManager);
      assert.equal(v.can_configure, false);
      assert.equal(v.owners.length, 0);
      await assert.rejects(
        async () =>
          service.update(
            ordinaryManager,
            delegate,
            body(await service.get(owner)),
          ),
        { code: "OWNER_REQUIRED" },
      );
    });
    await test("self, root, foreign and unqualified targets are rejected without granting permissions.manage", async () => {
      const v = await service.get(owner);
      await assert.rejects(async () => service.update(owner, owner, body(v)), {
        code: "PROTECTED_OWNER",
      });
      await assert.rejects(
        async () => service.update(owner, otherOwner, body(v)),
        { code: "PROTECTED_OWNER" },
      );
      await assert.rejects(
        async () => service.update(owner, foreign, body(v)),
        { code: "USER_NOT_FOUND" },
      );
      await assert.rejects(async () => service.update(owner, staff, body(v)), {
        code: "INELIGIBLE_ADMINISTRATOR",
      });
    });
    await test("root may delegate only its finite envelope; no protected capability or owner flag is accepted", async () => {
      const v = await service.get(owner);
      await assert.rejects(
        async () =>
          service.update(owner, delegate, {
            ...body(v),
            grantable_permissions: ["finance.override-mismatch"],
          }),
        { code: "GRANT_OUTSIDE_OWNER_ENVELOPE" },
      );
      await assert.rejects(
        async () =>
          service.update(owner, delegate, { ...body(v), is_owner: true }),
        { code: "INVALID_DELEGATION" },
      );
    });
    await test("configuration activates the existing direct-grant editor without changing business permissions", async () => {
      const before = (
        await client.query(
          "SELECT * FROM user_permissions WHERE user_id=$1 ORDER BY permission_id",
          [delegate],
        )
      ).rows;
      const v = await service.update(
        owner,
        delegate,
        body(await service.get(owner)),
      );
      assert(v.delegations.some((d) => d.user_id === delegate && d.eligible));
      assert.deepEqual(
        (
          await client.query(
            "SELECT * FROM user_permissions WHERE user_id=$1 ORDER BY permission_id",
            [delegate],
          )
        ).rows,
        before,
      );
      const preview = await direct.get(delegate, staff);
      assert.equal(preview.can_edit, true);
      assert.deepEqual(preview.editable_permissions, ["requests.view-all"]);
      const after = await direct.update(delegate, staff, {
        contract_version: 2,
        direct_permissions: ["requests.view-all"],
        expected_version: preview.version,
        reason: "Reviewed synthetic direct permission grant",
      });
      assert(after.direct_permissions.includes("requests.view-all"));
    });
    await test("stale configuration and concurrent updates serialize one winner", async () => {
      const v = await service.get(owner);
      const attempts = await Promise.allSettled([
        service.update(owner, delegate, {
          ...body(v),
          grantable_permissions: ["stock-requests.create"],
        }),
        service.update(owner, delegate, {
          ...body(v),
          active: false,
          grantable_permissions: [],
        }),
      ]);
      assert.equal(attempts.filter((a) => a.status === "fulfilled").length, 1);
      assert.equal(
        attempts.find((a) => a.status === "rejected").reason.code,
        "STALE_DELEGATION",
      );
    });
    await test("audit failure rolls back configuration, revision and grant list", async () => {
      const v = await service.get(owner);
      await client.query(
        "CREATE FUNCTION fail_delegation_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='PERMISSION_ADMIN_DELEGATION_CHANGED' THEN RAISE EXCEPTION 'INJECTED_CONFIGURATION_AUDIT_FAILURE'; END IF; RETURN NEW; END $$; CREATE TRIGGER fail_delegation_audit BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION fail_delegation_audit()",
      );
      try {
        await assert.rejects(
          async () => service.update(owner, ordinaryManager, body(v)),
          /INJECTED_CONFIGURATION_AUDIT_FAILURE/,
        );
      } finally {
        await client.query(
          "DROP TRIGGER fail_delegation_audit ON audit_logs; DROP FUNCTION fail_delegation_audit()",
        );
      }
      assert.equal((await service.get(owner)).version, v.version);
    });
    await test("revocation invalidates a pending direct-grant review but preserves existing business access", async () => {
      await service.update(owner, delegate, body(await service.get(owner)));
      const preview = await direct.get(delegate, staff);
      await service.update(owner, delegate, {
        ...body(await service.get(owner)),
        active: false,
        grantable_permissions: [],
      });
      await assert.rejects(() =>
        direct.update(delegate, staff, {
          contract_version: 2,
          direct_permissions: [],
          expected_version: preview.version,
          reason: "Stale authority must not revoke access",
        }),
      );
      assert(
        (
          await require("../utils/permissionService").getPermissionsForUserId(
            staff,
            client,
          )
        ).permissions.includes("requests.view-all"),
      );
    });
    await test("deactivated or moved owners lose authority; delegates cannot expand their owner envelope", async () => {
      await client.query("UPDATE users SET is_active=false WHERE id=$1", [
        owner,
      ]);
      try {
        await assert.rejects(async () => service.get(owner), {
          code: "DELEGATION_DENIED",
        });
        const v = await direct.get(delegate, staff);
        assert.equal(v.can_edit, false);
      } finally {
        await client.query("UPDATE users SET is_active=true WHERE id=$1", [
          owner,
        ]);
      }
    });
    await test("restricted backend can read owners but cannot change owner membership", async () => {
      await client.query("SET ROLE purchase_backend");
      try {
        assert(
          Number((await one("SELECT count(*) n FROM wici_access.owners")).n) >
            0,
        );
        await assert.rejects(
          () =>
            client.query(
              "UPDATE wici_access.owners SET institute_id=institute_id WHERE user_id=$1",
              [owner],
            ),
          (e) => e.code === "42501",
        );
      } finally {
        await client.query("RESET ROLE");
      }
    });
    await test("browser grants and substituted check functions fail closed", async () => {
      await client.query(
        "DO $$ BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; END $$",
      );
      await client.query("SET ROLE authenticated");
      try {
        await assert.rejects(
          () => client.query("SELECT * FROM wici_access.owners"),
          (e) => e.code === "42501",
        );
      } finally {
        await client.query("RESET ROLE");
      }
      await client.query("GRANT USAGE ON SCHEMA wici_access TO authenticated");
      try {
        await assert.rejects(() => repo.ready(client), {
          code: "PERMISSION_DELEGATION_SCHEMA_REQUIRED",
        });
      } finally {
        await client.query(
          "REVOKE USAGE ON SCHEMA wici_access FROM authenticated",
        );
      }
      const constraint = await one(
        "SELECT conname FROM pg_constraint WHERE conrelid='wici_access.owner_grants'::regclass AND contype='c'",
      );
      const quoted = '"' + constraint.conname.replace(/"/g, '""') + '"';
      await client.query(
        "CREATE FUNCTION public.is_delegable(text) RETURNS boolean LANGUAGE sql IMMUTABLE AS 'SELECT true'",
      );
      await client.query(
        "ALTER TABLE wici_access.owner_grants DROP CONSTRAINT " +
          quoted +
          ", ADD CONSTRAINT " +
          quoted +
          " CHECK(public.is_delegable(permission_code))",
      );
      try {
        await assert.rejects(() => repo.ready(client), {
          code: "PERMISSION_DELEGATION_SCHEMA_REQUIRED",
        });
      } finally {
        await client.query(
          "ALTER TABLE wici_access.owner_grants DROP CONSTRAINT " +
            quoted +
            ", ADD CONSTRAINT " +
            quoted +
            " CHECK(wici_access.is_delegable(permission_code))",
        );
        await client.query("DROP FUNCTION public.is_delegable(text)");
      }
      assert.equal(await repo.ready(client), true);
    });
    await test("foreign trigger substitution and owner truncate authority fail closed", async () => {
      await client.query(
        "CREATE FUNCTION public.check_institute() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END'",
      );
      await client.query(
        "DROP TRIGGER owners_institute ON wici_access.owners; CREATE TRIGGER owners_institute BEFORE INSERT OR UPDATE ON wici_access.owners FOR EACH ROW EXECUTE FUNCTION public.check_institute()",
      );
      try {
        await assert.rejects(() => repo.ready(client), {
          code: "PERMISSION_DELEGATION_SCHEMA_REQUIRED",
        });
      } finally {
        await client.query(
          "DROP TRIGGER owners_institute ON wici_access.owners; CREATE TRIGGER owners_institute BEFORE INSERT OR UPDATE ON wici_access.owners FOR EACH ROW EXECUTE FUNCTION wici_access.check_institute(); DROP FUNCTION public.check_institute()",
        );
      }
      await client.query(
        "GRANT TRUNCATE ON wici_access.owners TO purchase_backend",
      );
      try {
        await assert.rejects(() => repo.ready(client), {
          code: "PERMISSION_DELEGATION_SCHEMA_REQUIRED",
        });
      } finally {
        await client.query(
          "REVOKE TRUNCATE ON wici_access.owners FROM purchase_backend",
        );
      }
      assert.equal(await repo.ready(client), true);
    });
    await test("null bootstrap lists cannot create an unusable owner", async () => {
      const sql = bootstrap(ordinaryManager).replace(
        "allowed_codes text[] := ARRAY['requests.view-all','stock-requests.create']::text[]",
        "allowed_codes text[] := NULL",
      );
      try {
        await assert.rejects(
          () => client.query(sql),
          /REVIEWED_BOOTSTRAP_PARAMETERS_REQUIRED/,
        );
      } finally {
        await client.query("ROLLBACK");
      }
      assert.equal(
        (
          await client.query(
            "SELECT 1 FROM wici_access.owners WHERE user_id=$1",
            [ordinaryManager],
          )
        ).rowCount,
        0,
      );
    });
    await test("known helper identity accepts Windows line endings without accepting changed SQL", async () => {
      const body = schema.match(/AS \$delegable\$([\s\S]*?)\$delegable\$/)[1];
      const replace = (source) =>
        client.query(
          "CREATE OR REPLACE FUNCTION wici_access.is_delegable(code text) RETURNS boolean LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog AS $fixture$" +
            source +
            "$fixture$",
        );
      await replace(body.replace(/\n/g, "\r\n"));
      try {
        assert.equal(await repo.ready(client), true);
      } finally {
        await replace(body);
      }
      await replace("SELECT true");
      try {
        await assert.rejects(() => repo.ready(client), {
          code: "PERMISSION_DELEGATION_SCHEMA_REQUIRED",
        });
      } finally {
        await replace(body);
      }
    });
    await test("schema replay cannot overwrite configuration or existing data", async () => {
      try {
        await assert.rejects(
          () => client.query(schema),
          /WICI_ACCESS_ALREADY_EXISTS/,
        );
      } finally {
        await client.query("ROLLBACK");
      }
      assert.equal(await repo.ready(client), true);
    });
    console.log(
      "Permission delegation configuration PostgreSQL scenarios passed: " +
        passed,
    );
  } finally {
    await pool.end();
  }
}
module.exports = { run };
