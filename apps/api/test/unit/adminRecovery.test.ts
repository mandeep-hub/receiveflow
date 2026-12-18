// ADMIN password recovery without a database: the account checks, what the
// transaction changes, and the command's refusals before it loads Prisma.
// DATABASE_URL is an unusable address on a closed local port, so nothing here
// can reach a database.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { findRecoverableAdmin, recoverAdminPassword } from "../../src/auth/adminRecovery.ts";
import { verifyPassword } from "../../src/auth/password.ts";
import { UserAdminError } from "../../src/auth/userAdmin.ts";

const API_ROOT = path.resolve(import.meta.dirname, "../..");
const UNUSABLE_DATABASE_URL = "postgresql://unused:unused@127.0.0.1:1/receiveflow_no_database";
const NEW_PASSWORD = "Recovered-Password-1";

type StoredUser = { id: number; email: string; role: "ADMIN" | "WAREHOUSE"; active: boolean };

const USERS: StoredUser[] = [
  { id: 1, email: "admin@example.test", role: "ADMIN", active: true },
  { id: 2, email: "worker@example.test", role: "WAREHOUSE", active: true },
  { id: 3, email: "old-admin@example.test", role: "ADMIN", active: false },
];

// Just enough of the Prisma client for adminRecovery.ts, recording every
// change. updatedCount stands in for an account changed since the lookup.
function fakeDatabase(options: { updatedCount?: number } = {}) {
  const calls: { model: string; operation: string; args: any }[] = [];
  const record = (model: string, operation: string, count: number) => async (args: any) => {
    calls.push({ model, operation, args });
    return { count };
  };

  const tx = {
    user: { updateMany: record("user", "updateMany", options.updatedCount ?? 1) },
    session: { deleteMany: record("session", "deleteMany", 2) },
    passwordResetToken: { deleteMany: record("passwordResetToken", "deleteMany", 1) },
  };

  const db = {
    user: {
      async findUnique(args: any) {
        calls.push({ model: "user", operation: "findUnique", args });
        return USERS.find((user) => user.email === args.where.email) ?? null;
      },
    },
    async $transaction(work: (client: typeof tx) => Promise<unknown>) {
      return work(tx);
    },
  };

  return { db: db as never, calls };
}

// Any database call fails the test.
const noDatabase = new Proxy({}, {
  get() {
    throw new Error("the database must not be used");
  },
}) as never;

test("only an existing, active ADMIN can be recovered; the email is normalized", async () => {
  const { db } = fakeDatabase();

  assert.deepEqual(await findRecoverableAdmin(db, "  Admin@Example.TEST "), USERS[0]);

  for (const [email, kind, message] of [
    ["nobody@example.test", "not-found", /no ADMIN account has this email/],
    ["worker@example.test", "not-found", /no ADMIN account has this email/],
    ["old-admin@example.test", "conflict", /deactivated/],
  ] as const) {
    await assert.rejects(
      findRecoverableAdmin(db, email),
      (error: unknown) => error instanceof UserAdminError && error.kind === kind && message.test(error.message),
      email,
    );
  }
});

test("invalid passwords and emails are refused before the database is used", async () => {
  for (const password of ["short", "x".repeat(1025)]) {
    await assert.rejects(recoverAdminPassword(noDatabase, { email: "admin@example.test", password }), UserAdminError);
  }

  await assert.rejects(recoverAdminPassword(noDatabase, { email: "not-an-email", password: NEW_PASSWORD }), UserAdminError);
});

test("recovery sets an Argon2id hash and ends only this account's sessions and reset links", async () => {
  const { db, calls } = fakeDatabase();

  const result = await recoverAdminPassword(db, { email: "admin@example.test", password: NEW_PASSWORD });

  assert.deepEqual(result, { email: "admin@example.test", sessionsEnded: 2, resetLinksCancelled: 1 });

  const changes = calls.filter((call) => call.operation !== "findUnique");
  assert.deepEqual(
    changes.map((call) => `${call.model}.${call.operation}`),
    ["user.updateMany", "session.deleteMany", "passwordResetToken.deleteMany"],
  );

  const [update, sessions, resetLinks] = changes;
  assert.deepEqual(update.args.where, { id: 1, role: "ADMIN", active: true });
  assert.deepEqual(Object.keys(update.args.data), ["passwordHash"], "nothing but the password changes");
  assert.match(update.args.data.passwordHash, /^\$argon2id\$/);
  assert.ok(await verifyPassword(update.args.data.passwordHash, NEW_PASSWORD));
  assert.ok(!update.args.data.passwordHash.includes(NEW_PASSWORD));
  assert.deepEqual(sessions.args, { where: { userId: 1 } });
  assert.deepEqual(resetLinks.args, { where: { userId: 1 } });
});

test("an account changed since the lookup is refused, and nothing else runs", async () => {
  const { db, calls } = fakeDatabase({ updatedCount: 0 });

  await assert.rejects(
    recoverAdminPassword(db, { email: "admin@example.test", password: NEW_PASSWORD }),
    (error: unknown) => error instanceof UserAdminError && /changed during the reset/.test(error.message),
  );
  assert.ok(!calls.some((call) => call.operation === "deleteMany"));
});

function runCommand(args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", "src/scripts/recover-admin-password.ts", ...args], {
    cwd: API_ROOT,
    encoding: "utf8",
    input: `${NEW_PASSWORD}\n`,
    env: { PATH: process.env.PATH, DATABASE_URL: UNUSABLE_DATABASE_URL },
  });
}

test("the command refuses arguments, so a password can't be passed as one", () => {
  for (const args of [["admin@example.test"], [NEW_PASSWORD]]) {
    const result = runCommand(args);

    assert.equal(result.status, 1);
    assert.match(result.stderr, /\[recover-admin-password\] STOP: this script takes no arguments/);
    assert.ok(!result.stdout.includes(NEW_PASSWORD) && !result.stderr.includes(NEW_PASSWORD));
  }
});

test("the command refuses piped input before connecting, so a password can't be piped in", () => {
  const result = runCommand([]);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /STOP: run this script in an interactive terminal/);
  assert.doesNotMatch(result.stdout + result.stderr, /Target database|could not connect/);
  assert.ok(!result.stdout.includes(NEW_PASSWORD) && !result.stderr.includes(NEW_PASSWORD));
});
