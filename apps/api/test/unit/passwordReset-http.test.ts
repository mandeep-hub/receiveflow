// Password recovery over real HTTP, with an in-memory store and mailer. No
// database. Each test starts its own app (and so its own limiters).
import { before, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { loadAuthConfig, type AuthConfig } from "../../src/auth/config.ts";
import { LOGIN_FAILED_MESSAGE } from "../../src/auth/index.ts";
import { hashPassword, verifyPassword } from "../../src/auth/password.ts";
import {
  RESET_BY_EMAIL_UNAVAILABLE,
  RESET_COMPLETED,
  RESET_LINK_INVALID,
  RESET_REQUEST_ACCEPTED,
} from "../../src/auth/passwordReset.ts";
import { hashToken } from "../../src/auth/tokens.ts";
import type { AuthUser } from "../../src/auth/types.ts";
import { createMemoryMailer, type Mailer } from "../../src/mail/index.ts";
import { cookieFrom, createMemoryStore, request, startTestApp, type TestResponse } from "./helpers.ts";

const FRONTEND = "http://localhost:5173";
const PASSWORD = "Warehouse-Password-1";
const ADMIN_PASSWORD = "Admin-Password-1";
const NEW_PASSWORD = "Brand-New-Password-42";
const MINUTE = 60 * 1000;
const developmentConfig = loadAuthConfig({});

let warehouseHash = "";
let adminHash = "";

before(async () => {
  warehouseHash = await hashPassword(PASSWORD);
  adminHash = await hashPassword(ADMIN_PASSWORD);
});

function testUsers(): AuthUser[] {
  return [
    { id: 1, email: "warehouse@example.test", role: "WAREHOUSE", active: true, passwordHash: warehouseHash },
    { id: 2, email: "admin@example.test", role: "ADMIN", active: true, passwordHash: adminHash },
    { id: 3, email: "inactive@example.test", role: "WAREHOUSE", active: false, passwordHash: warehouseHash },
  ];
}

async function setup(t: TestContext, options: { config?: AuthConfig; mailer?: Mailer } = {}) {
  let time = Date.UTC(2026, 11, 5, 8, 0, 0);
  const memory = createMemoryStore(testUsers());
  const mailer = createMemoryMailer();
  const app = await startTestApp({
    store: memory.store,
    config: options.config ?? developmentConfig,
    now: () => time,
    mailer: options.mailer ?? mailer,
  });
  t.after(app.close);

  async function requestReset(email: string, headers: Record<string, string> = {}) {
    const response = await request(app.port, "/auth/password-reset/request", {
      method: "POST",
      body: { email },
      headers,
    });
    await app.waitForPendingWork();
    return response;
  }

  function confirm(token: unknown, password: unknown = NEW_PASSWORD, headers: Record<string, string> = {}) {
    return request(app.port, "/auth/password-reset/confirm", {
      method: "POST",
      body: { token, password },
      headers,
    });
  }

  // The token from the latest reset email sent to this address.
  function tokenFor(email: string) {
    const message = mailer.sent.filter((m) => m.to === email && m.subject.startsWith("Reset")).at(-1);
    assert.ok(message, `no reset email for ${email}`);
    const match = message.text.match(/^http:\/\/localhost:5173\/reset-password#token=([A-Za-z0-9_-]{43})$/m);
    assert.ok(match, "the email contains a reset link");
    return match[1];
  }

  async function login(email: string, password: string) {
    return request(app.port, "/auth/login", { method: "POST", body: { email, password } });
  }

  return {
    ...memory,
    port: app.port,
    mailer,
    requestReset,
    confirm,
    tokenFor,
    login,
    waitForPendingWork: app.waitForPendingWork,
    advance: (ms: number) => (time += ms),
  };
}

for (const [role, email, oldPassword] of [
  ["WAREHOUSE", "warehouse@example.test", PASSWORD],
  ["ADMIN", "admin@example.test", ADMIN_PASSWORD],
] as const) {
  test(`${role}: request, emailed link, confirm, then only the new password logs in`, async (t) => {
    const app = await setup(t);

    const requested = await app.requestReset(email);
    assert.equal(requested.status, 202);
    assert.deepEqual(requested.body, { message: RESET_REQUEST_ACCEPTED });

    const token = app.tokenFor(email);
    const confirmed = await app.confirm(token);
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.deepEqual(confirmed.body, { message: RESET_COMPLETED });
    assert.equal(confirmed.headers["set-cookie"], undefined, "not logged in automatically");

    assert.equal((await app.login(email, oldPassword)).status, 401);
    assert.equal((await app.login(email, NEW_PASSWORD)).status, 200);

    const user = app.users.find((u) => u.email === email)!;
    assert.match(user.passwordHash, /^\$argon2id\$/);
    assert.ok(await verifyPassword(user.passwordHash, NEW_PASSWORD));

    // A "password changed" notice follows, without any link.
    await app.waitForPendingWork();
    const notice = app.mailer.sent.at(-1)!;
    assert.equal(notice.to, email);
    assert.match(notice.subject, /password was changed/);
    assert.doesNotMatch(notice.text, /token|http/);
  });
}

test("known, unknown and inactive emails get byte-identical replies; only the active account gets an email", async (t) => {
  const app = await setup(t);
  const replies: TestResponse[] = [];

  for (const email of ["warehouse@example.test", "nobody@example.test", "inactive@example.test"]) {
    replies.push(await app.requestReset(email));
  }

  const comparable = (r: TestResponse) => {
    const { date: _date, ...headers } = r.headers;
    return { status: r.status, text: r.text, headers };
  };

  assert.equal(replies[0].status, 202);
  assert.deepEqual(comparable(replies[1]), comparable(replies[0]));
  assert.deepEqual(comparable(replies[2]), comparable(replies[0]));
  assert.equal(replies[0].headers["cache-control"], "private, no-store");

  assert.deepEqual(app.mailer.sent.map((m) => m.to), ["warehouse@example.test"]);
  assert.deepEqual(app.resetTokens.map((r) => r.userId), [1]);
});

test("the reply does not wait for the account lookup or the email", async (t) => {
  let releaseMail!: () => void;
  const mailGate = new Promise<void>((resolve) => (releaseMail = resolve));
  const sent: string[] = [];
  const slowMailer: Mailer = {
    async send(message) {
      await mailGate;
      sent.push(message.to);
    },
  };
  const app = await setup(t, { mailer: slowMailer });

  const response = await request(app.port, "/auth/password-reset/request", {
    method: "POST",
    body: { email: "warehouse@example.test" },
  });
  assert.equal(response.status, 202);
  assert.deepEqual(sent, [], "answered before the email was sent");

  releaseMail();
  await app.waitForPendingWork();
  assert.deepEqual(sent, ["warehouse@example.test"]);
});

test("only the hash of the token is stored, with expiry and request address; no reply contains the token", async (t) => {
  const app = await setup(t);
  const requested = await app.requestReset("  Warehouse@Example.TEST ");
  const token = app.tokenFor("warehouse@example.test");

  assert.equal(app.resetTokens.length, 1);
  const stored = app.resetTokens[0];
  assert.equal(stored.tokenHash, hashToken(token));
  assert.notEqual(stored.tokenHash, token);
  assert.ok(!JSON.stringify(app.resetTokens).includes(token));
  assert.equal(stored.expiresAt.getTime() - Date.UTC(2026, 11, 5, 8, 0, 0), 30 * MINUTE);
  assert.equal(stored.usedAt, null);
  assert.match(String(stored.requestIp), /127\.0\.0\.1/);

  const confirmed = await app.confirm(token);
  for (const response of [requested, confirmed]) {
    assert.ok(!response.text.includes(token));
    assert.ok(!JSON.stringify(response.headers).includes(token));
  }
});

test("a new request invalidates the earlier unused link", async (t) => {
  const app = await setup(t);

  await app.requestReset("warehouse@example.test");
  const first = app.tokenFor("warehouse@example.test");
  await app.requestReset("warehouse@example.test");
  const second = app.tokenFor("warehouse@example.test");

  assert.notEqual(first, second);
  assert.equal(app.resetTokens.length, 1);
  assert.equal(app.resetTokens[0].tokenHash, hashToken(second));

  const old = await app.confirm(first);
  assert.equal(old.status, 400);
  assert.deepEqual(old.body, { error: RESET_LINK_INVALID });
  assert.equal((await app.confirm(second)).status, 200);
});

test("another user's request leaves this user's link alone", async (t) => {
  const app = await setup(t);

  await app.requestReset("warehouse@example.test");
  await app.requestReset("admin@example.test");

  assert.equal((await app.confirm(app.tokenFor("warehouse@example.test"))).status, 200);
  assert.equal((await app.confirm(app.tokenFor("admin@example.test"))).status, 200);
});

test("a link works once", async (t) => {
  const app = await setup(t);
  await app.requestReset("warehouse@example.test");
  const token = app.tokenFor("warehouse@example.test");

  assert.equal((await app.confirm(token)).status, 200);

  const again = await app.confirm(token, "Another-Password-99");
  assert.equal(again.status, 400);
  assert.deepEqual(again.body, { error: RESET_LINK_INVALID });
  assert.equal((await app.login("warehouse@example.test", NEW_PASSWORD)).status, 200);
  assert.ok(app.resetTokens[0].usedAt instanceof Date);
});

test("a link expires after 30 minutes", async (t) => {
  const app = await setup(t);
  await app.requestReset("warehouse@example.test");
  await app.requestReset("admin@example.test");

  app.advance(30 * MINUTE - 1);
  assert.equal((await app.confirm(app.tokenFor("admin@example.test"))).status, 200, "still valid just before");

  app.advance(1);
  const expired = await app.confirm(app.tokenFor("warehouse@example.test"));
  assert.equal(expired.status, 400);
  assert.deepEqual(expired.body, { error: RESET_LINK_INVALID });
  assert.equal((await app.login("warehouse@example.test", PASSWORD)).status, 200, "password unchanged");
});

test("expired tokens are deleted when the next one is created", async (t) => {
  const app = await setup(t);
  await app.requestReset("warehouse@example.test");
  app.advance(31 * MINUTE);
  await app.requestReset("admin@example.test");

  assert.deepEqual(app.resetTokens.map((r) => r.userId), [2]);
});

test("invalid tokens all get the same 400 and change nothing", async (t) => {
  const app = await setup(t);
  await app.requestReset("warehouse@example.test");
  const real = app.tokenFor("warehouse@example.test");

  for (const token of [
    "not-a-token",
    "",
    "A".repeat(43),
    real.slice(0, 42),
    `${real}x`,
    hashToken(real),
  ]) {
    const response = await app.confirm(token);
    assert.equal(response.status, 400, token);
    assert.deepEqual(response.body, { error: RESET_LINK_INVALID }, token);
  }

  for (const token of [undefined, 42, null, [real]]) {
    const response = await app.confirm(token);
    assert.equal(response.status, 400, String(token));
  }

  assert.equal(app.resetTokens[0].usedAt, null);
  assert.equal((await app.confirm(real)).status, 200, "the real link still works");
});

test("the new password must be 12 to 1024 characters; a refused password leaves the link usable", async (t) => {
  const app = await setup(t);
  await app.requestReset("warehouse@example.test");
  const token = app.tokenFor("warehouse@example.test");

  const short = await app.confirm(token, "x".repeat(11));
  assert.equal(short.status, 400);
  assert.deepEqual(short.body, { error: "The new password must be at least 12 characters" });

  const long = await app.confirm(token, "x".repeat(1025));
  assert.equal(long.status, 400);
  assert.deepEqual(long.body, { error: "The new password must be at most 1024 characters" });

  for (const password of [123456789012, "", null]) {
    assert.equal((await app.confirm(token, password)).status, 400, String(password));
  }

  const missing = await request(app.port, "/auth/password-reset/confirm", { method: "POST", body: { token } });
  assert.equal(missing.status, 400);

  assert.equal(app.resetTokens[0].usedAt, null);
  assert.equal((await app.confirm(token, "x".repeat(12))).status, 200);
});

test("an account deactivated after the request can't use its link", async (t) => {
  const app = await setup(t);
  await app.requestReset("warehouse@example.test");
  app.users[0].active = false;

  const response = await app.confirm(app.tokenFor("warehouse@example.test"));
  assert.equal(response.status, 400);
  assert.deepEqual(response.body, { error: RESET_LINK_INVALID });
  assert.equal(app.users[0].passwordHash, warehouseHash);
});

test("a reset ends every existing session of that user, and only theirs", async (t) => {
  const app = await setup(t);
  const first = cookieFrom(await app.login("warehouse@example.test", PASSWORD))!;
  const second = cookieFrom(await app.login("warehouse@example.test", PASSWORD))!;
  const admin = cookieFrom(await app.login("admin@example.test", ADMIN_PASSWORD))!;

  await app.requestReset("warehouse@example.test");
  assert.equal((await app.confirm(app.tokenFor("warehouse@example.test"))).status, 200);

  for (const cookie of [first, second]) {
    assert.equal((await request(app.port, "/auth/me", { headers: { Cookie: cookie } })).status, 401);
  }
  assert.equal((await request(app.port, "/auth/me", { headers: { Cookie: admin } })).status, 200);
  assert.deepEqual(app.sessions.map((s) => s.userId), [2]);
});

test("a successful reset clears the email's failed-login lockout", async (t) => {
  // One proxy hop, so each request can come from its own client address and
  // only the email's limit is reached.
  const app = await setup(t, { config: loadAuthConfig({ TRUST_PROXY: "1" }) });
  const from = (n: number) => ({ "X-Forwarded-For": `10.0.0.${n}` });
  const login = (password: string, n: number) =>
    request(app.port, "/auth/login", {
      method: "POST",
      body: { email: "warehouse@example.test", password },
      headers: from(n),
    });

  for (let n = 1; n <= 10; n += 1) {
    assert.equal((await login("wrong-password", n)).status, 401);
  }
  assert.equal((await login(PASSWORD, 11)).status, 429, "the email is locked out");

  await app.requestReset("warehouse@example.test", from(12));
  assert.equal((await app.confirm(app.tokenFor("warehouse@example.test"), NEW_PASSWORD, from(12))).status, 200);

  assert.equal((await login(NEW_PASSWORD, 13)).status, 200);
});

test("requests are limited to 3 per email per 15 minutes, for unknown emails too", async (t) => {
  const app = await setup(t);

  for (const email of ["warehouse@example.test", "nobody@example.test"]) {
    for (let i = 0; i < 3; i += 1) {
      assert.equal((await app.requestReset(email)).status, 202, `${email} #${i + 1}`);
    }

    const blocked = await app.requestReset(email.toUpperCase());
    assert.equal(blocked.status, 429, email);
    assert.deepEqual(blocked.body, { error: "Too many password reset requests. Try again later." });
    assert.equal(blocked.headers["retry-after"], String(15 * 60));
  }

  assert.equal(app.mailer.sent.length, 3, "blocked requests send nothing");
  app.advance(15 * MINUTE);
  assert.equal((await app.requestReset("warehouse@example.test")).status, 202);
});

test("requests are limited to 20 per client address per 15 minutes", async (t) => {
  const app = await setup(t);

  for (let i = 0; i < 20; i += 1) {
    assert.equal((await app.requestReset(`user${i}@example.test`)).status, 202);
  }

  const blocked = await app.requestReset("warehouse@example.test");
  assert.equal(blocked.status, 429);
  assert.equal(app.mailer.sent.length, 0);
});

test("failed confirmations are limited to 10 per client address; a success doesn't count", async (t) => {
  const app = await setup(t);
  await app.requestReset("warehouse@example.test");
  const token = app.tokenFor("warehouse@example.test");

  for (let i = 0; i < 10; i += 1) {
    assert.equal((await app.confirm("B".repeat(43))).status, 400);
  }

  const blocked = await app.confirm(token);
  assert.equal(blocked.status, 429);
  assert.deepEqual(blocked.body, { error: "Too many password reset attempts. Try again later." });
  assert.ok(Number(blocked.headers["retry-after"]) > 0);

  app.advance(15 * MINUTE);
  assert.equal((await app.confirm(token)).status, 200, "the link survives the lockout");

  await app.requestReset("admin@example.test");
  for (let i = 0; i < 9; i += 1) {
    await app.confirm("C".repeat(43));
  }
  assert.equal((await app.confirm(app.tokenFor("admin@example.test"))).status, 200, "9 failures + success");
  assert.equal((await app.confirm("D".repeat(43))).status, 400, "the success was not counted");
});

test("reset limits are separate from the login limit", async (t) => {
  const app = await setup(t);

  for (let i = 0; i < 3; i += 1) {
    await app.requestReset("warehouse@example.test");
  }

  assert.equal((await app.login("warehouse@example.test", PASSWORD)).status, 200);
});

test("both endpoints refuse a foreign Origin (403) and non-JSON (415), with no-store", async (t) => {
  const app = await setup(t);
  await app.requestReset("admin@example.test");
  const token = app.tokenFor("admin@example.test");
  const sentBefore = app.mailer.sent.length;

  for (const [path, body] of [
    ["/auth/password-reset/request", { email: "warehouse@example.test" }],
    ["/auth/password-reset/confirm", { token, password: NEW_PASSWORD }],
  ] as const) {
    for (const origin of ["https://evil.example", "null"]) {
      const foreign = await request(app.port, path, { method: "POST", body, headers: { Origin: origin } });
      assert.equal(foreign.status, 403, `${path} ${origin}`);
      assert.deepEqual(foreign.body, { error: "Origin not allowed" });
      assert.equal(foreign.headers["cache-control"], "private, no-store");
    }

    for (const contentType of ["application/x-www-form-urlencoded", "text/plain"]) {
      const form = await request(app.port, path, {
        method: "POST",
        rawBody: "email=warehouse@example.test",
        headers: { "Content-Type": contentType },
      });
      assert.equal(form.status, 415, `${path} ${contentType}`);
      assert.equal(form.headers["cache-control"], "private, no-store");
    }

    const allowed = await request(app.port, path, { method: "POST", body, headers: { Origin: FRONTEND } });
    assert.ok([200, 202].includes(allowed.status), `${path} from the frontend: ${allowed.status}`);
    assert.equal(allowed.headers["cache-control"], "private, no-store");
  }

  await app.waitForPendingWork();
  assert.equal(app.mailer.sent.length, sentBefore + 2, "one reset email and one notice, nothing for refused requests");
});

test("the request endpoint wants a plausible email address", async (t) => {
  const app = await setup(t);

  for (const email of [undefined, 42, "", "   ", "no-at-sign", "a b@example.test", `${"a".repeat(250)}@example.test`]) {
    const response = await app.requestReset(email as string);
    assert.equal(response.status, 400, String(email));
    assert.deepEqual(response.body, { error: "A valid email address is required" });
  }

  assert.equal(app.mailer.sent.length, 0);
});

test("a failing mailer or store still gets the generic 202, and the log never contains the token", async (t) => {
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
  t.after(() => (console.error = originalError));

  let attemptedToken = "";
  const failingMailer: Mailer = {
    async send(message) {
      attemptedToken = message.text.match(/#token=([A-Za-z0-9_-]{43})/)?.[1] ?? "";
      throw Object.assign(new Error(`SMTP said no to ${message.text}`), { code: "EMAILFAIL" });
    },
  };
  const app = await setup(t, { mailer: failingMailer });

  const response = await app.requestReset("warehouse@example.test");
  assert.equal(response.status, 202);
  assert.deepEqual(response.body, { message: RESET_REQUEST_ACCEPTED });
  assert.ok(attemptedToken.length === 43);
  assert.deepEqual(errors, ["Password reset request failed (code EMAILFAIL)"]);
  assert.ok(!errors.join("\n").includes(attemptedToken));
});

test("in production the link points at the https frontend", async (t) => {
  const config = loadAuthConfig({ NODE_ENV: "production", FRONTEND_ORIGIN: "https://app.example.test" });
  const mailer = createMemoryMailer();
  const app = await setup(t, { config, mailer });

  await app.requestReset("warehouse@example.test");
  assert.match(mailer.sent[0].text, /^https:\/\/app\.example\.test\/reset-password#token=[A-Za-z0-9_-]{43}$/m);
});

test("login still behaves as before for unknown users", async (t) => {
  const app = await setup(t);
  const response = await app.login("nobody@example.test", PASSWORD);

  assert.equal(response.status, 401);
  assert.deepEqual(response.body, { error: LOGIN_FAILED_MESSAGE });
});

// --- Email disabled (MAIL_TRANSPORT=disabled) -------------------------------------

async function startApp(t: TestContext, memory: ReturnType<typeof createMemoryStore>, passwordResetByEmail: boolean) {
  const mailer = createMemoryMailer();
  const app = await startTestApp({ store: memory.store, config: developmentConfig, mailer, passwordResetByEmail });
  t.after(app.close);
  return { ...app, mailer };
}

test("availability says whether reset links can be emailed, and is never cached", async (t) => {
  for (const passwordResetByEmail of [true, false]) {
    const app = await startApp(t, createMemoryStore(testUsers()), passwordResetByEmail);
    const response = await request(app.port, "/auth/password-reset/availability");

    assert.equal(response.status, 200);
    assert.deepEqual(response.body, { available: passwordResetByEmail });
    assert.equal(response.headers["cache-control"], "private, no-store");
  }
});

test("with email disabled, every request gets the same 503 and no token, email or count", async (t) => {
  const memory = createMemoryStore(testUsers());
  const app = await startApp(t, memory, false);
  const replies: TestResponse[] = [];

  // More than the per-email (3) and per-address (20) limits: nothing is counted.
  for (let n = 0; n < 25; n += 1) {
    for (const email of ["warehouse@example.test", "nobody@example.test", "inactive@example.test", "not-an-email"]) {
      replies.push(await request(app.port, "/auth/password-reset/request", { method: "POST", body: { email } }));
    }
  }
  await app.waitForPendingWork();

  const comparable = (r: TestResponse) => {
    const { date: _date, ...headers } = r.headers;
    return { status: r.status, text: r.text, headers };
  };

  for (const reply of replies) {
    assert.deepEqual(comparable(reply), comparable(replies[0]));
  }

  assert.equal(replies[0].status, 503);
  assert.deepEqual(replies[0].body, { error: RESET_BY_EMAIL_UNAVAILABLE, available: false });
  assert.equal(replies[0].headers["cache-control"], "private, no-store");
  assert.equal(memory.resetTokens.length, 0);
  assert.equal(app.mailer.sent.length, 0);
});

test("with email disabled, a foreign Origin (403) and non-JSON (415) are still refused first", async (t) => {
  const app = await startApp(t, createMemoryStore(testUsers()), false);
  const path = "/auth/password-reset/request";

  const foreign = await request(app.port, path, {
    method: "POST",
    body: { email: "warehouse@example.test" },
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(foreign.status, 403);

  const form = await request(app.port, path, {
    method: "POST",
    rawBody: "email=warehouse@example.test",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
  assert.equal(form.status, 415);
});

test("a link emailed before email was disabled can still be used", async (t) => {
  const memory = createMemoryStore(testUsers());
  const before = await startApp(t, memory, true);

  await request(before.port, "/auth/password-reset/request", {
    method: "POST",
    body: { email: "warehouse@example.test" },
  });
  await before.waitForPendingWork();
  const token = before.mailer.sent[0].text.match(/#token=([A-Za-z0-9_-]{43})$/m)?.[1];
  assert.ok(token);

  const after = await startApp(t, memory, false);
  const confirmed = await request(after.port, "/auth/password-reset/confirm", {
    method: "POST",
    body: { token, password: NEW_PASSWORD },
  });

  assert.equal(confirmed.status, 200, confirmed.text);
  assert.ok(await verifyPassword(memory.users[0].passwordHash, NEW_PASSWORD));
});
