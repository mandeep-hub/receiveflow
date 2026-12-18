// Checks the test database guard in isolated child processes. No database
// connection is made: every URL is a dummy, and the child only runs the guard.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const apiDir = fileURLToPath(new URL("..", import.meta.url));

// Never real credentials; checked to be absent from all guard output.
const DUMMY_USER = "guard_user";
const DUMMY_PASSWORD = "dummy-guard-secret";
const CREDENTIALS = `${DUMMY_USER}:${DUMMY_PASSWORD}`;

const urlFor = (host: string, path = "receiveflow_test", scheme = "postgresql") =>
  `${scheme}://${CREDENTIALS}@${host}/${path}`;

const SAFE_URL = urlFor("127.0.0.1:5432");

// The app's own login, for TEST_APP_DATABASE_URL.
const APP_USER = "guard_app_login";
const APP_PASSWORD = "dummy-app-secret";
const appUrlFor = (host = "127.0.0.1:5432", path = "receiveflow_test", user = APP_USER) =>
  `postgresql://${user}:${APP_PASSWORD}@${host}/${path}`;
const APP_URL = appUrlFor();
const DEV_URL = urlFor("127.0.0.1:5432", "receiveflow");

// Runs only the guard, then reports what it left behind.
const CHILD_SCRIPT = `
const marker = globalThis[Symbol.for("receiveflow.testDatabaseGuard")];
console.log("GUARD_PASSED");
console.log("DATABASE_URL_MATCHES_TEST=" + (process.env.DATABASE_URL === process.env.TEST_DATABASE_URL));
console.log("DATABASE_URL_MATCHES_APP=" + (process.env.DATABASE_URL === process.env.TEST_APP_DATABASE_URL));
console.log("MARKER=" + JSON.stringify(marker));
console.log("MARKER_FROZEN=" + Object.isFrozen(marker));
`;

type GuardEnv = {
  TEST_DATABASE_URL?: string;
  DATABASE_URL?: string;
  TEST_DATABASE_ALLOWED_HOSTS?: string;
  TEST_APP_DATABASE_URL?: string;
  TEST_REQUIRE_APP_ROLE?: string;
};

function runGuard(env: GuardEnv) {
  const childEnv: NodeJS.ProcessEnv = { ...process.env };

  // Start from a clean slate: nothing inherited from the parent run.
  delete childEnv.TEST_DATABASE_URL;
  delete childEnv.DATABASE_URL;
  delete childEnv.TEST_DATABASE_ALLOWED_HOSTS;
  delete childEnv.TEST_APP_DATABASE_URL;
  delete childEnv.TEST_REQUIRE_APP_ROLE;
  delete childEnv.NODE_TEST_CONTEXT;
  Object.assign(childEnv, env);

  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--import",
      "./test/guard.ts",
      "--input-type=module",
      "--eval",
      CHILD_SCRIPT,
    ],
    { cwd: apiDir, env: childEnv, encoding: "utf8", timeout: 30_000 },
  );

  const output = `${result.stdout}${result.stderr}`;

  for (const secret of [DUMMY_PASSWORD, DUMMY_USER, APP_PASSWORD, APP_USER]) {
    assert.ok(!output.includes(secret), "guard output must never contain URL credentials");
  }

  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

// mustNotEcho: URL-derived text that must not appear in the error message.
function assertRefused(env: GuardEnv, expectedReason: RegExp, mustNotEcho: string[] = []) {
  const result = runGuard(env);

  assert.notEqual(result.status, 0, "guard must exit non-zero");
  assert.match(result.stderr, /\[test guard\] Refusing to run tests: /);
  assert.match(result.stderr, expectedReason);
  assert.ok(!result.stdout.includes("GUARD_PASSED"), "code after the guard must not run");

  for (const text of mustNotEcho) {
    assert.ok(!result.stderr.includes(text), `error must not echo "${text}"`);
  }
}

function assertPassed(env: GuardEnv) {
  const result = runGuard(env);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /GUARD_PASSED/);
  assert.match(result.stdout, /DATABASE_URL_MATCHES_TEST=true/);
  assert.match(result.stdout, /MARKER=\{"databaseName":"receiveflow_test"\}/);
  assert.match(result.stdout, /MARKER_FROZEN=true/);
}

