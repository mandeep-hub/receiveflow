// Test database helper. The only way for tests to get a database connection:
// the Prisma client for test records (TEST_DATABASE_URL), and for the
// permission tests a plain connection with the app's login.
//
// It fails closed, in this order, before anything can reach a database:
//   1. The guard marker must exist in this process (set by test/guard.ts,
//      which the `test` script loads with --import) and name receiveflow_test.
//   2. TEST_DATABASE_URL (and TEST_APP_DATABASE_URL, when set) must still
//      target receiveflow_test, and DATABASE_URL (used by the app under test)
//      must still equal TEST_APP_DATABASE_URL, or TEST_DATABASE_URL without it.
//   3. Only then is Prisma imported, and the client is built from
//      TEST_DATABASE_URL alone, never from DATABASE_URL, .env or src/lib/prisma.
//   4. `SELECT current_database()` must return exactly receiveflow_test,
//      otherwise the client is disconnected and every caller gets an error.
//
// Error messages contain fixed text and, at most, an error code: never a URL,
// user name or password.

const TEST_DATABASE_NAME = "receiveflow_test";
const TEST_GUARD_MARKER = Symbol.for("receiveflow.testDatabaseGuard");

type TestPrismaClient = import("../src/generated/prisma/client.js").PrismaClient;

let clientPromise: Promise<TestPrismaClient> | undefined;

function refuse(reason: string): never {
  throw new Error(`[test db] Refusing to use the database: ${reason}`);
}

function assertGuardMarker() {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, TEST_GUARD_MARKER);
  const marker = descriptor?.value as { databaseName?: unknown } | undefined;

  if (
    !descriptor ||
    descriptor.writable ||
    descriptor.configurable ||
    !Object.isFrozen(marker) ||
    marker?.databaseName !== TEST_DATABASE_NAME
  ) {
    refuse("the test guard did not run in this process (use `yarn test`)");
  }
}

function databaseNameOf(name: string, value: string): string {
  try {
    return new URL(value).pathname.slice(1);
  } catch {
    refuse(`${name} is not a valid URL`);
  }
}

function guardedTestDatabaseUrl() {
  const testDatabaseUrl = process.env.TEST_DATABASE_URL;

  if (!testDatabaseUrl) {
    refuse("TEST_DATABASE_URL is not set");
  }

  if (databaseNameOf("TEST_DATABASE_URL", testDatabaseUrl) !== TEST_DATABASE_NAME) {
    refuse(`TEST_DATABASE_URL must target "${TEST_DATABASE_NAME}"`);
  }

  // The app under test connects through DATABASE_URL, which the guard set to
  // TEST_APP_DATABASE_URL when that is used, otherwise to TEST_DATABASE_URL.
  const appDatabaseUrl = process.env.TEST_APP_DATABASE_URL;

  if (appDatabaseUrl !== undefined) {
    if (databaseNameOf("TEST_APP_DATABASE_URL", appDatabaseUrl) !== TEST_DATABASE_NAME) {
      refuse(`TEST_APP_DATABASE_URL must target "${TEST_DATABASE_NAME}"`);
    }

    if (process.env.DATABASE_URL !== appDatabaseUrl) {
      refuse("DATABASE_URL no longer matches TEST_APP_DATABASE_URL");
    }
  } else if (process.env.DATABASE_URL !== testDatabaseUrl) {
    refuse("DATABASE_URL no longer matches TEST_DATABASE_URL");
  }

  return testDatabaseUrl;
}

function errorCode(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;

  return typeof code === "string" && /^[A-Za-z0-9_]{1,32}$/.test(code)
    ? ` (code ${code})`
    : "";
}

async function connectAndVerify(): Promise<TestPrismaClient> {
  assertGuardMarker();
  const connectionString = guardedTestDatabaseUrl();

  // Imported only after every check above has passed.
  const { PrismaPg } = await import("@prisma/adapter-pg");
  const { PrismaClient } = await import("../src/generated/prisma/client.js");

  const client = new PrismaClient({
    adapter: new PrismaPg({ connectionString }),
  });

  let currentDatabase: unknown;

  try {
    const rows = await client.$queryRaw<{ current_database: string }[]>`
      SELECT current_database()
    `;
    currentDatabase = rows[0]?.current_database;
  } catch (error) {
    await client.$disconnect().catch(() => {});
    refuse(`could not verify the connected database${errorCode(error)}`);
  }

  if (currentDatabase !== TEST_DATABASE_NAME) {
    await client.$disconnect().catch(() => {});
    refuse(`the connected database is not "${TEST_DATABASE_NAME}"`);
  }

  return client;
}

// Returns the verified client. All calls share one connection check; if it
// fails, every caller gets the error until disconnectTestDatabase() is called.
export function getTestDatabase(): Promise<TestPrismaClient> {
  clientPromise ??= connectAndVerify();

  return clientPromise;
}

export async function disconnectTestDatabase() {
  if (!clientPromise) {
    return;
  }

  const pending = clientPromise;
  clientPromise = undefined;

  try {
    await (await pending).$disconnect();
  } catch {
    // The connection check failed, so there is nothing to disconnect.
  }
}

// Whether the app under test uses its own login (TEST_APP_DATABASE_URL), as
// in CI. The permission tests only run then.
export function appUsesSeparateRole() {
  return process.env.TEST_APP_DATABASE_URL !== undefined;
}

type PgClient = import("pg").Client;

// A plain `pg` connection with the app's login, for the permission tests,
// which need PostgreSQL's own error codes. Same checks as the Prisma client:
// guard marker, URLs, then `current_database()` on the real connection. The
// caller must end() it.
export async function connectAsApp(): Promise<PgClient> {
  assertGuardMarker();
  guardedTestDatabaseUrl();

  const appDatabaseUrl = process.env.TEST_APP_DATABASE_URL;

  if (!appDatabaseUrl) {
    refuse("TEST_APP_DATABASE_URL is not set");
  }

  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: appDatabaseUrl });
  let currentDatabase: unknown;

  try {
    await client.connect();
    currentDatabase = (await client.query("SELECT current_database() AS db")).rows[0]?.db;
  } catch (error) {
    await client.end().catch(() => {});
    refuse(`could not verify the app's database connection${errorCode(error)}`);
  }

  if (currentDatabase !== TEST_DATABASE_NAME) {
    await client.end().catch(() => {});
    refuse(`the app's connection is not to "${TEST_DATABASE_NAME}"`);
  }

  return client;
}
