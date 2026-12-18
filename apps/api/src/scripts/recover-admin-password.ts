// Sets a new password for an existing, active ADMIN account, interactively.
// For when no administrator can log in and reset links can't be emailed
// (MAIL_TRANSPORT=disabled). Works on any database, production included:
//
//   yarn --cwd apps/api recover-admin-password                  # development
//   docker compose -f docker-compose.production.yml --env-file .env.production \
//     exec api node dist/scripts/recover-admin-password.js      # production
//
// It uses the same database settings as the API (DATABASE_URL, from the
// environment or apps/api/.env). Before anything else it shows which database
// it is connected to and asks you to type that database's name to confirm.
// It changes only that account's password, ends all of its sessions and
// cancels its outstanding reset links, together or not at all. Accounts are
// never created, deleted, activated or given another role.
//
// It must run in an interactive terminal, so a password can never be piped in,
// passed as an argument or left in shell history. The password and its hash
// are never printed. Messages contain no database credentials.
import "dotenv/config";
import { MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "../auth/password.js";
import { assertInteractiveTerminal, describeTarget, errorCode, prompt, Stop } from "./terminal.js";

const LOGIN_WINDOW_MINUTES = 15;

async function main() {
  if (process.argv.length > 2) {
    throw new Stop("this script takes no arguments; it asks for everything it needs");
  }

  assertInteractiveTerminal();

  const databaseUrl = process.env.DATABASE_URL;

  if (!databaseUrl) {
    throw new Stop("DATABASE_URL is not set");
  }

  const target = describeTarget(databaseUrl);
  // Loaded only after the checks above, so a refused run never connects.
  const { default: prisma } = await import("../lib/prisma.js");
  const { findRecoverableAdmin, recoverAdminPassword } = await import("../auth/adminRecovery.js");
  const { UserAdminError } = await import("../auth/userAdmin.js");

  const refuse = (error: unknown, failure: string): never => {
    if (error instanceof Stop) {
      throw error;
    }

    if (error instanceof UserAdminError) {
      throw new Stop(error.message);
    }

    const code = errorCode(error);
    throw new Stop(`${failure}${code ? ` (code ${code})` : ""}`);
  };

  try {
    // 1. Confirm the target database before asking for anything else.
    let connectedDatabase = "";

    try {
      const rows = await prisma.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
      connectedDatabase = rows[0]?.db ?? "";
    } catch (error) {
      refuse(error, "could not connect to the database");
    }

    if (!connectedDatabase || connectedDatabase !== target.database) {
      throw new Stop("the connected database does not match the database named in DATABASE_URL");
    }

    console.log(`Target database: ${connectedDatabase} on ${target.host}:${target.port}`);

    if ((await prompt("Type the database name to confirm: ")) !== connectedDatabase) {
      throw new Stop("the database name was not confirmed; nothing was changed");
    }

    // 2. The account: it must be an existing, active ADMIN.
    const email = await prompt("Admin email: ");

    try {
      await findRecoverableAdmin(prisma, email);
    } catch (error) {
      refuse(error, "the account could not be checked");
    }

    // 3. New password, twice, never shown.
    const password = await prompt(`New password (${MIN_PASSWORD_LENGTH} to ${MAX_PASSWORD_LENGTH} characters): `, true);

    if (password.length < MIN_PASSWORD_LENGTH) {
      throw new Stop(`the password must be at least ${MIN_PASSWORD_LENGTH} characters; nothing was changed`);
    }

    if (password.length > MAX_PASSWORD_LENGTH) {
      throw new Stop(`the password must be at most ${MAX_PASSWORD_LENGTH} characters; nothing was changed`);
    }

    if ((await prompt("Repeat the new password: ", true)) !== password) {
      throw new Stop("the passwords do not match; nothing was changed");
    }

    // 4. Change the password, end the sessions and cancel reset links together.
    let result: Awaited<ReturnType<typeof recoverAdminPassword>> | undefined;

    try {
      result = await recoverAdminPassword(prisma, { email, password });
    } catch (error) {
      refuse(error, "the password could not be changed; nothing was changed");
    }

    console.log(`New password set for ADMIN user ${result!.email} in ${connectedDatabase}.`);
    console.log(
      `Signed out ${result!.sessionsEnded} session(s) and cancelled ${result!.resetLinksCancelled} reset link(s).`,
    );
    console.log(
      `If this account was locked after failed logins, wait up to ${LOGIN_WINDOW_MINUTES} minutes or restart the API.`,
    );
  } finally {
    await prisma.$disconnect().catch(() => {});
  }
}

main().catch((error) => {
  if (error instanceof Stop) {
    console.error(`[recover-admin-password] STOP: ${error.message}`);
  } else {
    const code = errorCode(error);
    console.error(`[recover-admin-password] STOP: unexpected error${code ? ` (code ${code})` : ""}`);
  }

  process.exitCode = 1;
});
