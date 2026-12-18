// Reads the permission list in deploy/postgres/grants.sql (between the
// "-- permissions:begin" and "-- permissions:end" lines), the single source of
// what receiveflow_app may do with each table. Used by the static checks
// (test/unit/permissions.test.ts) and the database checks
// (test/permissions.test.ts). Any line it doesn't understand is an error, so
// the list can't drift into a shape the tests no longer check.
import { readFileSync } from "node:fs";
import path from "node:path";

export const REPOSITORY_ROOT = path.resolve(import.meta.dirname, "../../..");
export const GRANTS_SQL_PATH = path.join(REPOSITORY_ROOT, "deploy/postgres/grants.sql");
export const ROLES_SQL_PATH = path.join(REPOSITORY_ROOT, "deploy/postgres/roles.sql");
export const PERMISSIONS_DOC_PATH = path.join(REPOSITORY_ROOT, "docs/database-permissions.md");

export const APP_ROLE = "receiveflow_app";
export const OWNER_ROLE = "receiveflow_owner";
export const MIGRATIONS_TABLE = "_prisma_migrations";

export type TablePermission = {
  table: string;
  // Table-level rights: some of SELECT, INSERT, DELETE.
  tableRights: string[];
  // Columns the app may UPDATE; empty means no UPDATE at all.
  updateColumns: string[];
};

const ROW = /^\('([A-Za-z_][A-Za-z0-9_]*)',\s*'\{([A-Z,]*)\}',\s*'\{([A-Za-z0-9_,]*)\}'\)(,?)$/;

const list = (text: string) => (text === "" ? [] : text.split(","));

export function parsePermissionManifest(sql: string): TablePermission[] {
  const begin = sql.indexOf("-- permissions:begin");
  const end = sql.indexOf("-- permissions:end");

  if (begin === -1 || end === -1 || end < begin) {
    throw new Error("grants.sql: the permissions:begin / permissions:end markers are missing");
  }

  const lines = sql
    .slice(begin, end)
    .split("\n")
    .slice(1)
    .map((line) => line.trim())
    .filter((line) => line !== "");

  const rows = lines.map((line, index) => {
    const match = line.match(ROW);

    if (!match) {
      throw new Error(`grants.sql: unrecognised permission line: ${line}`);
    }

    const isLast = index === lines.length - 1;

    if ((match[4] === ",") === isLast) {
      throw new Error(`grants.sql: every row but the last needs a trailing comma: ${line}`);
    }

    return { table: match[1], tableRights: list(match[2]), updateColumns: list(match[3]) };
  });

  const names = rows.map((row) => row.table);

  if (new Set(names).size !== names.length) {
    throw new Error("grants.sql: a table is listed twice");
  }

  return rows;
}

export function readPermissionManifest(): TablePermission[] {
  return parsePermissionManifest(readFileSync(GRANTS_SQL_PATH, "utf8"));
}
