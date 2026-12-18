// Static checks of the database permissions: no database. They compare the
// permission list in deploy/postgres/grants.sql with prisma/schema.prisma, the
// Prisma calls in src/, the documentation and roles.sql. The database tests
// (test/permissions.test.ts) then check that a real database matches.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  GRANTS_SQL_PATH,
  MIGRATIONS_TABLE,
  parsePermissionManifest,
  PERMISSIONS_DOC_PATH,
  readPermissionManifest,
  REPOSITORY_ROOT,
  ROLES_SQL_PATH,
  type TablePermission,
} from "../permissionManifest.ts";

const SCHEMA_PATH = path.join(REPOSITORY_ROOT, "prisma/schema.prisma");
const MIGRATIONS_PATH = path.join(REPOSITORY_ROOT, "prisma/migrations");
const API_SOURCE_PATH = path.join(REPOSITORY_ROOT, "apps/api/src");

const manifest = readPermissionManifest();
const byTable = new Map(manifest.map((row) => [row.table, row]));

const read = (file: string) => readFileSync(file, "utf8");

// --- The schema -------------------------------------------------------------------

type Model = { name: string; scalarFields: Set<string> };

function readModels(): Model[] {
  const schema = read(SCHEMA_PATH);
  const enums = new Set([...schema.matchAll(/^enum (\w+) \{/gm)].map((match) => match[1]));
  const scalarTypes = new Set(["String", "Int", "BigInt", "Boolean", "DateTime", "Float", "Decimal", "Json", "Bytes", ...enums]);

  return [...schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)].map((match) => {
    const scalarFields = new Set<string>();

    for (const line of match[2].split("\n")) {
      const field = line.trim().match(/^(\w+)\s+(\w+)(\[\])?\??(\s|$)/);

      if (field && scalarTypes.has(field[2])) {
        scalarFields.add(field[1]);
      }
    }

    return { name: match[1], scalarFields };
  });
}

const models = readModels();

test("the schema maps every model and field to the same name in the database", () => {
  // The permission list uses database names; @map/@@map would make them differ.
  assert.doesNotMatch(read(SCHEMA_PATH), /@@?map\(/);
  assert.ok(models.length >= 9, "the schema was read");
});

test("every table has exactly one permission decision: all models plus _prisma_migrations", () => {
  assert.deepEqual(
    manifest.map((row) => row.table).sort(),
    [...models.map((model) => model.name), MIGRATIONS_TABLE].sort(),
  );
});

test("every UPDATE column exists as a plain column of its table", () => {
  for (const row of manifest) {
    const model = models.find((candidate) => candidate.name === row.table);

    for (const column of row.updateColumns) {
      assert.ok(model?.scalarFields.has(column), `${row.table}.${column}`);
    }
  }
});

// --- Fixed rules --------------------------------------------------------------------

test("table rights are only SELECT, INSERT and DELETE; UPDATE is per column only", () => {
  for (const row of manifest) {
    for (const right of row.tableRights) {
      assert.ok(["SELECT", "INSERT", "DELETE"].includes(right), `${row.table}: ${right}`);
    }
  }
});

test("receivings can't be updated or deleted by the API", () => {
  for (const table of ["Receiving", "ReceivingItem"]) {
    assert.deepEqual(byTable.get(table), { table, tableRights: ["SELECT", "INSERT"], updateColumns: [] });
  }
});

test("the API has no access to _prisma_migrations", () => {
  assert.deepEqual(byTable.get(MIGRATIONS_TABLE), { table: MIGRATIONS_TABLE, tableRights: [], updateColumns: [] });
});

test("email and role can't be changed, and users can't be deleted", () => {
  const user = byTable.get("User")!;

  assert.ok(!user.tableRights.includes("DELETE"));
  for (const column of ["email", "role", "id", "createdAt"]) {
    assert.ok(!user.updateColumns.includes(column), column);
  }
});

test("grants.sql repeats the fixed rules, so a wrong list can't be applied", () => {
  const sql = read(GRANTS_SQL_PATH);

  assert.match(sql, /receivings are never updated or deleted by the API/);
  assert.match(sql, /the API never has access to migration history/);
  assert.match(sql, /table rights may only be SELECT, INSERT and DELETE/);
  assert.match(sql, /no permission decision for/);
  assert.match(sql, /is owned by %I, not receiveflow_owner/);
  assert.match(sql, /^BEGIN;$/m);
  assert.match(sql, /^COMMIT;$/m);
});

// --- Least privilege, compared with the code ------------------------------------------

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);

    if (entry.isDirectory()) {
      return entry.name === "generated" ? [] : sourceFiles(full);
    }

    return entry.name.endsWith(".ts") ? [full] : [];
  });
}

