// The Prisma implementation of AuthStore: the only auth file that touches the
// database. It needs the Prisma client generated from the User and Session
// models in prisma/schema.prisma.
import prisma from "../lib/prisma.js";
import { isRole, type AuthStore, type AuthUser } from "./types.js";

function toAuthUser(user: {
  id: number;
  email: string;
  role: string;
  active: boolean;
  passwordHash: string;
}): AuthUser {
  if (!isRole(user.role)) {
    throw new Error(`Unknown user role for user ${user.id}`);
  }

  return {
    id: user.id,
    email: user.email,
    role: user.role,
    active: user.active,
    passwordHash: user.passwordHash,
  };
}

// Thrown inside the reset transaction to roll it back.
class ResetNoLongerValid extends Error {}

export const prismaAuthStore: AuthStore = {
  async findUserByEmail(email) {
    const user = await prisma.user.findUnique({ where: { email } });
    return user ? toAuthUser(user) : null;
  },

  async createSession(data) {
    await prisma.session.create({ data });
  },

  async findSession(tokenHash) {
    const session = await prisma.session.findUnique({
      where: { tokenHash },
      include: { user: true },
    });

    if (!session) {
      return null;
    }

    return {
      session: {
        id: session.id,
        userId: session.userId,
        tokenHash: session.tokenHash,
        csrfToken: session.csrfToken,
        expiresAt: session.expiresAt,
      },
      user: toAuthUser(session.user),
    };
  },

  async deleteSession(id) {
    // deleteMany: already gone (e.g. a parallel logout) is not an error.
    await prisma.session.deleteMany({ where: { id } });
  },

  async deleteExpiredSessions(now) {
    await prisma.session.deleteMany({ where: { expiresAt: { lte: now } } });
  },

  async replacePasswordResetToken(data, now) {
    await prisma.$transaction([
      prisma.passwordResetToken.deleteMany({ where: { expiresAt: { lte: now } } }),
      prisma.passwordResetToken.deleteMany({ where: { userId: data.userId, usedAt: null } }),
      prisma.passwordResetToken.create({ data }),
    ]);
  },

  async findPasswordResetToken(tokenHash) {
    const token = await prisma.passwordResetToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });

    if (!token) {
      return null;
    }

    return {
      token: {
        id: token.id,
        userId: token.userId,
        tokenHash: token.tokenHash,
        expiresAt: token.expiresAt,
        usedAt: token.usedAt,
      },
      user: toAuthUser(token.user),
    };
  },

  async completePasswordReset({ tokenId, userId, passwordHash, now }) {
    try {
      await prisma.$transaction(async (tx) => {
        // Conditional updates, so two requests with the same token (or a
        // deactivation in between) can't both succeed.
        const claimed = await tx.passwordResetToken.updateMany({
          where: { id: tokenId, userId, usedAt: null, expiresAt: { gt: now } },
          data: { usedAt: now },
        });

        if (claimed.count !== 1) {
          throw new ResetNoLongerValid();
        }

        const updated = await tx.user.updateMany({
          where: { id: userId, active: true },
          data: { passwordHash },
        });

        if (updated.count !== 1) {
          throw new ResetNoLongerValid();
        }

        await tx.session.deleteMany({ where: { userId } });
        await tx.passwordResetToken.deleteMany({ where: { userId, id: { not: tokenId } } });
      });

      return true;
    } catch (error) {
      if (error instanceof ResetNoLongerValid) {
        return false;
      }

      throw error;
    }
  },
};