// --- Missing or malformed TEST_DATABASE_URL ------------------------------------

test("refuses when TEST_DATABASE_URL is missing", () => {
  assertRefused({}, /TEST_DATABASE_URL is not set/);
});

test("refuses when TEST_DATABASE_URL is empty", () => {
  assertRefused({ TEST_DATABASE_URL: "" }, /TEST_DATABASE_URL is not set/);
});

test("refuses a malformed URL without echoing it", () => {
  assertRefused(
    { TEST_DATABASE_URL: "not a url receiveflow_test-secret-fragment" },
    /not a valid URL/,
    ["secret-fragment"],
  );
});

test("refuses a non-PostgreSQL URL", () => {
  assertRefused(
    { TEST_DATABASE_URL: urlFor("127.0.0.1:3306", "receiveflow_test", "mysql") },
    /must be a postgresql:\/\/ URL/,
  );
});

test("refuses a URL without a host (Unix socket form)", () => {
  assertRefused(
    { TEST_DATABASE_URL: "postgresql:///receiveflow_test" },
    /host is not allowed/,
  );
});

test("refuses a URL with no slash before the database name", () => {
  assertRefused(
    { TEST_DATABASE_URL: "postgresql:receiveflow_test" },
    /host is not allowed/,
  );
});

// --- Database name ----------------------------------------------------------------

test("refuses the development database receiveflow", () => {
  assertRefused({ TEST_DATABASE_URL: DEV_URL }, /targets the development database "receiveflow"/);
});

for (const [label, path] of [
  ["another database", "postgres"],
  ["a similar name", "receiveflow_test2"],
  ["a different case", "Receiveflow_Test"],
  ["a trailing slash", "receiveflow_test/"],
  ["an encoded name", "receiveflow%5Ftest"],
  ["a name with a path segment", "receiveflow_test/extra"],
  ["no database name", ""],
]) {
  test(`refuses ${label} without echoing it (/${path})`, () => {
    assertRefused(
      { TEST_DATABASE_URL: urlFor("127.0.0.1:5432", path) },
      /must target "receiveflow_test"$/m,
      path ? [path] : [],
    );
  });
}

for (const key of ["database", "dbname", "host", "hostaddr", "port", "DBNAME"]) {
  test(`refuses the "${key}" query parameter without echoing it`, () => {
    assertRefused(
      { TEST_DATABASE_URL: `${SAFE_URL}?${key}=elsewhere-value` },
      /must not use query parameters that change the host, port or database/,
      ["elsewhere-value", `"${key}"`],
    );
  });
}

// --- Host policy ------------------------------------------------------------------

for (const [label, host] of [
  ["a remote host", "db.example.com"],
  ["a look-alike host name", "localhost.example.com"],
  ["another loopback address", "127.0.0.2"],
  ["a shortened loopback address", "127.1"],
  ["a numeric host", "2130706433"],
  ["a trailing-dot host", "localhost."],
  ["the unspecified address", "0.0.0.0"],
]) {
  test(`refuses ${label} without echoing it (${host})`, () => {
    assertRefused(
      { TEST_DATABASE_URL: urlFor(`${host}:5432`) },
      /host is not allowed/,
      [host],
    );
  });
}

test("refuses a host hidden behind user info (localhost@remote)", () => {
  assertRefused(
    { TEST_DATABASE_URL: `postgresql://localhost@db.example.com:5432/receiveflow_test` },
    /host is not allowed/,
    ["db.example.com"],
  );
});

test("refuses a host the configured list does not include", () => {
  assertRefused(
    { TEST_DATABASE_URL: SAFE_URL, TEST_DATABASE_ALLOWED_HOSTS: "postgres" },
    /host is not allowed/,
  );
});

for (const [label, value] of [
  ["credentials", "guard_user:dummy-guard-secret@postgres"],
  ["a port", "postgres:5432"],
  ["a URL", "postgresql://postgres"],
  ["a wildcard", "*"],
  ["an empty entry", "localhost,,postgres"],
  ["an empty list", ""],
]) {
  test(`refuses TEST_DATABASE_ALLOWED_HOSTS containing ${label} without echoing it`, () => {
    assertRefused(
      { TEST_DATABASE_URL: SAFE_URL, TEST_DATABASE_ALLOWED_HOSTS: value },
      /TEST_DATABASE_ALLOWED_HOSTS must be a comma-separated list of plain host names/,
      value ? [value] : [],
    );
  });
}