// Prisma model accessors are the model name with a lower-case first letter.
const modelByAccessor = new Map(models.map((model) => [model.name[0].toLowerCase() + model.name.slice(1), model.name]));

// The rights the code's own Prisma calls need, per table.
function rightsUsedByCode() {
  const used = new Map<string, Set<string>>();

  for (const file of sourceFiles(API_SOURCE_PATH)) {
    for (const match of read(file).matchAll(/\b(?:prisma|tx|db)\s*\.\s*(\w+)\s*\.\s*(\w+)\s*\(/g)) {
      const table = modelByAccessor.get(match[1]);

      if (!table) {
        continue;
      }

      const right = /^(create|createMany|upsert)$/.test(match[2])
        ? "INSERT"
        : /^(update|updateMany)$/.test(match[2])
          ? "UPDATE"
          : /^(delete|deleteMany)$/.test(match[2])
            ? "DELETE"
            : "SELECT";

      used.set(table, (used.get(table) ?? new Set()).add(right));
    }
  }

  return used;
}

// Rights the scan above can't see, each with the code that needs it.
const INDIRECT_RIGHTS: Record<string, { right: string; because: string }[]> = {
  PurchaseOrderItem: [
    { right: "SELECT", because: "read through PurchaseOrder includes" },
    { right: "INSERT", because: "created nested in purchaseOrder.create (items: { create })" },
  ],
  ReceivingItem: [{ right: "INSERT", because: "created nested in receiving.create (items: { create })" }],
};

function grantedRights(row: TablePermission) {
  return new Set([...row.tableRights, ...(row.updateColumns.length > 0 ? ["UPDATE"] : [])]);
}

test("every right the code's Prisma calls need is granted", () => {
  for (const [table, rights] of rightsUsedByCode()) {
    const granted = grantedRights(byTable.get(table)!);

    for (const right of rights) {
      assert.ok(granted.has(right), `${table} needs ${right}`);
    }
  }
});

test("no right is granted that the code doesn't use", () => {
  const used = rightsUsedByCode();

  for (const row of manifest) {
    const needed = new Set([
      ...(used.get(row.table) ?? []),
      ...(INDIRECT_RIGHTS[row.table] ?? []).map((entry) => entry.right),
    ]);

    for (const right of grantedRights(row)) {
      assert.ok(needed.has(right), `${row.table} is granted ${right}, which no code uses`);
    }
  }
});

test("the row lock on PurchaseOrder is covered by its UPDATE column", () => {
  const app = read(path.join(API_SOURCE_PATH, "app.ts"));

  assert.match(app, /FROM "PurchaseOrder" WHERE id = \$\{purchaseOrderId\} FOR UPDATE/);
  assert.ok(byTable.get("PurchaseOrder")!.updateColumns.length > 0);
});

// --- Documentation ----------------------------------------------------------------------

test("docs/database-permissions.md lists exactly the rights in grants.sql", () => {
  const doc = read(PERMISSIONS_DOC_PATH);
  const section = doc.slice(doc.indexOf("<!-- permissions:begin -->"), doc.indexOf("<!-- permissions:end -->"));
  const rows = section
    .split("\n")
    .filter((line) => /^\| `/.test(line))
    .map((line) => {
      const [table, rights, columns] = line.split("|").slice(1, 4).map((cell) => cell.trim());
      const values = (cell: string) => (cell === "—" ? [] : cell.split(",").map((value) => value.trim()));

      return { table: table.replaceAll("`", ""), tableRights: values(rights), updateColumns: values(columns) };
    });

  assert.deepEqual(rows, manifest);
});

