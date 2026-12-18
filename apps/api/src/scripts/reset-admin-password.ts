// Resets the password of an existing ADMIN user in receiveflow_test, interactively:
//
//   DATABASE_URL=<test database URL> yarn --cwd apps/api reset-admin-password
//
// It refuses to connect unless DATABASE_URL names receiveflow_test on a local
// host, and it confirms current_database() on the real connection in read-only
// checks and again in the transaction that makes the change. That transaction
// updates only this account's password and deletes only this account's
// sessions; the account is never created, deleted or otherwise changed.
//
// It must run in an interactive terminal, so a password can never be piped in,
// passed as an argument or left in shell history. The password and its hash
// are never printed. Messages contain no database credentials.
import "dotenv/config";
import type { Prisma } from "../generated/prisma/client.js";
import { hashPassword, MAX_PASSWORD_LENGTH } from "../auth/password.js";

const TEST_DATABASE_NAME = "receiveflow_test";
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
// Query parameters that could connect somewhere other than the host and
// database named in the URL itself (same list as test/guard.ts).
const FORBIDDEN_QUERY_PARAMETERS = ["database", "dbname", "host", "hostaddr", "port"];

const MIN_PASSWORD_LENGTH = 12;
// Same limit and normalization as POST /auth/login (src/auth/index.ts).
const MAX_EMAIL_LENGTH = 254;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

class Stop extends Error {}

function normalizeEmail(email: string) {
  return email.trim().toLowerCase();
}

// Reads one line from the terminal in raw mode. With hidden = true nothing is
// echoed. Enter finishes; Backspace deletes; Ctrl+C (or Ctrl+D on an empty
// line) cancels; other control keys and escape sequences are ignored.
function prompt(question: string, hidden = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    const output = process.stdout;
    let value = "";

    const finish = (error?: Error) => {
      input.off("data", onData);
      input.setRawMode(false);
      input.pause();
      output.write("\n");

      if (error) {
        reject(error);
      } else {
        resolve(value);
      }
    };

    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n") {
          finish();
          return;
        }

        if (char === "\u0003" || (char === "\u0004" && value === "")) {
          finish(new Stop("cancelled"));
          return;
        }

        // Escape sequences (arrow keys and so on): ignore the rest of this input.
        if (char === "\u001b") {
          return;
        }

        if (char === "\u007f" || char === "\b") {
          if (value.length > 0) {
            value = Array.from(value).slice(0, -1).join("");
            if (!hidden) output.write("\b \b");
          }
          continue;
        }

        if (char < " ") {
          continue;
        }

        value += char;
        if (!hidden) output.write(char);
      }
    };

    output.write(question);
    input.setEncoding("utf8");
    input.setRawMode(true);
    input.resume();
    input.on("data", onData);
  });
}

// Runs before Prisma is imported, so a wrong target is never connected to.
// Returns the host and port only: never the user name or password.
function assertLocalTestDatabaseUrl(databaseUrl: string) {
  let url: URL;

  try {
    url = new URL(databaseUrl);
  } catch {
    throw new Stop("DATABASE_URL is not a valid URL");
  }

  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") {
    throw new Stop("DATABASE_URL must be a postgresql:// URL");
  }

  for (const key of url.searchParams.keys()) {
    if (FORBIDDEN_QUERY_PARAMETERS.includes(key.toLowerCase())) {
      throw new Stop("DATABASE_URL must not use query parameters that change the host, port or database");
    }
  }

  if (!LOCAL_HOSTS.includes(url.hostname.toLowerCase())) {
    throw new Stop("DATABASE_URL must use a local host");
  }

  // Compare the raw path, so encoded or decorated names are rejected too.
  if (url.pathname.slice(1) !== TEST_DATABASE_NAME) {
    throw new Stop(`DATABASE_URL must target ${TEST_DATABASE_NAME}`);
  }

  return { host: url.hostname, port: url.port || "5432" };
}

