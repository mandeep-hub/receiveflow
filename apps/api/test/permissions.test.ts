// receiveflow_app's rights in a real receiveflow_test database, set up with
// deploy/postgres/roles.sql, the migrations (as receiveflow_owner) and
// deploy/postgres/grants.sql. Runs only when TEST_APP_DATABASE_URL is set (see
// docs/database-permissions.md); CI sets TEST_REQUIRE_APP_ROLE=1 so it can't be
// skipped there.
//
// The catalog checks compare every right with grants.sql. The refusal checks
// try each forbidden operation as receiveflow_app inside a transaction that is
// always rolled back, and expect PostgreSQL's "insufficient privilege" (42501).
// Statements that would change data use WHERE false or a probe name, so even an
// unexpected success changes nothing.
//
// That the granted rights are *enough* is shown by the rest of the database
// suite, which runs the whole app as receiveflow_app.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { appUsesSeparateRole, connectAsApp, disconnectTestDatabase, getTestDatabase } from "./db.ts";
import {
  APP_ROLE,
  MIGRATIONS_TABLE,
  OWNER_ROLE,
  readPermissionManifest,
} from "./permissionManifest.ts";

const INSUFFICIENT_PRIVILEGE = "42501";
const skip = appUsesSeparateRole() ? false : "TEST_APP_DATABASE_URL is not set (see docs/database-permissions.md)";
const manifest = readPermissionManifest();

type Db = Awaited<ReturnType<typeof getTestDatabase>>;
type AppClient = Awaited<ReturnType<typeof connectAsApp>>;

let db: Db | undefined;
let app: AppClient | undefined;

before(async () => {
  if (skip) {
    return;
  }

  db = await getTestDatabase();
  app = await connectAsApp();
});

after(async () => {
  await app?.end().catch(() => {});
  await disconnectTestDatabase();
});

async function ownerQuery<T>(sql: string, ...values: unknown[]): Promise<T[]> {
  return db!.$queryRawUnsafe<T[]>(sql, ...values);
}

// --- Who is connected ----------------------------------------------------------

test("the app connects as receiveflow_app and the fixtures as receiveflow_owner", { skip }, async () => {
  assert.equal((await app!.query("SELECT current_user AS name")).rows[0].name, APP_ROLE);
  assert.equal((await ownerQuery<{ name: string }>("SELECT current_user AS name"))[0].name, OWNER_ROLE);
});

test("neither role is privileged, and receiveflow_app is a member of no role", { skip }, async () => {
  const roles = await ownerQuery<Record<string, unknown>>(
    `SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit
     FROM pg_roles WHERE rolname = ANY($1::text[]) ORDER BY rolname`,
    [APP_ROLE, OWNER_ROLE],
  );

  assert.equal(roles.length, 2);
  for (const role of roles) {
    assert.deepEqual(
      [role.rolsuper, role.rolcreatedb, role.rolcreaterole, role.rolreplication, role.rolbypassrls, role.rolinherit],
      [false, false, false, false, false, false],
      String(role.rolname),
    );
  }

  const memberships = await ownerQuery<{ count: bigint }>(
    "SELECT count(*) AS count FROM pg_auth_members WHERE member = (SELECT oid FROM pg_roles WHERE rolname = $1)",
    APP_ROLE,
  );
  assert.equal(Number(memberships[0].count), 0);
});

// --- Ownership ------------------------------------------------------------------

test("receiveflow_owner owns the database, the schema, every table, sequence and enum", { skip }, async () => {
  const owners = await ownerQuery<{ kind: string; name: string; owner: string }>(`
    SELECT 'database' AS kind, datname AS name, pg_get_userbyid(datdba) AS owner
      FROM pg_database WHERE datname = current_database()
    UNION ALL
    SELECT 'schema', nspname, pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'public'
    UNION ALL
    SELECT 'relation', c.relname, pg_get_userbyid(c.relowner)
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    UNION ALL
    SELECT 'type', t.typname, pg_get_userbyid(t.typowner)
      FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = 'public' AND t.typtype IN ('e', 'd')
  `);

  assert.ok(owners.length > manifest.length, "objects were found");
  assert.deepEqual(owners.filter((row) => row.owner !== OWNER_ROLE), []);
});

// --- Rights, compared with grants.sql ---------------------------------------------

