// The password reset API calls. `send` is apiFetch in the app
// (src/api/passwordReset.ts); tests pass their own. These endpoints need no
// session, and a 401 from /auth/* never ends one (see src/api/client.ts).
import { RESET_LINK_UNUSABLE } from "./passwordResetRules.ts";

type Send = (path: string, init?: RequestInit) => Promise<Response>;

const UNREACHABLE = "The server could not be reached. Please try again.";

export type ResetConfirmResult =
  | { ok: true }
  // The link can't be used: invalid, expired or already used.
  | { ok: false; linkUnusable: true; message: string }
  | { ok: false; linkUnusable: false; message: string };

// A failed reset-link request, with a message that can be shown as is.
export class PasswordResetRequestError extends Error {}

function postJson(send: Send, path: string, body: unknown) {
  return send(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function errorMessage(response: Response): Promise<string | null> {
  const body: unknown = await response.json().catch(() => null);
  const message = (body as { error?: unknown } | null)?.error;

  return typeof message === "string" ? message : null;
}

export function createPasswordResetApi(send: Send) {
  // Resolves when the API accepted the request. What happens next (and
  // whether the account exists) is never reported back.
  async function requestReset(email: string): Promise<void> {
    let response: Response;

    try {
      response = await postJson(send, "/auth/password-reset/request", { email: email.trim() });
    } catch {
      throw new PasswordResetRequestError(UNREACHABLE);
    }

    if (response.ok) {
      return;
    }

    const message = await errorMessage(response);

    if (response.status === 400 || response.status === 429) {
      throw new PasswordResetRequestError(message ?? "The request was refused. Please try again.");
    }

    throw new PasswordResetRequestError("Sending the reset link failed. Please try again.");
  }

  async function confirmReset(token: string, password: string): Promise<ResetConfirmResult> {
    let response: Response;

    try {
      response = await postJson(send, "/auth/password-reset/confirm", { token, password });
    } catch {
      return { ok: false, linkUnusable: false, message: UNREACHABLE };
    }

    if (response.ok) {
      return { ok: true };
    }

    const message = await errorMessage(response);

    // The API answers every unusable token with one 400 message. Our own
    // wording is shown instead of the server's.
    if (response.status === 400 && message !== null && /invalid or has expired/i.test(message)) {
      return { ok: false, linkUnusable: true, message: RESET_LINK_UNUSABLE };
    }

    // Password rules (400) and too many attempts (429) are worth showing, but
    // never anything that could contain the token.
    if ((response.status === 400 || response.status === 429) && message !== null && !message.includes(token)) {
      return { ok: false, linkUnusable: false, message };
    }

    return { ok: false, linkUnusable: false, message: "Changing the password failed. Please try again." };
  }

  return { requestReset, confirmReset };
}