// --- roles.sql ---------------------------------------------------------------------------

test("roles.sql takes passwords only as psql variables, and keeps them out of the server log", () => {
  const sql = read(ROLES_SQL_PATH);

  assert.doesNotMatch(sql, /PASSWORD\s+'/i, "no password literal");
  assert.match(sql, /:'owner_password'/);
  assert.match(sql, /:'app_password'/);
  // From the environment, so they never need to be on a command line.
  assert.match(sql, /^\\getenv owner_password RECEIVEFLOW_OWNER_PASSWORD$/m);
  assert.match(sql, /^\\getenv app_password RECEIVEFLOW_APP_PASSWORD$/m);
  assert.match(sql, /SET log_statement = 'none';/);
  assert.match(sql, /SET log_min_error_statement = 'panic';/);
  assert.ok(
    sql.indexOf("SET log_min_error_statement") < sql.indexOf(":'owner_password' = :'app_password'"),
    "logging is off before any password is used",
  );
});

test("roles.sql makes neither role a superuser, and sets deny-by-default privileges for new tables", () => {
  const sql = read(ROLES_SQL_PATH);

  for (const role of ["receiveflow_owner", "receiveflow_app"]) {
    assert.match(sql, new RegExp(`ALTER ROLE ${role} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS`));
  }

  assert.match(sql, /ALTER DEFAULT PRIVILEGES FOR ROLE receiveflow_owner REVOKE ALL ON TABLES FROM PUBLIC;/);
  assert.match(sql, /ALTER DEFAULT PRIVILEGES FOR ROLE receiveflow_owner IN SCHEMA public GRANT USAGE ON SEQUENCES TO receiveflow_app;/);
  assert.match(sql, /ALTER DEFAULT PRIVILEGES FOR ROLE receiveflow_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;/);
  assert.doesNotMatch(sql, /DEFAULT PRIVILEGES[^;]*GRANT[^;]*ON TABLES/, "no default rights on new tables");
  assert.match(sql, /REVOKE ALL ON SCHEMA public FROM PUBLIC;/);
  assert.match(sql, /GRANT USAGE ON SCHEMA public TO receiveflow_app;/);
  assert.doesNotMatch(sql, /GRANT CREATE ON SCHEMA/);
  assert.doesNotMatch(sql, /GRANT[^;]*TEMP/);
});

test("migrations never mention roles or rights, so development databases keep working", () => {
  for (const directory of readdirSync(MIGRATIONS_PATH, { withFileTypes: true })) {
    if (!directory.isDirectory()) {
      continue;
    }

    const sql = read(path.join(MIGRATIONS_PATH, directory.name, "migration.sql"));
    assert.doesNotMatch(sql, /\b(GRANT|REVOKE|OWNER TO|CREATE ROLE|ALTER ROLE)\b|receiveflow_/i, directory.name);
  }
});

// --- The list's format --------------------------------------------------------------------

test("the list reader refuses lines it doesn't understand", () => {
  const wrap = (rows: string) => `-- permissions:begin\n${rows}\n-- permissions:end`;

  assert.deepEqual(parsePermissionManifest(wrap("  ('A', '{SELECT}', '{}'),\n  ('B', '{}', '{x,y}')")), [
    { table: "A", tableRights: ["SELECT"], updateColumns: [] },
    { table: "B", tableRights: [], updateColumns: ["x", "y"] },
  ]);

  for (const rows of [
    "  ('A', '{SELECT}', '{}')\n  ('B', '{}', '{}')", // missing comma
    "  ('A', '{SELECT}', '{}'),", // trailing comma on the last row
    "  ('A', '{SELECT}', '{}'),\n  ('A', '{}', '{}')", // listed twice
    "  ('A', 'SELECT', '{}')", // not an array
    "  ('A', '{SELECT}', '{}') -- comment",
    "  -- ('A', '{SELECT}', '{}')",
  ]) {
    assert.throws(() => parsePermissionManifest(wrap(rows)), /grants\.sql/, rows);
  }

  assert.throws(() => parsePermissionManifest("no markers"), /markers are missing/);
});
