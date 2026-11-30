"use strict";
const crypto = require("node:crypto");
const hash = (value) =>
  crypto
    .createHash("sha256")
    .update(typeof value === "string" ? value : JSON.stringify(value))
    .digest("hex");
const incompatible = () =>
  Object.assign(
    new Error(
      "Review the manual access-model schema patch; installed schema is incompatible",
    ),
    { statusCode: 503, code: "ACCESS_MODEL_SCHEMA_REQUIRED" },
  );
async function signature(db) {
  const tables = (
    await db.query(
      "SELECT c.relname AS name,c.relkind AS kind,c.relrowsecurity AS rls,c.relforcerowsecurity AS forced FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='wici_access_model' AND c.relkind IN ('r','p','v','m','f') ORDER BY 1",
    )
  ).rows;
  const columns = (
    await db.query(
      "SELECT c.relname AS relation,a.attname AS name,format_type(a.atttypid,a.atttypmod) AS type,a.attnotnull AS required,pg_get_expr(d.adbin,d.adrelid) AS default_value FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_attrdef d ON d.adrelid=c.oid AND d.adnum=a.attnum WHERE n.nspname='wici_access_model' AND c.relkind='r' AND a.attnum>0 AND NOT a.attisdropped ORDER BY c.relname,a.attnum",
    )
  ).rows;
  const constraints = (
    await db.query(`SELECT c.relname AS relation,co.contype AS type,co.convalidated AS valid,co.condeferrable AS deferrable,co.confdeltype AS deletion,co.confupdtype AS update_action,co.confmatchtype AS match_type,co.condeferred AS deferred,
 ARRAY(SELECT a.attname::text FROM unnest(co.conkey) WITH ORDINALITY k(attnum,n) JOIN pg_attribute a ON a.attrelid=co.conrelid AND a.attnum=k.attnum ORDER BY k.n) AS columns,
 CASE WHEN co.contype='f' THEN fn.nspname||'.'||f.relname ELSE NULL END AS reference,
 ARRAY(SELECT a.attname::text FROM unnest(co.confkey) WITH ORDINALITY k(attnum,n) JOIN pg_attribute a ON a.attrelid=co.confrelid AND a.attnum=k.attnum ORDER BY k.n) AS reference_columns,
 CASE WHEN co.contype='c' THEN pg_get_expr(co.conbin,co.conrelid) ELSE NULL END AS expression
 FROM pg_constraint co JOIN pg_class c ON c.oid=co.conrelid JOIN pg_namespace n ON n.oid=c.relnamespace LEFT JOIN pg_class f ON f.oid=co.confrelid LEFT JOIN pg_namespace fn ON fn.oid=f.relnamespace WHERE n.nspname='wici_access_model' ORDER BY c.relname,co.conname`)
  ).rows;
  const functions = (
    await db.query(
      "SELECT p.proname AS name,pg_get_function_identity_arguments(p.oid) AS arguments,format_type(p.prorettype,NULL) AS returns,l.lanname AS language,p.prosrc AS source,p.prosecdef AS privileged,p.proconfig AS settings,p.provolatile AS volatility FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace JOIN pg_language l ON l.oid=p.prolang WHERE n.nspname='wici_access_model' ORDER BY 1,2",
    )
  ).rows.map(({ source, ...row }) => ({
    ...row,
    source_sha256: hash(source.replace(/\r\n/g, "\n")),
  }));
  const triggers = (
    await db.query(
      "SELECT c.relname AS relation,t.tgname AS name,t.tgtype AS type,t.tgenabled AS enabled,pg_get_expr(t.tgqual,t.tgrelid) AS condition,t.tgattr::text AS columns,encode(t.tgargs,'hex') AS arguments,fn.nspname||'.'||p.proname AS function FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_namespace fn ON fn.oid=p.pronamespace WHERE n.nspname='wici_access_model' AND NOT t.tgisinternal ORDER BY 1,2",
    )
  ).rows;
  return { tables, columns, constraints, functions, triggers };
}
async function ready(db) {
  if (
    !(
      await db.query(
        "SELECT to_regnamespace('wici_access_model') IS NOT NULL AS present",
      )
    ).rows[0]?.present
  )
    return false;
  const expected = require("../config/accessModelSchema.json");
  if (
    JSON.stringify(await signature(db)) !== JSON.stringify(expected.signature)
  )
    throw incompatible();
  const unsafe = (
    await db.query(`SELECT EXISTS(SELECT 1 FROM pg_namespace n CROSS JOIN LATERAL aclexplode(COALESCE(n.nspacl,acldefault('n',n.nspowner))) a LEFT JOIN pg_roles r ON r.oid=a.grantee WHERE n.nspname='wici_access_model' AND (a.grantee=0 OR r.rolname IN ('anon','authenticated'))
 UNION ALL SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) a LEFT JOIN pg_roles r ON r.oid=a.grantee WHERE n.nspname='wici_access_model' AND (a.grantee=0 OR r.rolname IN ('anon','authenticated'))
 UNION ALL SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace CROSS JOIN LATERAL aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a LEFT JOIN pg_roles r ON r.oid=a.grantee WHERE n.nspname='wici_access_model' AND (a.grantee=0 OR r.rolname IN ('anon','authenticated'))
 UNION ALL SELECT 1 FROM pg_roles r WHERE r.rolname IN ('anon','authenticated') AND (has_schema_privilege(r.oid,'wici_access_model','USAGE,CREATE') OR EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='wici_access_model' AND c.relkind='r' AND has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) OR has_function_privilege(r.oid,'wici_access_model.check_scope()','EXECUTE'))
 ) AS unsafe`)
  ).rows[0]?.unsafe;
  if (unsafe) throw incompatible();
  const hasRole = (
    await db.query(
      "SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='purchase_backend') AS present",
    )
  ).rows[0]?.present;
  const policies = (
    await db.query(
      "SELECT tablename,policyname,roles::text[] AS roles,cmd,qual,with_check FROM pg_policies WHERE schemaname='wici_access_model' ORDER BY tablename",
    )
  ).rows;
  if (hasRole) {
    if (
      policies.length !== 3 ||
      policies.some(
        (p) =>
          JSON.stringify(p.roles) !== '["purchase_backend"]' ||
          p.qual !== "true" ||
          (p.tablename === "role_codes"
            ? p.policyname !== "backend_read" ||
              p.cmd !== "SELECT" ||
              p.with_check !== null
            : p.policyname !== "backend_write" ||
              p.cmd !== "ALL" ||
              p.with_check !== "true"),
      )
    )
      throw incompatible();
    if (
      (
        await db.query(
          "SELECT has_schema_privilege('purchase_backend','wici_access_model','CREATE') OR has_table_privilege('purchase_backend','wici_access_model.role_codes','INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER') OR has_table_privilege('purchase_backend','wici_access_model.personnel_profiles','DELETE,TRUNCATE,TRIGGER') OR has_table_privilege('purchase_backend','wici_access_model.role_proposals','DELETE,TRUNCATE,TRIGGER') AS unsafe",
        )
      ).rows[0]?.unsafe
    )
      throw incompatible();
  } else if (policies.length) throw incompatible();
  return true;
}
module.exports = { signature, ready, hash };
