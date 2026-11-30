"use strict";
const crypto = require("node:crypto");
const contract = require("../config/permissionDelegationSchema.json");
const { getPermissionsForUserId } = require("../utils/permissionService");
const fail = () =>
  Object.assign(
    new Error(
      "Access configuration schema is missing or incompatible; review the manual SQL patch",
    ),
    { statusCode: 503, code: "PERMISSION_DELEGATION_SCHEMA_REQUIRED" },
  );
const hash = (x) =>
  crypto
    .createHash("sha256")
    .update(typeof x === "string" ? x : JSON.stringify(x))
    .digest("hex");
async function ready(db) {
  const exists = (
    await db.query(
      "SELECT to_regnamespace('wici_access') IS NOT NULL AS present",
    )
  ).rows[0]?.present;
  if (!exists) return false;
  const tables = (
    await db.query(
      "SELECT c.relname AS name,c.relkind AS kind,c.relrowsecurity AS rls,c.relforcerowsecurity AS forced FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='wici_access' AND c.relkind IN ('r','p','v','m','f') ORDER BY 1",
    )
  ).rows;
  if (
    tables.length !== 4 ||
    tables.some(
      (t) => !contract.tables[t.name] || t.kind !== "r" || !t.rls || !t.forced,
    )
  )
    throw fail();
  const columns = (
    await db.query(
      "SELECT c.relname AS table_name,a.attname AS name,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull AS required FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='wici_access' AND c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped ORDER BY c.relname,a.attnum",
    )
  ).rows;
  for (const [table, wanted] of Object.entries(contract.tables))
    if (
      JSON.stringify(
        columns
          .filter((c) => c.table_name === table)
          .map((c) => [c.name, c.type]),
      ) !== JSON.stringify(wanted) ||
      columns.some((c) => c.table_name === table && !c.required)
    )
      throw fail();
  const functions = (
    await db.query(
      "SELECT p.proname AS name,p.prosrc AS source,p.prosecdef AS privileged,p.proconfig AS settings FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='wici_access' ORDER BY 1",
    )
  ).rows;
  if (
    functions.length !== 2 ||
    functions.some(
      (f) =>
        f.privileged ||
        JSON.stringify(f.settings) !== '["search_path=pg_catalog"]' ||
        hash(f.source.replace(/\r\n/g, "\n")) !== contract.functions[f.name],
    )
  )
    throw fail();
  const triggers = (
    await db.query(
      "SELECT c.relname AS table_name,t.tgname AS name,t.tgtype AS type,t.tgenabled AS enabled,p.proname AS function_name,p.pronamespace=to_regnamespace('wici_access') AS private_function FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_proc p ON p.oid=t.tgfoid WHERE n.nspname='wici_access' AND NOT t.tgisinternal ORDER BY c.relname",
    )
  ).rows;
  if (
    triggers.length !== 2 ||
    triggers.some(
      (t) =>
        !["owners", "delegations"].includes(t.table_name) ||
        t.name !== t.table_name + "_institute" ||
        t.type !== 23 ||
        t.enabled !== "O" ||
        t.function_name !== "check_institute" ||
        !t.private_function,
    )
  )
    throw fail();
  const constraints = (
    await db.query(`SELECT c.relname AS table_name,co.contype AS type,co.convalidated AS valid,co.condeferrable AS deferrable,co.condeferred AS deferred,co.confdeltype AS deletion, EXISTS(SELECT 1 FROM pg_depend dep WHERE dep.classid='pg_constraint'::regclass AND dep.objid=co.oid AND dep.refclassid='pg_proc'::regclass AND dep.refobjid=to_regprocedure('wici_access.is_delegable(text)')) AS uses_private_guard,
   ARRAY(SELECT a.attname::text FROM unnest(co.conkey) WITH ORDINALITY k(attnum,n) JOIN pg_attribute a ON a.attrelid=co.conrelid AND a.attnum=k.attnum ORDER BY k.n) AS columns,
   CASE WHEN co.contype='f' THEN fn.nspname||'.'||f.relname ELSE NULL END AS reference,
   ARRAY(SELECT a.attname::text FROM unnest(co.confkey) WITH ORDINALITY k(attnum,n) JOIN pg_attribute a ON a.attrelid=co.confrelid AND a.attnum=k.attnum ORDER BY k.n) AS reference_columns,
   CASE WHEN co.contype='c' THEN pg_get_expr(co.conbin,co.conrelid) ELSE NULL END AS expression
   FROM pg_constraint co JOIN pg_class c ON c.oid=co.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_class f ON f.oid=co.confrelid LEFT JOIN pg_namespace fn ON fn.oid=f.relnamespace WHERE n.nspname='wici_access'`)
  ).rows;
  const normalized = constraints.map((c) => ({
    table: c.table_name,
    type: c.type,
    columns: c.columns,
    reference: c.reference,
    referenceColumns: c.reference_columns,
    check:
      c.expression?.replace(/wici_access[.]/g, "").replace(/[\s()]/g, "") ||
      null,
  }));
  if (
    constraints.some(
      (c) =>
        !c.valid ||
        (c.type === "c" &&
          ["owner_grants", "delegation_grants"].includes(c.table_name) &&
          !c.uses_private_guard) ||
        c.deferrable ||
        c.deferred ||
        (c.type === "f" && c.deletion !== "r"),
    ) ||
    normalized.length !== contract.constraints.length ||
    contract.constraints.some(
      (e) => !normalized.some((a) => JSON.stringify(a) === JSON.stringify(e)),
    )
  )
    throw fail();
  const unsafe = (
    await db.query(`SELECT EXISTS(
 SELECT 1 FROM pg_namespace n CROSS JOIN LATERAL aclexplode(COALESCE(n.nspacl,acldefault('n',n.nspowner))) a LEFT JOIN pg_roles r ON r.oid=a.grantee WHERE n.nspname='wici_access' AND (a.grantee=0 OR r.rolname IN ('anon','authenticated'))
 UNION ALL SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) a LEFT JOIN pg_roles r ON r.oid=a.grantee WHERE n.nspname='wici_access' AND (a.grantee=0 OR r.rolname IN ('anon','authenticated'))
 UNION ALL SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a LEFT JOIN pg_roles r ON r.oid=a.grantee WHERE n.nspname='wici_access' AND (a.grantee=0 OR r.rolname IN ('anon','authenticated'))
 ) AS unsafe`)
  ).rows[0]?.unsafe;
  if (unsafe) throw fail();
  const inheritedBrowserAccess = (
    await db.query(`SELECT EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname IN ('anon','authenticated') AND
   (has_schema_privilege(r.oid,'wici_access','USAGE,CREATE') OR EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='wici_access' AND c.relkind='r' AND has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) OR EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='wici_access' AND has_function_privilege(r.oid,p.oid,'EXECUTE')))) AS unsafe`)
  ).rows[0]?.unsafe;
  if (inheritedBrowserAccess) throw fail();

  const policies = (
    await db.query(
      "SELECT tablename,policyname,roles::text[] AS roles,cmd,qual,with_check FROM pg_policies WHERE schemaname='wici_access'",
    )
  ).rows;
  const hasRole = (
    await db.query(
      "SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='purchase_backend') AS present",
    )
  ).rows[0]?.present;
  if (hasRole) {
    if (
      policies.length !== 4 ||
      policies.some(
        (p) =>
          JSON.stringify(p.roles) !== '["purchase_backend"]' ||
          p.qual !== "true" ||
          (p.tablename === "owners" || p.tablename === "owner_grants"
            ? p.policyname !== "backend_read" ||
              p.cmd !== "SELECT" ||
              p.with_check !== null
            : p.policyname !== "backend_write" ||
              p.cmd !== "ALL" ||
              p.with_check !== "true"),
      )
    )
      throw fail();
    const writable = (
      await db.query(
        "SELECT has_table_privilege('purchase_backend','wici_access.owners','INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER') OR has_table_privilege('purchase_backend','wici_access.owner_grants','INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER') AS unsafe",
      )
    ).rows[0]?.unsafe;
    if (writable) throw fail();
  } else if (policies.length) throw fail();
  return true;
}
async function state(db, institute) {
  if (!(await ready(db))) return null;
  const owners = (
    await db.query(
      "SELECT o.user_id,o.institute_id,u.name,u.is_active,u.institute_id AS current_institute FROM wici_access.owners o JOIN public.users u ON u.id=o.user_id WHERE o.institute_id=$1 ORDER BY o.user_id",
      [institute],
    )
  ).rows;
  const ownerGrants = (
    await db.query(
      "SELECT g.user_id,g.permission_code FROM wici_access.owner_grants g JOIN wici_access.owners o ON o.user_id=g.user_id WHERE o.institute_id=$1 ORDER BY g.user_id,g.permission_code",
      [institute],
    )
  ).rows;
  const delegations = (
    await db.query(
      "SELECT d.*,u.name,u.is_active,u.institute_id AS current_institute FROM wici_access.delegations d JOIN public.users u ON u.id=d.user_id WHERE d.institute_id=$1 ORDER BY d.user_id",
      [institute],
    )
  ).rows;
  const grants = (
    await db.query(
      "SELECT g.user_id,g.permission_code FROM wici_access.delegation_grants g JOIN wici_access.delegations d ON d.user_id=g.user_id WHERE d.institute_id=$1 ORDER BY g.user_id,g.permission_code",
      [institute],
    )
  ).rows;
  const isManager = async (u) =>
    !!(
      u.is_active &&
      Number(u.current_institute) === Number(institute) &&
      (await getPermissionsForUserId(u.user_id, db)).permissions.includes(
        "permissions.manage",
      )
    );
  const administrators = [];
  for (const o of owners) {
    o.grantablePermissions = ownerGrants
      .filter((g) => g.user_id === o.user_id)
      .map((g) => g.permission_code);
    o.eligible = await isManager(o);
    if (o.eligible && o.grantablePermissions.length)
      administrators.push({
        userId: o.user_id,
        instituteId: Number(institute),
        grantablePermissions: o.grantablePermissions,
      });
  }
  for (const d of delegations) {
    const parent = owners.find((o) => o.user_id === d.configured_by);
    d.grantablePermissions = grants
      .filter((g) => g.user_id === d.user_id)
      .map((g) => g.permission_code);
    d.eligible = !!(
      d.active &&
      parent?.eligible &&
      d.grantablePermissions.length &&
      d.grantablePermissions.every((c) =>
        parent.grantablePermissions.includes(c),
      ) &&
      (await isManager(d))
    );
    if (d.eligible && !administrators.some((a) => a.userId === d.user_id))
      administrators.push({
        userId: d.user_id,
        instituteId: Number(institute),
        grantablePermissions: d.grantablePermissions,
      });
  }
  administrators.sort((a, b) => a.userId - b.userId);
  return {
    owners,
    delegations,
    policy: { schemaVersion: 1, administrators },
    version: hash({ owners, delegations, ownerGrants, grants }),
  };
}
module.exports = { ready, state, hash };
