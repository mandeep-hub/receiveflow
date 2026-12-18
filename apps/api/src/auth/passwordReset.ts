// Password recovery by email, for ADMIN and WAREHOUSE accounts alike.
//
// POST /auth/password-reset/request { email }
//   Always answers 202 with the same body, whether the email belongs to an
//   active account, an inactive one or none. The lookup, the new token and the
//   email happen after the reply, so its timing doesn't depend on the account
//   either. For an active account it stores the SHA-256 of a new random token
//   (valid for 30 minutes), deletes that user's earlier unused tokens and emails
//   a link to the frontend. Limited per email and per client address.
//
// POST /auth/password-reset/confirm { token, password }
//   For an unused, unexpired token of an active account: in one transaction,
//   marks the token used, sets the new Argon2id hash, ends all the user's
//   sessions and deletes their other reset tokens. Does not log in. Every
//   unusable token gets the same 400. Failures are limited per client address.
//
// Both refuse other Origins (403) and non-JSON bodies (415), like login. The
// raw token appears only in the emailed link: never in a response, the
// database or a log line written here.
//
// GET /auth/password-reset/availability
//   { available: boolean }: whether reset links can be emailed at all. When
//   email is unavailable (MAIL_TRANSPORT=disabled), the request endpoint
//   answers every request with the same 503 and creates no token, so users are
//   told to contact an administrator instead of waiting for an email that
//   never comes. Links issued earlier can still be confirmed.
import type { Request, Response, Router } from "express";
import type { AuthConfig } from "./config.js";
import type { Mailer } from "../mail/index.js";
import { hashPassword, MAX_PASSWORD_LENGTH, MIN_PASSWORD_LENGTH } from "./password.js";
import { passwordChangedEmail, passwordResetEmail, passwordResetLink } from "./passwordResetEmails.js";
import { createLoginRateLimiter, type LoginRateLimiter } from "./rateLimit.js";
import { generateToken, hashToken, TOKEN_PATTERN } from "./tokens.js";
import type { AuthStore } from "./types.js";

// Same limit and normalization as POST /auth/login.
const MAX_EMAIL_LENGTH = 254;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_STORED_IP_LENGTH = 64;

export const RESET_REQUEST_ACCEPTED =
  "If an active account uses this email address, a password reset link has been sent to it.";
export const RESET_LINK_INVALID = "This password reset link is invalid or has expired. Please request a new one.";
export const RESET_COMPLETED = "Your password has been reset. Log in with your new password.";
export const RESET_BY_EMAIL_UNAVAILABLE =
  "Password reset by email is not available. Contact your ReceiveFlow administrator to reset your password.";

export type PasswordResetLimiters = {
  requestPerEmail: LoginRateLimiter;
  requestPerIp: LoginRateLimiter;
  confirmPerIp: LoginRateLimiter;
};

export function createPasswordResetLimiters(config: AuthConfig, now: () => number): PasswordResetLimiters {
  return {
    requestPerEmail: createLoginRateLimiter({
      maxFailures: config.passwordResetRequestsPerEmail,
      windowMs: config.passwordResetRequestWindowMs,
      now,
    }),
    requestPerIp: createLoginRateLimiter({
      maxFailures: config.passwordResetRequestsPerIp,
      windowMs: config.passwordResetRequestWindowMs,
      now,
    }),
    confirmPerIp: createLoginRateLimiter({
      maxFailures: config.passwordResetConfirmMaxFailures,
      windowMs: config.passwordResetConfirmWindowMs,
      now,
    }),
  };
}

// " (code P2002)" for a short error code, otherwise nothing. Errors are never
// logged whole here: a database error can echo the values of the query.
function errorCode(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Za-z0-9_]{1,32}$/.test(code) ? ` (code ${code})` : "";
}

