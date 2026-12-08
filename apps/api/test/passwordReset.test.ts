// Password recovery against the real app and the Prisma store, on
// receiveflow_test only (same guard, helper and app checks as auth.test.ts).
// Emails go to the in-memory mailer (MAIL_TRANSPORT=memory). Test users are
// tagged with this run's tag and removed, with their sessions and reset
// tokens, by exact id.
//
// The app's limiters live for the whole file: every request here comes from
// 127.0.0.1, so the file stays under 20 reset requests and 10 failed
// confirmations.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { verifyPassword } from "../src/auth/password.ts";
import { generateToken, hashToken } from "../src/auth/tokens.ts";
import type { MemoryMailer } from "../src/mail/index.ts";
import { disconnectTestDatabase, getTestDatabase } from "./db.ts";
import {
  authHeaders,
  cleanupTrackedRecords,
  createTestUser,
  createTracker,
  loginAs,
  randomTestPassword,
  type TestDatabase,
} from "./fixtures.ts";

const TEST_DATABASE_NAME = "receiveflow_test";
const MINUTE = 60 * 1000;
const INVALID_LINK = /invalid or has expired/;

// Read by src/app.ts when it is imported below.
process.env.MAIL_TRANSPORT = "memory";

const tracker = createTracker();

let db: TestDatabase | undefined;
let appPrisma: { $disconnect(): Promise<void> } | undefined;
let server: Server | undefined;
let baseUrl = "";
let mailer: MemoryMailer;
let waitForPendingAuthWork: () => Promise<void>;

type TestUser = { id: number; email: string; password: string };

async function call(path: string, body: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

  return { status: response.status, text: await response.text(), headers: response.headers };
}

async function requestReset(email: string) {
  const response = await call("/auth/password-reset/request", { email });
  await waitForPendingAuthWork();
  return response;
}

function confirm(token: string, password: string) {
  return call("/auth/password-reset/confirm", { token, password });
}

function emailsTo(email: string) {
  return mailer.sent.filter((message) => message.to === email);
}

