// Forgot Password / Reset Password: validation, token handling, the
// referrer policy and the API calls. No browser, no server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  createPasswordResetApi,
  PasswordResetRequestError,
  PasswordResetUnavailableError,
} from "../src/passwordReset/passwordResetApi.ts";
import {
  emailProblem,
  FORGOT_PASSWORD_PATH,
  LOGIN_PATH,
  newPasswordProblem,
  readResetToken,
  removeTokenFromAddressBar,
  RESET_BY_EMAIL_UNAVAILABLE,
  RESET_LINK_UNUSABLE,
  RESET_PASSWORD_PATH,
  RESET_REQUEST_SENT,
} from "../src/passwordReset/passwordResetRules.ts";
import { applyNoReferrerPolicy } from "../src/passwordReset/referrerPolicy.ts";

const TOKEN = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abcde";

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status });
}

// Records each call and answers with the given response.
function recording(response: () => Response | Promise<Response>) {
  const calls: { path: string; init?: RequestInit }[] = [];
  const api = createPasswordResetApi(async (path, init) => {
    calls.push({ path, init });
    return response();
  });

  return { api, calls };
}

test("the page paths", () => {
  assert.equal(LOGIN_PATH, "/login");
  assert.equal(FORGOT_PASSWORD_PATH, "/forgot-password");
  assert.equal(RESET_PASSWORD_PATH, "/reset-password");
});

// --- Forgot Password ----------------------------------------------------------

test("an email address is required and must look like one", () => {
  assert.equal(emailProblem(""), "Enter your email address.");
  assert.equal(emailProblem("   "), "Enter your email address.");

  for (const email of ["no-at-sign", "a@b", "two words@example.com", "@example.com", `${"a".repeat(250)}@x.com`]) {
    assert.match(String(emailProblem(email)), /valid email address/, email);
  }

  assert.equal(emailProblem("name@example.com"), null);
  assert.equal(emailProblem("  Name@Example.COM "), null);
});

test("requesting a link posts the trimmed email as JSON and resolves on 202", async () => {
  const { api, calls } = recording(() => json(202, { message: "anything" }));

  await api.requestReset("  someone@example.com ");

  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, "/auth/password-reset/request");
  assert.equal(calls[0].init?.method, "POST");
  assert.equal(new Headers(calls[0].init?.headers).get("Content-Type"), "application/json");
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { email: "someone@example.com" });
});

test("every accepted request ends the same way, whatever the server says", async () => {
  // The page shows RESET_REQUEST_SENT after any successful call; the API's
  // own text is never used, so it can't hint at whether the account exists.
  for (const body of [{ message: "If an active account..." }, {}, null]) {
    const { api } = recording(() => json(202, body));
    assert.equal(await api.requestReset("someone@example.com"), undefined);
  }

  assert.match(RESET_REQUEST_SENT, /^If an active account uses this email address/);
  assert.doesNotMatch(RESET_REQUEST_SENT, /not found|no account|doesn't exist|does not exist/i);
});

test("a refused request shows the API's reason; other failures a fixed message", async () => {
  const cases: [Response | Error, string][] = [
    [json(400, { error: "A valid email address is required" }), "A valid email address is required"],
    [json(429, { error: "Too many password reset requests. Try again later." }), "Too many password reset requests. Try again later."],
    [json(429, null), "The request was refused. Please try again."],
    [json(500, { error: "Internal details" }), "Sending the reset link failed. Please try again."],
    [new TypeError("Failed to fetch"), "The server could not be reached. Please try again."],
  ];

  for (const [answer, message] of cases) {
    const api = createPasswordResetApi(async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    });

    await assert.rejects(
      api.requestReset("someone@example.com"),
      (error: unknown) => error instanceof PasswordResetRequestError && error.message === message,
      message,
    );
  }
});

test("availability: only the API's own 'available: false' hides the form", async () => {
  const cases: [Response | Error, boolean][] = [
    [json(200, { available: true }), true],
    [json(200, { available: false }), false],
    // Anything else keeps the form; the request endpoint has the final say.
    [json(200, {}), true],
    [json(503, { available: false }), true],
    [json(404, { error: "Not found" }), true],
    [new Response("<html>bad gateway</html>", { status: 502 }), true],
    [new TypeError("Failed to fetch"), true],
  ];

  for (const [answer, available] of cases) {
    const calls: string[] = [];
    const api = createPasswordResetApi(async (path) => {
      calls.push(path);
      if (answer instanceof Error) throw answer;
      return answer;
    });

    assert.equal(await api.isAvailable(), available, String(answer instanceof Error ? answer : answer.status));
    assert.deepEqual(calls, ["/auth/password-reset/availability"]);
  }
});