test("every table in the database has a decision in grants.sql, and nothing else is listed", { skip }, async () => {
  const tables = await ownerQuery<{ name: string }>(`
    SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f') ORDER BY 1
  `);

  assert.deepEqual(tables.map((row) => row.name), manifest.map((row) => row.table).sort());
});

test("receiveflow_app has exactly the table and column rights in grants.sql, and PUBLIC has none", { skip }, async () => {
  const tableRights = await ownerQuery<{ grantee: string; table: string; rights: string[] }>(`
    SELECT CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee) END AS grantee,
           c.relname AS table, array_agg(acl.privilege_type ORDER BY acl.privilege_type) AS rights
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(c.relacl) AS acl
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
      AND acl.grantee <> c.relowner
    GROUP BY 1, 2
  `);

  const columnRights = await ownerQuery<{ grantee: string; table: string; column: string; right: string }>(`
    SELECT CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee) END AS grantee,
           c.relname AS table, a.attname AS column, acl.privilege_type AS right
    FROM pg_attribute a
    JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    CROSS JOIN LATERAL aclexplode(a.attacl) AS acl
    WHERE n.nspname = 'public' AND a.attnum > 0 AND NOT a.attisdropped
  `);

  assert.deepEqual(tableRights.filter((row) => row.grantee !== APP_ROLE), [], "only receiveflow_app has table rights");
  assert.deepEqual(columnRights.filter((row) => row.grantee !== APP_ROLE), [], "only receiveflow_app has column rights");
  assert.deepEqual(
    columnRights.filter((row) => row.right !== "UPDATE"),
    [],
    "the only column-level right is UPDATE",
  );

  for (const decision of manifest) {
    const granted = tableRights.find((row) => row.table === decision.table)?.rights ?? [];
    const columns = columnRights
      .filter((row) => row.table === decision.table)
      .map((row) => row.column)
      .sort();

    assert.deepEqual([...granted].sort(), [...decision.tableRights].sort(), `${decision.table} table rights`);
    assert.deepEqual(columns, [...decision.updateColumns].sort(), `${decision.table} UPDATE columns`);
  }
});

test("sequences: receiveflow_app may draw new ids but not read or reset them", { skip }, async () => {
  const sequences = await ownerQuery<{ name: string; usage: boolean; select: boolean; update: boolean }>(
    `SELECT c.relname AS name,
            has_sequence_privilege($1, c.oid, 'USAGE') AS usage,
            has_sequence_privilege($1, c.oid, 'SELECT') AS select,
            has_sequence_privilege($1, c.oid, 'UPDATE') AS update
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'S'`,
    APP_ROLE,
  );

  assert.ok(sequences.length >= 9, "every table's id sequence was found");
  for (const sequence of sequences) {
    assert.deepEqual([sequence.usage, sequence.select, sequence.update], [true, false, false], sequence.name);
  }
});

test("database and schema: CONNECT and USAGE only", { skip }, async () => {
  const [rights] = await ownerQuery<Record<string, boolean>>(
    `SELECT has_database_privilege($1, current_database(), 'CONNECT') AS connect,
            has_database_privilege($1, current_database(), 'CREATE') AS create_schema,
            has_database_privilege($1, current_database(), 'TEMPORARY') AS temporary,
            has_schema_privilege($1, 'public', 'USAGE') AS schema_usage,
            has_schema_privilege($1, 'public', 'CREATE') AS schema_create,
            has_database_privilege('public', current_database(), 'CONNECT') AS public_connect,
            has_schema_privilege('public', 'public', 'CREATE') AS public_schema_create`,
    APP_ROLE,
  );

  assert.deepEqual(rights, {
    connect: true,
    create_schema: false,
    temporary: false,
    schema_usage: true,
    schema_create: false,
    public_connect: false,
    public_schema_create: false,
  });
});

test("default privileges: new tables get nothing, new sequences USAGE for receiveflow_app", { skip }, async () => {
  const defaults = await ownerQuery<{ kind: string; schema: string | null; grantee: string; right: string }>(
    `SELECT d.defaclobjtype::text AS kind, n.nspname AS schema,
            CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(acl.grantee) END AS grantee,
            acl.privilege_type AS right
     FROM pg_default_acl d
     LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
     CROSS JOIN LATERAL aclexplode(d.defaclacl) AS acl
     WHERE d.defaclrole = (SELECT oid FROM pg_roles WHERE rolname = $1)
       AND acl.grantee <> d.defaclrole`,
    OWNER_ROLE,
  );

  // r = tables, S = sequences, f = functions.
  assert.deepEqual(defaults.filter((row) => row.kind === "r"), [], "new tables: no rights for anyone");
  assert.deepEqual(defaults.filter((row) => row.kind === "f"), [], "new functions: no EXECUTE for PUBLIC");
  assert.deepEqual(
    defaults.filter((row) => row.kind === "S"),
    [{ kind: "S", schema: "public", grantee: APP_ROLE, right: "USAGE" }],
  );
});