// --- DATABASE_URL -----------------------------------------------------------------

test("refuses when DATABASE_URL points to a different database", () => {
  assertRefused(
    { TEST_DATABASE_URL: SAFE_URL, DATABASE_URL: DEV_URL },
    /DATABASE_URL is set to a different database/,
  );
});

test("refuses when DATABASE_URL is set but empty", () => {
  assertRefused(
    { TEST_DATABASE_URL: SAFE_URL, DATABASE_URL: "" },
    /DATABASE_URL is set to a different database/,
  );
});

// --- Accepted configurations ------------------------------------------------------

for (const [label, testUrl] of [
  ["127.0.0.1", SAFE_URL],
  ["localhost", urlFor("localhost:5432")],
  ["upper-case LOCALHOST", urlFor("LOCALHOST:5432")],
  ["IPv6 loopback [::1]", urlFor("[::1]:5432")],
  ["no port", urlFor("localhost")],
  ["the postgres:// scheme", urlFor("localhost:5432", "receiveflow_test", "postgres")],
  ["a harmless query parameter", `${SAFE_URL}?schema=public`],
]) {
  test(`passes with ${label}, sets DATABASE_URL and the marker`, () => {
    assertPassed({ TEST_DATABASE_URL: testUrl });
  });
}

test("passes when DATABASE_URL already equals TEST_DATABASE_URL", () => {
  assertPassed({ TEST_DATABASE_URL: SAFE_URL, DATABASE_URL: SAFE_URL });
});

test("passes with a configured host such as a CI service name", () => {
  assertPassed({
    TEST_DATABASE_URL: urlFor("postgres:5432"),
    TEST_DATABASE_ALLOWED_HOSTS: " postgres , localhost ",
  });
});

// --- TEST_APP_DATABASE_URL: the app under test with its own login ------------------

function assertPassedWithAppLogin(env: GuardEnv) {
  const result = runGuard(env);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /GUARD_PASSED/);
  assert.match(result.stdout, /DATABASE_URL_MATCHES_APP=true/, "the app uses TEST_APP_DATABASE_URL");
  assert.match(result.stdout, /DATABASE_URL_MATCHES_TEST=false/, "not the fixtures' login");
  assert.match(result.stdout, /MARKER=\{"databaseName":"receiveflow_test"\}/);
  assert.match(result.stdout, /MARKER_FROZEN=true/);
}

test("passes with a separate app login and points DATABASE_URL at it", () => {
  assertPassedWithAppLogin({ TEST_DATABASE_URL: SAFE_URL, TEST_APP_DATABASE_URL: APP_URL });
});

test("passes when DATABASE_URL already equals TEST_APP_DATABASE_URL", () => {
  assertPassedWithAppLogin({ TEST_DATABASE_URL: SAFE_URL, TEST_APP_DATABASE_URL: APP_URL, DATABASE_URL: APP_URL });
});

test("an explicit 5432 and the default port count as the same port", () => {
  assertPassedWithAppLogin({ TEST_DATABASE_URL: urlFor("localhost"), TEST_APP_DATABASE_URL: appUrlFor("localhost:5432") });
});

test("passes with TEST_REQUIRE_APP_ROLE=1 when the app login is set", () => {
  assertPassedWithAppLogin({ TEST_DATABASE_URL: SAFE_URL, TEST_APP_DATABASE_URL: APP_URL, TEST_REQUIRE_APP_ROLE: "1" });
});

test("without TEST_APP_DATABASE_URL nothing changes, also with TEST_REQUIRE_APP_ROLE 0 or empty", () => {
  for (const value of [undefined, "", "0"]) {
    assertPassed({ TEST_DATABASE_URL: SAFE_URL, ...(value === undefined ? {} : { TEST_REQUIRE_APP_ROLE: value }) });
  }
});

test("TEST_REQUIRE_APP_ROLE=1 refuses to run without TEST_APP_DATABASE_URL", () => {
  assertRefused(
    { TEST_DATABASE_URL: SAFE_URL, TEST_REQUIRE_APP_ROLE: "1" },
    /TEST_REQUIRE_APP_ROLE=1 but TEST_APP_DATABASE_URL is not set/,
  );
});