function tokenFor(email: string) {
  const message = emailsTo(email).filter((m) => m.subject.startsWith("Reset")).at(-1);
  const token = message?.text.match(/\/reset-password#token=([A-Za-z0-9_-]{43})$/m)?.[1];
  assert.ok(token, `no reset link was emailed to ${email}`);
  return token;
}

function tokenRows(userId: number) {
  return db!.passwordResetToken.findMany({ where: { userId }, orderBy: { id: "asc" } });
}

async function newUser(label: string, options: { role?: "ADMIN" | "WAREHOUSE"; active?: boolean } = {}) {
  return createTestUser(db!, tracker, {
    label,
    role: options.role ?? "WAREHOUSE",
    password: randomTestPassword(),
    active: options.active,
  });
}

async function passwordHashOf(user: TestUser) {
  return (await db!.user.findUniqueOrThrow({ where: { id: user.id } })).passwordHash;
}

before(async () => {
  db = await getTestDatabase();

  const appModule = await import("../src/app.js");
  const { default: prisma } = await import("../src/lib/prisma.js");
  appPrisma = prisma;

  const appDatabase = await prisma.$queryRaw<{ current_database: string }[]>`
    SELECT current_database()
  `;
  if (appDatabase[0]?.current_database !== TEST_DATABASE_NAME) {
    throw new Error(`[password reset test] The app is not connected to "${TEST_DATABASE_NAME}"; stopping`);
  }

  assert.equal((appModule.mailer as Partial<MemoryMailer>).transport, "memory");
  mailer = appModule.mailer as MemoryMailer;
  waitForPendingAuthWork = appModule.waitForPendingAuthWork;

  server = appModule.default.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server!.once("listening", resolve).once("error", reject);
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  try {
    await waitForPendingAuthWork?.();

    if (db) {
      const result = await cleanupTrackedRecords(db, tracker);
      console.log(`[password reset test] cleanup: ${JSON.stringify(result)}`);
    }
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await appPrisma?.$disconnect();
    await disconnectTestDatabase();
  }
});

for (const role of ["ADMIN", "WAREHOUSE"] as const) {
  test(`${role}: full recovery stores only the hash, ends every session and accepts only the new password`, async () => {
    const user = await newUser(`reset-${role.toLowerCase()}`, { role });
    const sessions = [await loginAs(baseUrl, user), await loginAs(baseUrl, user)];
    assert.equal(await db!.session.count({ where: { userId: user.id } }), 2);

    const startedAt = Date.now();
    const requested = await requestReset(user.email);
    assert.equal(requested.status, 202);
    assert.equal(requested.headers.get("cache-control"), "private, no-store");

    const token = tokenFor(user.email);
    assert.ok(!requested.text.includes(token));

    const [row] = await tokenRows(user.id);
    assert.equal(row.tokenHash, hashToken(token));
    assert.notEqual(row.tokenHash, token);
    assert.equal(row.usedAt, null);
    assert.match(String(row.requestIp), /127\.0\.0\.1/);
    const lifetime = row.expiresAt.getTime() - startedAt;
    assert.ok(lifetime > 29 * MINUTE && lifetime <= 30 * MINUTE + 5000, `lifetime ${lifetime} ms`);

    const newPassword = randomTestPassword();
    const confirmed = await confirm(token, newPassword);
    assert.equal(confirmed.status, 200, confirmed.text);
    assert.equal(confirmed.headers.get("set-cookie"), null, "not logged in automatically");
    assert.ok(!confirmed.text.includes(token));

    // All of the user's sessions are gone, in the database and over HTTP.
    assert.equal(await db!.session.count({ where: { userId: user.id } }), 0);
    for (const session of sessions) {
      const me = await fetch(`${baseUrl}/auth/me`, { headers: authHeaders(session) });
      assert.equal(me.status, 401);
    }

    const [used] = await tokenRows(user.id);
    assert.ok(used.usedAt instanceof Date);

    const hash = await passwordHashOf(user);
    assert.match(hash, /^\$argon2id\$/);
    assert.ok(await verifyPassword(hash, newPassword));

    const oldLogin = await call("/auth/login", { email: user.email, password: user.password });
    assert.equal(oldLogin.status, 401);
    await loginAs(baseUrl, { email: user.email, password: newPassword });

    await waitForPendingAuthWork();
    assert.match(emailsTo(user.email).at(-1)!.subject, /password was changed/);
  });
}

test("known, unknown and inactive emails get the same 202; only the active account gets a token and email", async () => {
  const known = await newUser("same-known");
  const inactive = await newUser("same-inactive", { active: false });
  const unknown = `${tracker.tag.toLowerCase()}-nobody@example.invalid`;

  const replies = [];
  for (const email of [known.email, unknown, inactive.email]) {
    replies.push(await requestReset(email));
  }

  for (const reply of replies) {
    assert.equal(reply.status, 202);
    assert.equal(reply.text, replies[0].text);
  }

  assert.equal(emailsTo(known.email).length, 1);
  assert.equal(emailsTo(unknown).length, 0);
  assert.equal(emailsTo(inactive.email).length, 0);
  assert.equal((await tokenRows(known.id)).length, 1);
  assert.equal((await tokenRows(inactive.id)).length, 0);
});

test("a second request replaces the first link", async () => {
  const user = await newUser("reset-twice");

  await requestReset(user.email);
  const first = tokenFor(user.email);
  await requestReset(user.email);
  const second = tokenFor(user.email);

  const rows = await tokenRows(user.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tokenHash, hashToken(second));

  const old = await confirm(first, randomTestPassword());
  assert.equal(old.status, 400);
  assert.match(old.text, INVALID_LINK);
  assert.equal((await confirm(second, randomTestPassword())).status, 200);
});

test("a link can be used only once", async () => {
  const user = await newUser("reset-once");
  await requestReset(user.email);
  const token = tokenFor(user.email);
  const newPassword = randomTestPassword();

  assert.equal((await confirm(token, newPassword)).status, 200);
  const again = await confirm(token, randomTestPassword());
  assert.equal(again.status, 400);
  assert.match(again.text, INVALID_LINK);
  assert.ok(await verifyPassword(await passwordHashOf(user), newPassword));
});

test("two simultaneous confirmations with one link: exactly one succeeds", async () => {
  const user = await newUser("reset-race");
  await requestReset(user.email);
  const token = tokenFor(user.email);
  const passwords = [randomTestPassword(), randomTestPassword()];

  const results = await Promise.all(passwords.map((password) => confirm(token, password)));
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 400]);

  const winner = passwords[results.findIndex((r) => r.status === 200)];
  assert.ok(await verifyPassword(await passwordHashOf(user), winner));
});