// --- Refusals, tried as receiveflow_app ----------------------------------------------

async function sqlStateAsApp(sql: string): Promise<string | undefined> {
  await app!.query("BEGIN");

  try {
    await app!.query(sql);
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  } finally {
    await app!.query("ROLLBACK");
  }
}

const FORBIDDEN: [string, string][] = [
  ["create a table", 'CREATE TABLE permission_probe (id integer)'],
  ["create a temporary table", "CREATE TEMPORARY TABLE permission_probe (id integer)"],
  ["create a function", "CREATE FUNCTION permission_probe() RETURNS integer LANGUAGE sql AS 'SELECT 1'"],
  ["create a schema", "CREATE SCHEMA permission_probe"],
  ["alter a table", 'ALTER TABLE "Receiving" ADD COLUMN permission_probe integer'],
  ["drop a table", 'DROP TABLE "Session"'],
  ["read migration history", `SELECT * FROM "${MIGRATIONS_TABLE}"`],
  ["write migration history", `DELETE FROM "${MIGRATIONS_TABLE}" WHERE false`],
  ["update a receiving", 'UPDATE "Receiving" SET "epCount" = "epCount" WHERE false'],
  ["delete a receiving", 'DELETE FROM "Receiving" WHERE false'],
  ["update a receiving line", 'UPDATE "ReceivingItem" SET "quantityReceived" = "quantityReceived" WHERE false'],
  ["delete a receiving line", 'DELETE FROM "ReceivingItem" WHERE false'],
  ["truncate receivings", 'TRUNCATE "ReceivingItem"'],
  ["change a user's role", 'UPDATE "User" SET "role" = "role" WHERE false'],
  ["change a user's email", 'UPDATE "User" SET "email" = "email" WHERE false'],
  ["delete a user", 'DELETE FROM "User" WHERE false'],
  ["change a supplier code", 'UPDATE "Supplier" SET "code" = "code" WHERE false'],
  ["delete a product", 'DELETE FROM "Product" WHERE false'],
  ["move a purchase order to another supplier", 'UPDATE "PurchaseOrder" SET "supplierId" = "supplierId" WHERE false'],
  ["delete a purchase order", 'DELETE FROM "PurchaseOrder" WHERE false'],
  ["change a purchase order line", 'UPDATE "PurchaseOrderItem" SET "quantityOrdered" = "quantityOrdered" WHERE false'],
  ["truncate sessions", 'TRUNCATE "Session"'],
  ["reset an id sequence", `SELECT setval(pg_get_serial_sequence('"Supplier"', 'id'), 1)`],
  ["read an id sequence", `SELECT last_value FROM "Supplier_id_seq"`],
  ["become receiveflow_owner", `SET ROLE ${OWNER_ROLE}`],
];

for (const [label, sql] of FORBIDDEN) {
  test(`receiveflow_app can't ${label}`, { skip }, async () => {
    assert.equal(await sqlStateAsApp(sql), INSUFFICIENT_PRIVILEGE, sql);
  });
}

// The other side of the same rules: what the app does need still works.
const ALLOWED: [string, string][] = [
  ["lock a purchase order while saving a receiving", 'SELECT id FROM "PurchaseOrder" WHERE false FOR UPDATE'],
  ["update a purchase order's status", 'UPDATE "PurchaseOrder" SET "status" = "status" WHERE false'],
  ["read receivings", 'SELECT count(*) FROM "Receiving"'],
  ["change a password", 'UPDATE "User" SET "passwordHash" = "passwordHash", "updatedAt" = "updatedAt" WHERE false'],
  ["delete expired sessions", 'DELETE FROM "Session" WHERE false'],
];

for (const [label, sql] of ALLOWED) {
  test(`receiveflow_app can ${label}`, { skip }, async () => {
    assert.equal(await sqlStateAsApp(sql), undefined, sql);
  });
}