test("TEST_REQUIRE_APP_ROLE accepts only 1, 0 or empty", () => {
  for (const value of ["yes", "true", "2", " 1"]) {
    assertRefused(
      { TEST_DATABASE_URL: SAFE_URL, TEST_APP_DATABASE_URL: APP_URL, TEST_REQUIRE_APP_ROLE: value },
      /TEST_REQUIRE_APP_ROLE must be 1, 0 or empty/,
    );
  }
});

test("TEST_APP_DATABASE_URL gets every check TEST_DATABASE_URL gets", () => {
  const cases: [string, RegExp][] = [
    ["", /TEST_APP_DATABASE_URL is not set/],
    ["not a url", /TEST_APP_DATABASE_URL is not a valid URL/],
    [`mysql://${APP_USER}:${APP_PASSWORD}@127.0.0.1:3306/receiveflow_test`, /TEST_APP_DATABASE_URL must be a postgresql:\/\/ URL/],
    [`${APP_URL}?host=elsewhere`, /TEST_APP_DATABASE_URL must not use query parameters that change the host, port or database/],
    [`${APP_URL}?dbname=receiveflow`, /TEST_APP_DATABASE_URL must not use query parameters/],
    [appUrlFor("db.example.com:5432"), /TEST_APP_DATABASE_URL host is not allowed/],
    [appUrlFor("127.0.0.1:5432", "receiveflow"), /TEST_APP_DATABASE_URL targets the development database "receiveflow"/],
    [appUrlFor("127.0.0.1:5432", "receiveflow_production"), /TEST_APP_DATABASE_URL must target "receiveflow_test"/],
  ];

  for (const [appUrl, reason] of cases) {
    assertRefused({ TEST_DATABASE_URL: SAFE_URL, TEST_APP_DATABASE_URL: appUrl }, reason, ["receiveflow_production", "db.example.com"]);
  }
});

test("TEST_APP_DATABASE_URL must reach the same server as TEST_DATABASE_URL", () => {
  for (const appUrl of [appUrlFor("localhost:5433"), appUrlFor("127.0.0.1:5434"), appUrlFor("127.0.0.1")]) {
    assertRefused(
      { TEST_DATABASE_URL: urlFor("127.0.0.1:5433"), TEST_APP_DATABASE_URL: appUrl },
      /TEST_APP_DATABASE_URL must use the same host and port as TEST_DATABASE_URL/,
    );
  }
});

test("TEST_APP_DATABASE_URL must use a different user, also when spelled differently", () => {
  for (const user of [DUMMY_USER, "guard%5Fuser", ""]) {
    const appUrl = user === "" ? "postgresql://127.0.0.1:5432/receiveflow_test" : appUrlFor(undefined, undefined, user);

    assertRefused(
      { TEST_DATABASE_URL: SAFE_URL, TEST_APP_DATABASE_URL: appUrl },
      /TEST_APP_DATABASE_URL must use a different database user than TEST_DATABASE_URL/,
    );
  }
});

test("TEST_APP_DATABASE_URL can't set the user in the query string", () => {
  for (const key of ["user", "USER", "username"]) {
    assertRefused(
      { TEST_DATABASE_URL: SAFE_URL, TEST_APP_DATABASE_URL: `${APP_URL}?${key}=${DUMMY_USER}` },
      /TEST_APP_DATABASE_URL must not set the user in query parameters/,
    );
  }
});

test("with an app login, DATABASE_URL must equal it, not the fixtures' login or anything else", () => {
  for (const databaseUrl of [SAFE_URL, DEV_URL, ""]) {
    assertRefused(
      { TEST_DATABASE_URL: SAFE_URL, TEST_APP_DATABASE_URL: APP_URL, DATABASE_URL: databaseUrl },
      /DATABASE_URL is set to a different database than TEST_APP_DATABASE_URL/,
    );
  }
});

test("TEST_DATABASE_URL is still checked first when an app login is set", () => {
  assertRefused({ TEST_APP_DATABASE_URL: APP_URL }, /TEST_DATABASE_URL is not set/);
  assertRefused({ TEST_DATABASE_URL: DEV_URL, TEST_APP_DATABASE_URL: APP_URL }, /targets the development database/);
});