async function assertConnectedToTestDatabase(tx: Prisma.TransactionClient) {
  const rows = await tx.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;

  if (rows[0]?.db !== TEST_DATABASE_NAME) {
    throw new Stop(`the connected database is not ${TEST_DATABASE_NAME}; nothing was changed`);
  }
}

function errorCode(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z0-9_]{1,32}$/.test(code) ? code : undefined;
}

async function main() {
  if (process.argv.length > 2) {
    throw new Stop("this script takes no arguments; it asks for everything it needs");
  }

  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Stop("run this script in an interactive terminal (input cannot be piped in)");
  }

  const databaseUrl = process.env.DATABASE_URL;

  if (!databaseUrl) {
    throw new Stop("DATABASE_URL is not set");
  }

  const target = assertLocalTestDatabaseUrl(databaseUrl);
  const { default: prisma } = await import("../lib/prisma.js");

  // Every check before the change runs in its own read-only transaction.
  const readOnly = <T>(check: (tx: Prisma.TransactionClient) => Promise<T>) =>
    prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await assertConnectedToTestDatabase(tx);
      return check(tx);
    });

  try {
    // 1. Confirm the target database before asking for anything.
    try {
      await readOnly(async () => {});
    } catch (error) {
      if (error instanceof Stop) {
        throw error;
      }

      const code = errorCode(error);
      throw new Stop(`could not verify the database${code ? ` (code ${code})` : ""}`);
    }

    console.log(`Target database: ${TEST_DATABASE_NAME} on ${target.host}:${target.port}`);
    const confirmation = await prompt("Type the database name to confirm: ");

    if (confirmation !== TEST_DATABASE_NAME) {
      throw new Stop("the database name was not confirmed; nothing was changed");
    }

    // 2. Email: normalized like login, and it must belong to an existing ADMIN.
    const email = normalizeEmail(await prompt("Admin email: "));

    if (email.length === 0 || email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email)) {
      throw new Stop("that is not a valid email address");
    }

    const user = await readOnly((tx) =>
      tx.user.findUnique({ where: { email }, select: { id: true, email: true, role: true } }),
    );

    if (!user || user.role !== "ADMIN") {
      throw new Stop("no ADMIN account has this email; nothing was changed");
    }

    // 3. New password, twice, never shown.
    const password = await prompt(`New password (at least ${MIN_PASSWORD_LENGTH} characters): `, true);

    if (password.length < MIN_PASSWORD_LENGTH) {
      throw new Stop(`the password must be at least ${MIN_PASSWORD_LENGTH} characters`);
    }

    if (password.length > MAX_PASSWORD_LENGTH) {
      throw new Stop(`the password must be at most ${MAX_PASSWORD_LENGTH} characters`);
    }

    if ((await prompt("Repeat the new password: ", true)) !== password) {
      throw new Stop("the passwords do not match; nothing was changed");
    }

    // 4. Update the password and end this account's sessions, together or not at all.
    const passwordHash = await hashPassword(password);

    try {
      await prisma.$transaction(async (tx) => {
        await assertConnectedToTestDatabase(tx);

        const updated = await tx.user.updateMany({
          where: { id: user.id, email: user.email, role: "ADMIN" },
          data: { passwordHash },
        });

        if (updated.count !== 1) {
          throw new Stop("the ADMIN account changed during the reset; nothing was changed");
        }

        await tx.session.deleteMany({ where: { userId: user.id } });
      });
    } catch (error) {
      if (error instanceof Stop) {
        throw error;
      }

      const code = errorCode(error);
      throw new Stop(`the password could not be reset${code ? ` (code ${code})` : ""}`);
    }

    console.log(`Password reset for ${user.role} user ${user.email} in ${TEST_DATABASE_NAME}.`);
    console.log("Existing sessions for this account were signed out.");
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}

main().catch((error) => {
  if (error instanceof Stop) {
    console.error(`[reset-admin-password] STOP: ${error.message}`);
  } else {
    const code = errorCode(error);
    console.error(`[reset-admin-password] STOP: unexpected error${code ? ` (code ${code})` : ""}`);
  }

  process.exitCode = 1;
});