test("an expired link is refused and changes nothing", async () => {
  const user = await newUser("reset-expired");
  await requestReset(user.email);
  const token = tokenFor(user.email);
  const hashBefore = await passwordHashOf(user);

  await db!.passwordResetToken.updateMany({
    where: { userId: user.id },
    data: { expiresAt: new Date(Date.now() - 1000) },
  });

  const response = await confirm(token, randomTestPassword());
  assert.equal(response.status, 400);
  assert.match(response.text, INVALID_LINK);
  assert.equal(await passwordHashOf(user), hashBefore);
  assert.equal((await tokenRows(user.id))[0].usedAt, null);
});

test("an unknown token is refused", async () => {
  const response = await confirm(generateToken(), randomTestPassword());

  assert.equal(response.status, 400);
  assert.match(response.text, INVALID_LINK);
});

test("a too-short password is refused and the link stays usable", async () => {
  const user = await newUser("reset-short");
  await requestReset(user.email);
  const token = tokenFor(user.email);

  const short = await confirm(token, "only-11-chr");
  assert.equal(short.status, 400);
  assert.match(short.text, /at least 12 characters/);
  assert.equal((await tokenRows(user.id))[0].usedAt, null);

  assert.equal((await confirm(token, randomTestPassword())).status, 200);
});

test("deactivating the account after the request makes its link useless", async () => {
  const user = await newUser("reset-deactivated");
  await requestReset(user.email);
  const token = tokenFor(user.email);
  const hashBefore = await passwordHashOf(user);

  await db!.user.update({ where: { id: user.id }, data: { active: false } });

  const response = await confirm(token, randomTestPassword());
  assert.equal(response.status, 400);
  assert.match(response.text, INVALID_LINK);
  assert.equal(await passwordHashOf(user), hashBefore);
  assert.equal((await tokenRows(user.id))[0].usedAt, null);
});

test("completing a reset deletes the user's other outstanding tokens, not other users'", async () => {
  const user = await newUser("reset-others");
  const bystander = await newUser("reset-bystander");
  await requestReset(user.email);
  const token = tokenFor(user.email);

  // A second outstanding token for the same user (as if two requests raced),
  // and one for another user.
  const extra = generateToken();
  const bystanderToken = generateToken();
  const expiresAt = new Date(Date.now() + 10 * MINUTE);
  await db!.passwordResetToken.create({ data: { userId: user.id, tokenHash: hashToken(extra), expiresAt } });
  await db!.passwordResetToken.create({
    data: { userId: bystander.id, tokenHash: hashToken(bystanderToken), expiresAt },
  });

  assert.equal((await confirm(token, randomTestPassword())).status, 200);

  const rows = await tokenRows(user.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].tokenHash, hashToken(token));
  assert.equal((await tokenRows(bystander.id)).length, 1);

  const extraResponse = await confirm(extra, randomTestPassword());
  assert.equal(extraResponse.status, 400);
});

test("requests for one email are limited to 3 per 15 minutes", async () => {
  const email = `${tracker.tag.toLowerCase()}-limited@example.invalid`;

  for (let i = 0; i < 3; i += 1) {
    assert.equal((await requestReset(email)).status, 202);
  }

  const blocked = await requestReset(email);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get("retry-after")) > 0);
});

test("foreign Origin and non-JSON requests are refused before any database work", async () => {
  const user = await newUser("reset-origin");

  const foreign = await call(
    "/auth/password-reset/request",
    { email: user.email },
    { Origin: "https://evil.example" },
  );
  assert.equal(foreign.status, 403);

  const form = await fetch(`${baseUrl}/auth/password-reset/request`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `email=${encodeURIComponent(user.email)}`,
  });
  assert.equal(form.status, 415);

  await waitForPendingAuthWork();
  assert.equal((await tokenRows(user.id)).length, 0);
  assert.equal(emailsTo(user.email).length, 0);
});