test("a request refused because email is disabled says to contact an administrator", async () => {
  const { api } = recording(() => json(503, { error: "Server wording", available: false }));

  await assert.rejects(
    api.requestReset("someone@example.com"),
    (error: unknown) =>
      error instanceof PasswordResetUnavailableError &&
      error instanceof PasswordResetRequestError &&
      error.message === RESET_BY_EMAIL_UNAVAILABLE,
  );
  assert.match(RESET_BY_EMAIL_UNAVAILABLE, /not available/);
  assert.match(RESET_BY_EMAIL_UNAVAILABLE, /administrator/);
});

test("any other 503 is an ordinary failure, not 'email disabled'", async () => {
  for (const answer of [json(503, { error: "Busy" }), new Response("Service Unavailable", { status: 503 })]) {
    const api = createPasswordResetApi(async () => answer);

    await assert.rejects(
      api.requestReset("someone@example.com"),
      (error: unknown) =>
        error instanceof PasswordResetRequestError &&
        !(error instanceof PasswordResetUnavailableError) &&
        error.message === "Sending the reset link failed. Please try again.",
    );
  }
});

// --- Reset Password: the token --------------------------------------------------

test("the token is read from the #token= fragment", () => {
  assert.equal(readResetToken(`#token=${TOKEN}`), TOKEN);
  assert.equal(readResetToken(`token=${TOKEN}`), TOKEN);
  assert.equal(readResetToken(`#other=1&token=${TOKEN}`), TOKEN);
});

test("a missing or malformed token reads as none", () => {
  for (const hash of [
    "",
    "#",
    "#token=",
    `#token=${TOKEN.slice(1)}`,
    `#token=${TOKEN}x`,
    `#token=${TOKEN.slice(0, 42)}!`,
    `#tok=${TOKEN}`,
    "#token=<script>alert(1)</script>",
  ]) {
    assert.equal(readResetToken(hash), null, hash);
  }
});

test("the token is removed from the address bar, keeping path, query and history state", () => {
  const calls: unknown[][] = [];
  const state = { usr: null, key: "abc", idx: 0 };
  const history = {
    state,
    replaceState: (...args: unknown[]) => {
      calls.push(args);
    },
  };

  removeTokenFromAddressBar({
    location: { pathname: "/reset-password", search: "?lang=da", hash: `#token=${TOKEN}` },
    history,
  });

  assert.deepEqual(calls, [[state, "", "/reset-password?lang=da"]]);
  assert.ok(!JSON.stringify(calls).includes(TOKEN));
});

test("without a fragment the address is left alone", () => {
  let called = false;

  removeTokenFromAddressBar({
    location: { pathname: "/reset-password", search: "", hash: "" },
    history: { state: null, replaceState: () => (called = true) },
  });

  assert.equal(called, false);
});

// --- Reset Password: the new password -------------------------------------------

test("the new password needs 12 to 1024 characters", () => {
  assert.equal(newPasswordProblem("", ""), "The password must be at least 12 characters.");
  assert.equal(newPasswordProblem("x".repeat(11), "x".repeat(11)), "The password must be at least 12 characters.");
  assert.equal(newPasswordProblem("x".repeat(12), "x".repeat(12)), null);
  assert.equal(newPasswordProblem("x".repeat(1025), "x".repeat(1025)), "The password must be at most 1024 characters.");
});

test("the two passwords must match", () => {
  assert.equal(newPasswordProblem("Correct-Horse-1", "Correct-Horse-2"), "The passwords do not match.");
  assert.equal(newPasswordProblem("Correct-Horse-1", "correct-horse-1"), "The passwords do not match.");
  assert.equal(newPasswordProblem("Correct-Horse-1", "Correct-Horse-1"), null);
});

// --- Reset Password: the API call -----------------------------------------------

