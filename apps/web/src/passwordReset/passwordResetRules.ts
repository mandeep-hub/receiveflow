// Rules for the Forgot Password and Reset Password pages, kept free of React
// so they can be tested with Node's test runner.
//
// The reset token arrives in the URL fragment (#token=...), which browsers
// never send to a server. The Reset Password page reads it once, then removes
// it from the address bar. It is kept only in the page's memory: never in
// localStorage or sessionStorage, never logged and never shown.
import { passwordProblem } from "../users/userRules.ts";

export const LOGIN_PATH = "/login";
export const FORGOT_PASSWORD_PATH = "/forgot-password";
export const RESET_PASSWORD_PATH = "/reset-password";

// Same limit as the API.
const MAX_EMAIL_LENGTH = 254;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// The API's tokens: 32 random bytes, base64url encoded.
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

// Shown after every accepted request, whether or not the account exists.
export const RESET_REQUEST_SENT =
  "If an active account uses this email address, we have sent it a link to reset the password. The link expires in 30 minutes. Check your inbox and spam folder.";
// Shown instead of the form when the server can't send email
// (MAIL_TRANSPORT=disabled), so nobody waits for a link that never comes.
export const RESET_BY_EMAIL_UNAVAILABLE =
  "Password reset by email is not available. Contact your ReceiveFlow administrator to have your password reset.";
export const RESET_LINK_UNUSABLE =
  "This password reset link is invalid, has expired or has already been used. Please request a new one.";
export const RESET_LINK_MISSING =
  "This page needs the link from a password reset email. Open the link from the email again, or request a new one.";
export const RESET_DONE = "Your password has been changed. You can now log in with your new password.";

// A message explaining what is wrong with the email address, or null.
export function emailProblem(email: string) {
  const normalized = email.trim();

  if (normalized === "") {
    return "Enter your email address.";
  }

  if (normalized.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(normalized)) {
    return "Enter a valid email address, for example name@example.com.";
  }

  return null;
}

// Same rules as the API: 12 to 1024 characters, entered the same way twice.
export function newPasswordProblem(password: string, confirmation: string) {
  return passwordProblem(password, confirmation);
}

// The token from a URL fragment such as "#token=abc", or null when there is
// none or it can't be a real token.
export function readResetToken(hash: string): string | null {
  const token = new URLSearchParams(hash.replace(/^#/, "")).get("token");

  return token !== null && TOKEN_PATTERN.test(token) ? token : null;
}

type AddressBar = {
  location: Pick<Location, "pathname" | "search" | "hash">;
  history: Pick<History, "replaceState" | "state">;
};

// Replaces the current history entry with the same address minus the
// fragment, so the token leaves the address bar and the back/forward history.
export function removeTokenFromAddressBar({ location, history }: AddressBar) {
  if (location.hash === "") {
    return;
  }

  history.replaceState(history.state, "", `${location.pathname}${location.search}`);
}
