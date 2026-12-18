// Mail settings and the development/test mailers. No database, no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createConsoleMailer,
  createDisabledMailer,
  createMailer,
  createMemoryMailer,
  deliversEmail,
  loadMailConfig,
} from "../../src/mail/index.ts";

test("only the disabled transport counts as unable to deliver email", () => {
  assert.equal(deliversEmail({ transport: "disabled" }), false);
  assert.equal(deliversEmail({ transport: "console" }), true);
  assert.equal(deliversEmail({ transport: "memory" }), true);
  assert.equal(deliversEmail(loadMailConfig({ NODE_ENV: "production", MAIL_TRANSPORT: "disabled" })), false);
});

const message = {
  to: "someone@example.test",
  subject: "Reset your ReceiveFlow password",
  text: "http://localhost:5173/reset-password#token=SECRET",
};

test("outside production the default is the console mailer", () => {
  assert.deepEqual(loadMailConfig({}), { transport: "console" });
  assert.deepEqual(loadMailConfig({ NODE_ENV: "test", MAIL_TRANSPORT: "" }), { transport: "console" });
  assert.deepEqual(loadMailConfig({ MAIL_TRANSPORT: " Memory " }), { transport: "memory" });
  assert.deepEqual(loadMailConfig({ MAIL_TRANSPORT: "disabled" }), { transport: "disabled" });
});

test("production must choose a transport, and may not print or keep emails", () => {
  const production = { NODE_ENV: "production" };

  assert.throws(() => loadMailConfig(production), /MAIL_TRANSPORT must be set in production/);
  assert.throws(() => loadMailConfig({ ...production, MAIL_TRANSPORT: "console" }), /refused in production/);
  assert.throws(() => loadMailConfig({ ...production, MAIL_TRANSPORT: "memory" }), /refused in production/);
  assert.deepEqual(loadMailConfig({ ...production, MAIL_TRANSPORT: "disabled" }), { transport: "disabled" });
});

test("unknown transports are refused", () => {
  for (const value of ["smtp", "azure", "true"]) {
    assert.throws(() => loadMailConfig({ MAIL_TRANSPORT: value }), /MAIL_TRANSPORT must be one of/, value);
  }
});

test("the memory mailer keeps copies of the messages", async () => {
  const mailer = createMemoryMailer();
  await mailer.send(message);

  assert.deepEqual(mailer.sent, [message]);
  assert.notEqual(mailer.sent[0], message);
});

test("the console mailer prints the whole message, marked as not sent", async () => {
  const lines: string[] = [];
  await createConsoleMailer((text) => lines.push(text)).send(message);

  assert.equal(lines.length, 1);
  assert.match(lines[0], /\[dev mail\] not sent/);
  assert.match(lines[0], /To: someone@example\.test/);
  assert.match(lines[0], /#token=SECRET/);
});

test("the disabled mailer logs neither the recipient nor the content", async () => {
  const lines: string[] = [];
  await createDisabledMailer((text) => lines.push(text)).send(message);

  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /someone|SECRET|token|Reset/);
});

test("createMailer builds the configured transport", () => {
  assert.equal((createMailer({ transport: "memory" }) as { transport?: string }).transport, "memory");
  assert.equal(typeof createMailer({ transport: "console" }).send, "function");
  assert.equal(typeof createMailer({ transport: "disabled" }).send, "function");
});
