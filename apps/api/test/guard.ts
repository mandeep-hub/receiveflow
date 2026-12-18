// Test database guard. Loaded with `--import` before every test file, and so
// before the app or the Prisma client can be imported. It fails closed: any
// doubt about the target database stops the run before a connection is made.
//
// It deliberately imports nothing, and its error messages contain only fixed
// text: nothing taken from a URL or a configured host list is ever printed.
//
// Host policy: the database host must be in TEST_DATABASE_ALLOWED_HOSTS, a
// comma-separated list of plain host names. When it is unset, only local hosts
// are allowed (localhost, 127.0.0.1, [::1]), which also covers a GitHub Actions
// PostgreSQL service mapped to localhost. Setting the variable replaces the
// default list, e.g. TEST_DATABASE_ALLOWED_HOSTS=postgres for a container job.
//
// On success the guard sets DATABASE_URL to the URL the app under test uses
// (TEST_APP_DATABASE_URL when set, otherwise TEST_DATABASE_URL) and publishes a
// process-local marker (see TEST_GUARD_MARKER). The database helper must check
// that marker and then confirm `SELECT current_database()` on a real
// connection before any database-backed test runs.

const TEST_DATABASE_NAME = "receiveflow_test";
const DEVELOPMENT_DATABASE_NAME = "receiveflow";
const DEFAULT_ALLOWED_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

// Query parameters that the PostgreSQL client could use to connect somewhere
// other than the host and database named in the URL itself.
const FORBIDDEN_QUERY_PARAMETERS = ["database", "dbname", "host", "hostaddr", "port"];

// A plain DNS host name or a bracketed IPv6 address. No ports, credentials,
// paths or wildcards.
const HOST_ENTRY_PATTERN =
  /^(\[[0-9a-f:.]+\]|[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*)$/;

// Symbol.for() keys can't be set through the environment or another process,
// so the marker proves this guard ran in the current process.
export const TEST_GUARD_MARKER = Symbol.for("receiveflow.testDatabaseGuard");

function refuse(reason: string): never {
  process.stderr.write(`[test guard] Refusing to run tests: ${reason}\n`);
  process.exit(1);
}

function allowedHosts() {
  const configured = process.env.TEST_DATABASE_ALLOWED_HOSTS;

  if (configured === undefined) {
    return DEFAULT_ALLOWED_HOSTS;
  }

  const hosts = configured.split(",").map((host) => host.trim().toLowerCase());

  if (hosts.some((host) => !HOST_ENTRY_PATTERN.test(host))) {
    refuse(
      "TEST_DATABASE_ALLOWED_HOSTS must be a comma-separated list of plain host names",
    );
  }

  return hosts;
}

const hosts = allowedHosts();

// Every check that applies to a test database URL. `name` is the variable's
// name, the only URL-related text that may appear in a message.
function checkTestDatabaseUrl(name: string, value: string | undefined): URL {
  if (!value) {
    refuse(`${name} is not set`);
  }

  let url: URL;

  try {
    url = new URL(value);
  } catch {
    refuse(`${name} is not a valid URL`);
  }

  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    refuse(`${name} must be a postgresql:// URL`);
  }

  for (const key of url.searchParams.keys()) {
    if (FORBIDDEN_QUERY_PARAMETERS.includes(key.toLowerCase())) {
      refuse(
        `${name} must not use query parameters that change the host, port or database`,
      );
    }
  }

  // postgresql: is not a "special" URL scheme, so URL keeps the host exactly as
  // written (no lower-casing or IP normalization). Compare case-insensitively;
  // shortened or numeric IP forms simply don't match the allowed list.
  if (!hosts.includes(url.hostname.toLowerCase())) {
    refuse(
      `${name} host is not allowed (see TEST_DATABASE_ALLOWED_HOSTS)`,
    );
  }

  // Compare the raw path, so encoded or decorated names are rejected too.
  const databaseName = url.pathname.slice(1);

  if (databaseName === DEVELOPMENT_DATABASE_NAME) {
    refuse(
      `${name} targets the development database "${DEVELOPMENT_DATABASE_NAME}"`,
    );
  }

  if (databaseName !== TEST_DATABASE_NAME) {
    refuse(`${name} must target "${TEST_DATABASE_NAME}"`);
  }

  return url;
}

// TEST_DATABASE_URL: the connection the tests use to create and remove their
// own records (in CI, as receiveflow_owner).
const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const testUrl = checkTestDatabaseUrl("TEST_DATABASE_URL", testDatabaseUrl);

// TEST_APP_DATABASE_URL (optional): the connection the app under test uses,
// e.g. as receiveflow_app, so the tests prove that role's rights are enough.
// It must pass every check above, reach the same server and use a different
// user. Unset, the app uses TEST_DATABASE_URL as before.
// TEST_REQUIRE_APP_ROLE=1 refuses to run without it (for CI).
const appDatabaseUrl = process.env.TEST_APP_DATABASE_URL;
const requireAppRole = process.env.TEST_REQUIRE_APP_ROLE;

if (requireAppRole !== undefined && !["", "0", "1"].includes(requireAppRole)) {
  refuse("TEST_REQUIRE_APP_ROLE must be 1, 0 or empty");
}

if (requireAppRole === "1" && appDatabaseUrl === undefined) {
  refuse("TEST_REQUIRE_APP_ROLE=1 but TEST_APP_DATABASE_URL is not set");
}

let appConnectionUrl = testDatabaseUrl!;
let appConnectionName = "TEST_DATABASE_URL";

if (appDatabaseUrl !== undefined) {
  const appUrl = checkTestDatabaseUrl("TEST_APP_DATABASE_URL", appDatabaseUrl);

  // The PostgreSQL client also reads the user from the query string.
  for (const key of appUrl.searchParams.keys()) {
    if (["user", "username"].includes(key.toLowerCase())) {
      refuse("TEST_APP_DATABASE_URL must not set the user in query parameters");
    }
  }

  const port = (candidate: URL) => candidate.port || "5432";

  if (
    appUrl.hostname.toLowerCase() !== testUrl.hostname.toLowerCase() ||
    port(appUrl) !== port(testUrl)
  ) {
    refuse("TEST_APP_DATABASE_URL must use the same host and port as TEST_DATABASE_URL");
  }

  // Compared decoded, so an encoded spelling of the same user is caught too.
  const userOf = (candidate: URL) => {
    try {
      return decodeURIComponent(candidate.username);
    } catch {
      return candidate.username;
    }
  };

  if (!appUrl.username || userOf(appUrl) === userOf(testUrl)) {
    refuse("TEST_APP_DATABASE_URL must use a different database user than TEST_DATABASE_URL");
  }

  appConnectionUrl = appDatabaseUrl;
  appConnectionName = "TEST_APP_DATABASE_URL";
}

// dotenv never overrides a variable that is already set, so setting
// DATABASE_URL here keeps .env from pointing the app at another database.
const databaseUrl = process.env.DATABASE_URL;

if (databaseUrl !== undefined && databaseUrl !== appConnectionUrl) {
  refuse(`DATABASE_URL is set to a different database than ${appConnectionName}`);
}

process.env.DATABASE_URL = appConnectionUrl;

Object.defineProperty(globalThis, TEST_GUARD_MARKER, {
  value: Object.freeze({ databaseName: TEST_DATABASE_NAME }),
  enumerable: false,
  writable: false,
  configurable: false,
});