test("a successful reset posts the token and password and reports success, without logging in", async () => {
  const { api, calls } = recording(() => json(200, { message: "Your password has been reset." }));

  assert.deepEqual(await api.confirmReset(TOKEN, "Correct-Horse-1"), { ok: true });
  assert.equal(calls[0].path, "/auth/password-reset/confirm");
  assert.equal(calls[0].init?.method, "POST");
  assert.equal(new Headers(calls[0].init?.headers).get("Content-Type"), "application/json");
  assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { token: TOKEN, password: "Correct-Horse-1" });
  assert.equal(calls.length, 1, "nothing else is called, so no login happens");
});

test("an expired, used or invalid link gets one helpful message of our own", async () => {
  const { api } = recording(() =>
    json(400, { error: "This password reset link is invalid or has expired. Please request a new one." }),
  );

  assert.deepEqual(await api.confirmReset(TOKEN, "Correct-Horse-1"), {
    ok: false,
    linkUnusable: true,
    message: RESET_LINK_UNUSABLE,
  });
  assert.match(RESET_LINK_UNUSABLE, /invalid, has expired or has already been used/);
});

test("password rules and rate limits from the API are shown; the link stays usable", async () => {
  for (const [status, error] of [
    [400, "The new password must be at least 12 characters"],
    [429, "Too many password reset attempts. Try again later."],
  ] as const) {
    const { api } = recording(() => json(status, { error }));
    assert.deepEqual(await api.confirmReset(TOKEN, "Correct-Horse-1"), {
      ok: false,
      linkUnusable: false,
      message: error,
    });
  }
});

test("error messages never contain the token", async () => {
  const answers: (() => Response)[] = [
    () => json(400, { error: `Bad token ${TOKEN}` }),
    () => json(429, { error: `Slow down ${TOKEN}` }),
    () => json(500, { error: `Crash with ${TOKEN}` }),
    () => json(403, { error: "Origin not allowed" }),
    () => new Response("not json", { status: 502 }),
    () => {
      throw new TypeError(`Failed to fetch ${TOKEN}`);
    },
  ];

  for (const answer of answers) {
    const { api } = recording(answer);
    const result = await api.confirmReset(TOKEN, "Correct-Horse-1");

    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.ok(!result.message.includes(TOKEN), result.message);
      assert.ok(result.message.length > 0);
    }
  }
});

// --- Referrer policy --------------------------------------------------------------

function fakeDocument(existing?: { content: string }) {
  const metas: { name: string; content: string; removed: boolean; remove(): void }[] = [];
  const existingMeta = existing && { ...existing, remove() {} };

  const doc = {
    head: {
      appendChild(node: (typeof metas)[number]) {
        metas.push(node);
      },
    },
    querySelector: (selector: string) => (selector === 'meta[name="referrer"]' ? (existingMeta ?? null) : null),
    createElement: () => {
      const meta = {
        name: "",
        content: "",
        removed: false,
        remove() {
          meta.removed = true;
        },
      };
      return meta;
    },
  };

  // Only the parts applyNoReferrerPolicy uses.
  return { doc: doc as unknown as Document, metas, existingMeta };
}

test("the reset page adds a no-referrer policy and removes it when it closes", () => {
  const { doc, metas } = fakeDocument();
  const restore = applyNoReferrerPolicy(doc);

  assert.equal(metas.length, 1);
  assert.equal(metas[0].name, "referrer");
  assert.equal(metas[0].content, "no-referrer");

  restore();
  assert.equal(metas[0].removed, true);
});

test("an existing referrer policy is overridden, then put back", () => {
  const { doc, metas, existingMeta } = fakeDocument({ content: "strict-origin-when-cross-origin" });
  const restore = applyNoReferrerPolicy(doc);

  assert.equal(metas.length, 0);
  assert.equal(existingMeta!.content, "no-referrer");

  restore();
  assert.equal(existingMeta!.content, "strict-origin-when-cross-origin");
});

// --- Where the token may not go ---------------------------------------------------

test("the reset code never uses browser storage or the console", () => {
  for (const file of [
    "../src/pages/ResetPasswordPage.tsx",
    "../src/pages/ForgotPasswordPage.tsx",
    "../src/passwordReset/passwordResetRules.ts",
    "../src/passwordReset/passwordResetApi.ts",
    "../src/api/passwordReset.ts",
  ]) {
    // Code only: comments may mention what the code must not do.
    const source = readFileSync(new URL(file, import.meta.url), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
    assert.doesNotMatch(source,/localStorage|sessionStorage|console\.|document\.cookie/, file);
  }
});