export function addPasswordResetRoutes(
  router: Router,
  options: {
    store: AuthStore;
    config: AuthConfig;
    mailer: Mailer;
    now: () => number;
    limiters: PasswordResetLimiters;
    // False when no email can be delivered; see the availability route.
    emailAvailable: boolean;
    originAllowed: (req: Request) => boolean;
    noStore: (res: Response) => void;
    // Called with the normalized email after a successful reset.
    onPasswordReset: (email: string) => void;
  },
) {
  const { store, config, mailer, now, limiters, emailAvailable, originAllowed, noStore, onPasswordReset } =
    options;
  const pending = new Set<Promise<void>>();

  // Work that continues after the reply. It never rejects.
  function runInBackground(task: () => Promise<void>, failureMessage: string) {
    const promise = task().catch((error: unknown) => {
      console.error(`${failureMessage}${errorCode(error)}`);
    });
    pending.add(promise);
    void promise.finally(() => pending.delete(promise));
  }

  // Refuses the request unless it comes from the frontend (or a non-browser
  // client) with a JSON body. Answers and returns false when refused.
  function acceptRequest(req: Request, res: Response) {
    noStore(res);

    if (!originAllowed(req)) {
      res.status(403).json({ error: "Origin not allowed" });
      return false;
    }

    if (!req.is("application/json")) {
      res.status(415).json({ error: "Content-Type must be application/json" });
      return false;
    }

    return true;
  }

  function tooMany(res: Response, retryAfterSeconds: number, error: string) {
    res.setHeader("Retry-After", String(retryAfterSeconds));
    return res.status(429).json({ error });
  }

  async function sendResetLink(email: string, requestIp: string | null) {
    const user = await store.findUserByEmail(email);

    if (!user || !user.active) {
      return;
    }

    const token = generateToken();
    const time = now();

    await store.replacePasswordResetToken(
      {
        userId: user.id,
        tokenHash: hashToken(token),
        expiresAt: new Date(time + config.passwordResetTtlSeconds * 1000),
        requestIp,
      },
      new Date(time),
    );

    await mailer.send(
      passwordResetEmail({
        to: user.email,
        link: passwordResetLink(config.frontendOrigin, token),
        ttlMinutes: Math.round(config.passwordResetTtlSeconds / 60),
      }),
    );
  }

  router.get("/auth/password-reset/availability", (_req, res) => {
    noStore(res);
    res.json({ available: emailAvailable });
  });

  router.post("/auth/password-reset/request", (req, res) => {
    if (!acceptRequest(req, res)) {
      return;
    }

    // The same reply for every email, before any lookup, so it says nothing
    // about which accounts exist. Nothing is counted or stored.
    if (!emailAvailable) {
      return res.status(503).json({ error: RESET_BY_EMAIL_UNAVAILABLE, available: false });
    }

    const { email } = (req.body ?? {}) as { email?: unknown };
    const normalizedEmail = typeof email === "string" ? email.trim().toLowerCase() : "";

    if (
      typeof email !== "string" ||
      email.length > MAX_EMAIL_LENGTH ||
      !EMAIL_PATTERN.test(normalizedEmail)
    ) {
      return res.status(400).json({ error: "A valid email address is required" });
    }

    // Every request counts, whether or not the account exists, so the limit
    // says nothing about which emails are registered.
    const ipKey = `ip:${req.ip ?? "unknown"}`;
    const emailKey = `email:${normalizedEmail}`;
    const blocked = [limiters.requestPerIp.check(ipKey), limiters.requestPerEmail.check(emailKey)].find(
      (result) => result.blocked,
    );

    if (blocked) {
      return tooMany(res, blocked.retryAfterSeconds, "Too many password reset requests. Try again later.");
    }

    limiters.requestPerIp.recordAttempt(ipKey);
    limiters.requestPerEmail.recordAttempt(emailKey);

    const requestIp = req.ip ? req.ip.slice(0, MAX_STORED_IP_LENGTH) : null;
    runInBackground(() => sendResetLink(normalizedEmail, requestIp), "Password reset request failed");

    return res.status(202).json({ message: RESET_REQUEST_ACCEPTED });
  });

  router.post("/auth/password-reset/confirm", async (req, res) => {
    if (!acceptRequest(req, res)) {
      return;
    }

    const { token, password } = (req.body ?? {}) as { token?: unknown; password?: unknown };

    if (typeof token !== "string" || typeof password !== "string") {
      return res.status(400).json({ error: "A reset token and a new password are required" });
    }

    if (password.length < MIN_PASSWORD_LENGTH) {
      return res
        .status(400)
        .json({ error: `The new password must be at least ${MIN_PASSWORD_LENGTH} characters` });
    }

    if (password.length > MAX_PASSWORD_LENGTH) {
      return res
        .status(400)
        .json({ error: `The new password must be at most ${MAX_PASSWORD_LENGTH} characters` });
    }

    const ipKey = `ip:${req.ip ?? "unknown"}`;
    const blocked = limiters.confirmPerIp.check(ipKey);

    if (blocked.blocked) {
      return tooMany(res, blocked.retryAfterSeconds, "Too many password reset attempts. Try again later.");
    }

    // Counted before the first await (see rateLimit.ts); released on success.
    limiters.confirmPerIp.recordAttempt(ipKey);

    if (!TOKEN_PATTERN.test(token)) {
      return res.status(400).json({ error: RESET_LINK_INVALID });
    }

    try {
      const found = await store.findPasswordResetToken(hashToken(token));

      if (
        !found ||
        found.token.usedAt !== null ||
        found.token.expiresAt.getTime() <= now() ||
        !found.user.active
      ) {
        return res.status(400).json({ error: RESET_LINK_INVALID });
      }

      const passwordHash = await hashPassword(password);
      // Checked again inside the transaction: the token may have been used,
      // or the user deactivated, while the password was being hashed.
      const completed = await store.completePasswordReset({
        tokenId: found.token.id,
        userId: found.user.id,
        passwordHash,
        now: new Date(now()),
      });

      if (!completed) {
        return res.status(400).json({ error: RESET_LINK_INVALID });
      }

      limiters.confirmPerIp.release(ipKey);
      onPasswordReset(found.user.email);
      runInBackground(
        () => mailer.send(passwordChangedEmail({ to: found.user.email })),
        "Password changed notice failed",
      );

      return res.json({ message: RESET_COMPLETED });
    } catch (error) {
      // A server failure says nothing about the token.
      limiters.confirmPerIp.release(ipKey);
      console.error(`Password reset failed${errorCode(error)}`);
      return res.status(500).json({ error: "Password reset failed" });
    }
  });

  // Resolves once every reset email started so far has been handled. For tests
  // and an orderly shutdown.
  async function waitForPendingWork() {
    while (pending.size > 0) {
      await Promise.all([...pending]);
    }
  }

  return { waitForPendingWork };
}
