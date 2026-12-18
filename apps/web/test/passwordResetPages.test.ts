// The login, Forgot Password and Reset Password pages, rendered to HTML with
// react-dom/server inside a MemoryRouter. Effects don't run in this kind of
// render, so these tests check what each page shows and links to; the form
// logic is tested in passwordReset.test.ts. Pages are compiled the way Vite
// compiles them (see support/tsx-hooks.mjs).
import "./support/registerTsx.ts";
import { before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement, type ComponentType } from "react";

const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";

type Pages = {
  LoginPage: ComponentType;
  ForgotPasswordPage: ComponentType;
  ResetPasswordPage: ComponentType;
};

let pages: Pages;
let render: (page: ComponentType, path: string) => string;
let rules: typeof import("../src/passwordReset/passwordResetRules.ts");

before(async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { MemoryRouter } = await import("react-router-dom");
  const { AuthContext } = await import("../src/auth/authContext.ts");
  rules = await import("../src/passwordReset/passwordResetRules.ts");

  pages = {
    LoginPage: (await import("../src/pages/LoginPage.tsx")).default,
    ForgotPasswordPage: (await import("../src/pages/ForgotPasswordPage.tsx")).default,
    ResetPasswordPage: (await import("../src/pages/ResetPasswordPage.tsx")).default,
  };

  const anonymous = {
    state: { status: "anonymous" as const, notice: null },
    login: async () => {},
    logout: async () => {},
  };

  render = (page, path) =>
    renderToStaticMarkup(
      createElement(
        AuthContext.Provider,
        { value: anonymous },
        createElement(MemoryRouter, { initialEntries: [path] }, createElement(page)),
      ),
    );
});

// The reset page reads window.location.hash while rendering.
function withHash<T>(hash: string, run: () => T): T {
  const globals = globalThis as { window?: unknown };
  const previous = globals.window;
  globals.window = { location: { pathname: "/reset-password", search: "", hash } };

  try {
    return run();
  } finally {
    globals.window = previous;
  }
}

test("the login page links to Forgot Password below the password field, and still logs in", () => {
  const html = render(pages.LoginPage, "/login");

  assert.match(html, /<a [^>]*href="\/forgot-password"[^>]*>Forgot password\?<\/a>/);

  const passwordField = html.indexOf('id="login-password"');
  const forgotLink = html.indexOf('href="/forgot-password"');
  const submit = html.indexOf('type="submit"');
  assert.ok(passwordField > 0 && passwordField < forgotLink && forgotLink < submit, "link sits under the password field");

  // The existing login form is unchanged.
  assert.match(html, /id="login-email"[^>]*type="email"|type="email"[^>]*id="login-email"/);
  assert.match(html, /autoComplete="current-password"|autocomplete="current-password"/i);
  assert.match(html, />Log in</);
});

test("Forgot Password shows an email field, a send button and a way back to login", () => {
  const html = render(pages.ForgotPasswordPage, "/forgot-password");

  assert.match(html, /id="forgot-email"/);
  assert.match(html, /type="email"/);
  assert.match(html, />Send reset link</);
  assert.match(html, /<a [^>]*href="\/login"[^>]*>Back to login<\/a>/);
  assert.ok(!html.includes(rules.RESET_REQUEST_SENT), "the confirmation appears only after sending");
});

test("with email disabled, the notice asks the user to contact an administrator", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { default: ResetUnavailableNotice } = await import("../src/passwordReset/ResetUnavailableNotice.tsx");
  const html = renderToStaticMarkup(createElement(ResetUnavailableNotice));

  assert.match(html, /role="status"/);
  assert.ok(html.includes(rules.RESET_BY_EMAIL_UNAVAILABLE));
});

test("Forgot Password checks availability and swaps the form for the notice", () => {
  // Effects don't run in a static render, so this reads the page's source.
  const page = readFileSync(new URL("../src/pages/ForgotPasswordPage.tsx", import.meta.url), "utf8");

  assert.match(page, /passwordResetApi\.isAvailable\(\)/);
  assert.match(page, /err instanceof PasswordResetUnavailableError/);
  assert.match(page, /unavailable \? \(\s*<ResetUnavailableNotice \/>/);
});

test("Reset Password with a link shows the two password fields and never the token", () => {
  const html = withHash(`#token=${TOKEN}`, () => render(pages.ResetPasswordPage, "/reset-password"));

  assert.match(html, /id="reset-password"/);
  assert.match(html, /id="reset-password-confirm"/);
  assert.equal(html.match(/autoComplete="new-password"|autocomplete="new-password"/gi)?.length, 2);
  assert.match(html, /at least 12 characters/);
  assert.match(html, />Set new password</);
  assert.match(html, /<a [^>]*href="\/login"[^>]*>Back to login<\/a>/);
  assert.ok(!html.includes(TOKEN), "the token is not in the page");
});

test("Reset Password without a usable token explains and offers a new link instead of the form", () => {
  for (const hash of ["", "#token=too-short"]) {
    const html = withHash(hash, () => render(pages.ResetPasswordPage, "/reset-password"));

    assert.ok(html.includes(rules.RESET_LINK_MISSING), hash);
    assert.match(html, /<a [^>]*href="\/forgot-password"[^>]*>Request a new reset link<\/a>/, hash);
    assert.match(html, /<a [^>]*href="\/login"[^>]*>Back to login<\/a>/, hash);
    assert.doesNotMatch(html, /id="reset-password"/, hash);
  }
});

test("both pages are registered outside RequireAuth, so they work without logging in", () => {
  // App.tsx starts a BrowserRouter, so this reads its route table instead of
  // rendering it.
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const requireAuth = app.indexOf("<RequireAuth>");

  for (const route of [
    "<Route path={FORGOT_PASSWORD_PATH} element={<ForgotPasswordPage />} />",
    "<Route path={RESET_PASSWORD_PATH} element={<ResetPasswordPage />} />",
  ]) {
    const index = app.indexOf(route);
    assert.ok(index > 0, route);
    assert.ok(index < requireAuth, `${route} comes before <RequireAuth>`);
  }
});
