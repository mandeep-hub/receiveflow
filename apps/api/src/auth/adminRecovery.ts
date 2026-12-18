// Password recovery for an ADMIN account, for when no administrator can log in
// and reset links can't be emailed. Used only by the recover-admin-password
// command (src/scripts/recover-admin-password.ts), run by whoever operates the
// server; no API route can reach it. WAREHOUSE users are reset by an ADMIN in
// the app or with manage-users (src/auth/userAdmin.ts).
//
// The password change, the end of the account's sessions and the cancelling of
// its outstanding reset links happen together or not at all. The caller passes
// in the Prisma client, so this file doesn't choose a database.
import type { PrismaClient } from "../generated/prisma/client.js";
import { hashPassword } from "./password.js";
import { assertValidPassword, normalizeEmail, UserAdminError } from "./userAdmin.js";

// The active ADMIN with this email, or a refusal. The same message for an
// unknown email and a WAREHOUSE one: this command only ever changes ADMINs.
export async function findRecoverableAdmin(db: PrismaClient, email: string) {
  // Checked before the database is touched.
  const normalized = normalizeEmail(email);
  const user = await db.user.findUnique({
    where: { email: normalized },
    select: { id: true, email: true, role: true, active: true },
  });

  if (!user || user.role !== "ADMIN") {
    throw new UserAdminError("no ADMIN account has this email; nothing was changed", "not-found");
  }

  if (!user.active) {
    throw new UserAdminError("this ADMIN account is deactivated; nothing was changed", "conflict");
  }

  return user;
}

export async function recoverAdminPassword(db: PrismaClient, input: { email: string; password: string }) {
  assertValidPassword(input.password);

  const user = await findRecoverableAdmin(db, input.email);
  const passwordHash = await hashPassword(input.password);

  return db.$transaction(async (tx) => {
    // Conditional, so an account changed since the lookup is left alone.
    const updated = await tx.user.updateMany({
      where: { id: user.id, role: "ADMIN", active: true },
      data: { passwordHash },
    });

    if (updated.count !== 1) {
      throw new UserAdminError("the ADMIN account changed during the reset; nothing was changed", "conflict");
    }

    const sessions = await tx.session.deleteMany({ where: { userId: user.id } });
    const resetLinks = await tx.passwordResetToken.deleteMany({ where: { userId: user.id } });

    return { email: user.email, sessionsEnded: sessions.count, resetLinksCancelled: resetLinks.count };
  });
}
